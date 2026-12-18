"""FluentFlow's OmniVoice speech server.

Runs on a machine with an NVIDIA GPU and reads flashcards aloud for the desktop
app, which caches every clip it gets. See README.md next to this file.

Requests arrive one card at a time (the app asks for up to 16 at once) and are
gathered into batches: on an RTX 3060 a batch of 16 takes about as long per
clip as one card alone takes in total, so batching is most of the speed.

Every clip is checked before it is sent back. OmniVoice now and then returns
silence or nothing at all for a single word, so a clip that is too short or too
quiet is made again, up to three times, before the card is reported as failed.

The model is loaded on the first request and let go after a spell with no
requests, so the GPU is free for other work (Ollama, games) in between.

It also steps aside for other GPU work that matters more (see `GpuYield`):
while someone is using the machine (`--idle-file`), while Ollama has a model
loaded, while a process named with `--yield-to` runs, and during `--quiet`
hours, the model is unloaded and requests are refused with 503, which the
app answers with the device's own voice.
"""

from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import hmac
import io
import json
import logging
import os
import threading
import time
import urllib.request
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
import uvicorn
from fastapi import FastAPI, Header, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

SAMPLE_RATE = 24_000
MAX_CHARACTERS = 600
MAX_ATTEMPTS = 3

# FluentFlow's deck languages, as OmniVoice language codes. OmniVoice has about
# 700 hours of Bosnian against 2,800 of Croatian, and Bosnian text read in
# Croatian mode sounds right, so Bosnian cards use Croatian.
LANGUAGES = {"bs": "hr", "es": "es"}

log = logging.getLogger("omnivoice-server")


class SpeechRequest(BaseModel):
    text: str
    language: str
    voice: str = "female"


class GpuYield:
    """Whether OmniVoice should leave the GPU to something else right now.

    The GPU is shared with work that matters more than a flashcard: a nightly
    pipeline that runs a large Ollama model needs nearly all of the card's
    memory, and a model of ours loaded beside it can crash Ollama. So the
    model is let go, and new clips refused, while any of these holds:

    - the time is inside a `--quiet` window (e.g. 02:50-04:30), a backstop
      for scheduled work that starts before it touches the GPU;
    - a process whose command line contains a `--yield-to` text is running
      (e.g. the pipeline's own folder name), caught before it loads a model;
    - Ollama reports a model loaded, which covers anything else using it;
    - someone has used the keyboard or mouse in the last `away_s` seconds,
      as `windows/report-idle.ps1` writes to `idle_file` from inside the
      signed-in session (this server runs outside it, where Windows does not
      say). So the GPU is left alone for games and anything else while the
      owner is at the machine. With no recent report (nobody signed in, or
      the reporter not running) this rule does not apply.

    Each check is cheap, and the answer is kept for a few seconds.
    """

    def __init__(
        self,
        quiet: list[tuple[dt.time, dt.time]],
        processes: list[str],
        ollama_url: str | None,
        idle_file: Path | None = None,
        away_s: float = 300,
    ):
        self.quiet = quiet
        self.processes = [text.lower() for text in processes]
        self.ollama_url = ollama_url
        self.idle_file = idle_file
        self.away_s = away_s
        self._checked_at = 0.0
        self._reason: str | None = None

    @staticmethod
    def parse_window(text: str) -> tuple[dt.time, dt.time]:
        start, _, end = text.partition("-")
        return dt.time.fromisoformat(start.strip()), dt.time.fromisoformat(end.strip())

    def reason(self) -> str | None:
        """Why the GPU is not ours right now, or None when it is."""
        now = time.monotonic()
        if now - self._checked_at > 5:
            self._reason = self._check()
            self._checked_at = now
        return self._reason

    def _check(self) -> str | None:
        if self.idle_file:
            try:
                report = json.loads(self.idle_file.read_text(encoding="utf-8-sig"))
                written = dt.datetime.fromisoformat(str(report["at"]).replace("Z", "+00:00"))
                fresh = (dt.datetime.now(dt.timezone.utc) - written).total_seconds() < 60
                idle = float(report["idleSeconds"])
                if fresh and 0 <= idle < self.away_s:
                    return f"someone is using this computer (last input {idle:.0f}s ago)"
            except FileNotFoundError:
                pass
            except Exception:  # noqa: BLE001 - a bad report must not stop speech
                log.debug("idle report unreadable", exc_info=True)
        clock = dt.datetime.now().time()
        for start, end in self.quiet:
            inside = start <= clock < end if start <= end else clock >= start or clock < end
            if inside:
                return f"quiet hours ({start:%H:%M}-{end:%H:%M})"
        if self.processes:
            try:
                import psutil

                for proc in psutil.process_iter(["cmdline"]):
                    line = " ".join(proc.info.get("cmdline") or []).lower()
                    # This server, and the launcher that started it, carry
                    # the text in their own arguments.
                    if "--yield-to" in line:
                        continue
                    for text in self.processes:
                        if text in line:
                            return f"{text} is running"
            except Exception:  # noqa: BLE001 - a failed scan must not stop speech
                log.debug("process scan failed", exc_info=True)
        if self.ollama_url:
            try:
                with urllib.request.urlopen(f"{self.ollama_url}/api/ps", timeout=2) as response:
                    models = json.load(response).get("models") or []
                if models:
                    return f"Ollama is using the GPU ({models[0].get('name', 'a model')})"
            except Exception:  # noqa: BLE001 - Ollama not running is the usual case
                pass
        return None


class Paused(Exception):
    """OmniVoice has stepped aside for other GPU work."""


@dataclass
class Job:
    text: str
    language: str
    voice: str
    future: asyncio.Future
    attempts: int = 0
    queued_at: float = field(default_factory=time.monotonic)


class Engine:
    """The model, the voice prompts, and the batching loop around them."""

    def __init__(
        self,
        voices_dir: Path,
        batch_size: int,
        num_step: int,
        idle_unload_s: float,
        device: str,
        gpu_yield: GpuYield | None = None,
    ):
        self.gpu_yield = gpu_yield or GpuYield([], [], None)
        self.voices_dir = voices_dir
        self.batch_size = batch_size
        self.num_step = num_step
        self.idle_unload_s = idle_unload_s
        self.device = device
        self.model = None
        self.prompts: dict[tuple[str, str], object] = {}
        self.queue: asyncio.Queue[Job] = asyncio.Queue()
        self.last_used = time.monotonic()
        self.lock = threading.Lock()
        self.made = 0
        self.failed = 0

    # --- voices ---------------------------------------------------------

    def voice_files(self) -> dict[tuple[str, str], tuple[Path, str]]:
        """`voices/<voice>-<lang>.wav` with its transcript in `<voice>-<lang>.txt`."""
        found = {}
        for wav in sorted(self.voices_dir.glob("*-*.wav")):
            voice, _, lang = wav.stem.rpartition("-")
            transcript = wav.with_suffix(".txt")
            if voice and lang and transcript.exists():
                found[(voice, lang)] = (wav, transcript.read_text(encoding="utf-8").strip())
        return found

    def voices(self) -> list[str]:
        return sorted({voice for voice, _ in self.voice_files()})

    # --- model ----------------------------------------------------------

    def _load(self) -> None:
        """Call with `self.lock` held."""
        from omnivoice import OmniVoice

        started = time.monotonic()
        log.info("loading OmniVoice on %s", self.device)
        self.model = OmniVoice.from_pretrained("k2-fsa/OmniVoice", device_map=self.device, dtype=torch.float16)
        self.prompts = {
            key: self.model.create_voice_clone_prompt(ref_audio=str(wav), ref_text=transcript)
            for key, (wav, transcript) in self.voice_files().items()
        }
        log.info("loaded in %.1fs with voices %s", time.monotonic() - started, sorted(self.prompts))

    def unload_if_idle(self) -> None:
        reason = self.gpu_yield.reason()
        with self.lock:
            if self.model is None:
                return
            if reason:
                log.info("stepping aside: %s; releasing the GPU", reason)
            elif self.queue.qsize() or time.monotonic() - self.last_used < self.idle_unload_s:
                return
            else:
                log.info("idle for %ds, releasing the GPU", self.idle_unload_s)
            self.model = None
            self.prompts = {}
            torch.cuda.empty_cache()

    # --- generation -----------------------------------------------------

    def generate(self, jobs: list[Job]) -> list[np.ndarray]:
        with self.lock:
            if self.model is None:
                self._load()
            return self.model.generate(
                text=[job.text for job in jobs],
                language=[LANGUAGES[job.language] for job in jobs],
                voice_clone_prompt=[self.prompts[(job.voice, LANGUAGES[job.language])] for job in jobs],
                num_step=self.num_step,
            )

    @staticmethod
    def problem(text: str, audio: np.ndarray) -> str | None:
        """Why a clip is not fit to keep, or None when it is."""
        seconds = len(audio) / SAMPLE_RATE
        if seconds < 0.25 + 0.03 * len(text):
            return f"too short ({seconds:.2f}s)"
        rms = float(np.sqrt(np.mean(np.square(audio.astype(np.float64)))))
        if not np.isfinite(rms) or 20 * np.log10(rms + 1e-9) < -40:
            return "silent"
        return None

    async def run(self) -> None:
        """Take whatever is queued, up to a batch, and make it; forever."""
        while True:
            jobs = [await self.queue.get()]
            # A moment for the rest of a burst to arrive.
            deadline = time.monotonic() + 0.05
            while len(jobs) < self.batch_size:
                timeout = deadline - time.monotonic()
                if timeout <= 0:
                    break
                try:
                    jobs.append(await asyncio.wait_for(self.queue.get(), timeout))
                except asyncio.TimeoutError:
                    break
            jobs = [job for job in jobs if not job.future.done()]  # the client gave up
            if not jobs:
                continue

            reason = await asyncio.to_thread(self.gpu_yield.reason)
            if reason:
                for job in jobs:
                    if not job.future.done():
                        job.future.set_exception(Paused(reason))
                continue

            started = time.monotonic()
            try:
                audios = await asyncio.to_thread(self.generate, jobs)
            except Exception as error:  # noqa: BLE001 - reported to every waiting card
                log.exception("batch of %d failed", len(jobs))
                for job in jobs:
                    if not job.future.done():
                        job.future.set_exception(error)
                continue
            self.last_used = time.monotonic()

            retry = 0
            for job, audio in zip(jobs, audios):
                job.attempts += 1
                problem = self.problem(job.text, audio)
                if problem is None:
                    self.made += 1
                    if not job.future.done():
                        job.future.set_result(to_wav(audio))
                elif job.attempts < MAX_ATTEMPTS:
                    retry += 1
                    self.queue.put_nowait(job)
                else:
                    self.failed += 1
                    if not job.future.done():
                        job.future.set_exception(ClipRejected(f"OmniVoice made a {problem} clip {MAX_ATTEMPTS} times."))
            log.info("batch of %d in %.1fs (%d to redo)", len(jobs), time.monotonic() - started, retry)

    async def idle_watch(self) -> None:
        while True:
            await asyncio.sleep(3)
            await asyncio.to_thread(self.unload_if_idle)


class ClipRejected(Exception):
    pass


def to_wav(audio: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    sf.write(buffer, audio, SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return buffer.getvalue()


def make_app(engine: Engine, token: str | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        tasks = [asyncio.create_task(engine.run()), asyncio.create_task(engine.idle_watch())]
        yield
        for task in tasks:
            task.cancel()

    app = FastAPI(title="FluentFlow OmniVoice server", lifespan=lifespan)

    @app.get("/health")
    async def health() -> dict:
        return {
            "ok": True,
            "loaded": engine.model is not None,
            "voices": engine.voices(),
            "languages": sorted(LANGUAGES),
            "queued": engine.queue.qsize(),
            "made": engine.made,
            "failed": engine.failed,
            "paused": engine.gpu_yield.reason(),
        }

    @app.post("/speech")
    async def speech(
        request: SpeechRequest, http: Request, authorization: str | None = Header(default=None)
    ) -> Response:
        if token and not hmac.compare_digest((authorization or "").encode(), f"Bearer {token}".encode()):
            return JSONResponse({"error": "The OmniVoice server refused the token."}, status_code=401)
        text = request.text.strip()
        if not text:
            return JSONResponse({"error": "There is nothing to read aloud."}, status_code=400)
        if len(text) > MAX_CHARACTERS:
            return JSONResponse({"error": "That text is too long to read aloud."}, status_code=400)
        if request.language not in LANGUAGES:
            return JSONResponse({"error": f"OmniVoice is not set up for '{request.language}'."}, status_code=400)
        if (request.voice, LANGUAGES[request.language]) not in engine.voice_files():
            return JSONResponse(
                {"error": f"No '{request.voice}' voice for {request.language} on the OmniVoice server."},
                status_code=400,
            )

        paused = await asyncio.to_thread(engine.gpu_yield.reason)
        if paused:
            return JSONResponse({"error": f"OmniVoice is paused: {paused}."}, status_code=503)

        engine.last_used = time.monotonic()
        future = asyncio.get_running_loop().create_future()
        engine.queue.put_nowait(Job(text, request.language, request.voice, future))

        # A client that times out hangs up, but the request handler keeps
        # waiting; without this its clip would still be made, for no one, and
        # every live request queued behind it would wait longer and time out too.
        async def hung_up() -> None:
            while not await http.is_disconnected():
                await asyncio.sleep(1)

        watcher = asyncio.create_task(hung_up())
        try:
            await asyncio.wait({future, watcher}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            watcher.cancel()
        if not future.done():
            future.cancel()  # run() skips it
            return Response(status_code=499)
        try:
            wav = future.result()
        except ClipRejected as error:
            return JSONResponse({"error": str(error)}, status_code=422)
        except Paused as error:
            return JSONResponse({"error": f"OmniVoice is paused: {error}."}, status_code=503)
        except Exception as error:  # noqa: BLE001
            return JSONResponse({"error": f"OmniVoice failed: {error}"}, status_code=500)
        return Response(wav, media_type="audio/wav")

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--host", default="127.0.0.1", help="address to listen on (default: this machine only)")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--voices", type=Path, default=Path(__file__).with_name("voices"))
    parser.add_argument("--batch-size", type=int, default=16, help="cards per GPU batch (default 16)")
    parser.add_argument(
        "--steps", type=int, default=32, help="diffusion steps (default 32); 16 is twice as fast, with more redos"
    )
    parser.add_argument("--idle-unload", type=float, default=600, help="seconds idle before freeing the GPU")
    parser.add_argument("--device", default="cuda:0")
    parser.add_argument(
        "--token",
        default=os.environ.get("OMNIVOICE_TOKEN") or None,
        help="require this bearer token (or set OMNIVOICE_TOKEN); needed once the server is reachable from the internet",
    )
    parser.add_argument(
        "--quiet",
        action="append",
        default=[],
        metavar="HH:MM-HH:MM",
        help="local hours to leave the GPU alone, e.g. 02:50-04:30 (may be repeated)",
    )
    parser.add_argument(
        "--yield-to",
        action="append",
        default=[],
        metavar="TEXT",
        help="leave the GPU alone while a process whose command line contains TEXT runs (may be repeated)",
    )
    parser.add_argument(
        "--ollama",
        default="http://127.0.0.1:11434",
        help="leave the GPU alone while this Ollama has a model loaded; 'off' to ignore Ollama",
    )
    parser.add_argument(
        "--idle-file",
        type=Path,
        help="leave the GPU alone while this report (windows/report-idle.ps1) says the machine is in use",
    )
    parser.add_argument(
        "--away-minutes",
        type=float,
        default=5,
        help="with --idle-file, minutes without keyboard or mouse input before the GPU is used (default 5)",
    )
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    try:
        quiet = [GpuYield.parse_window(window) for window in args.quiet]
    except ValueError:
        parser.error("--quiet takes HH:MM-HH:MM")
    idle_file = args.idle_file
    if idle_file and not idle_file.is_absolute():
        idle_file = Path(__file__).with_name(str(idle_file))
    gpu_yield = GpuYield(
        quiet,
        args.yield_to,
        None if args.ollama == "off" else args.ollama.rstrip("/"),
        idle_file,
        args.away_minutes * 60,
    )
    engine = Engine(args.voices, args.batch_size, args.steps, args.idle_unload, args.device, gpu_yield)
    log.info(
        "steps aside for: quiet %s, processes %s, ollama %s, use within %s min (%s)",
        args.quiet or "none",
        args.yield_to or "none",
        gpu_yield.ollama_url or "off",
        args.away_minutes,
        idle_file or "no idle report",
    )
    if not engine.voices():
        parser.error(f"no voices in {args.voices}: add <voice>-<lang>.wav with a matching .txt transcript")
    log.info("voices: %s", engine.voice_files().keys())
    log.info("token %s", "required" if args.token else "not required")
    uvicorn.run(make_app(engine, args.token), host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
