"""FluentFlow's OmniVoice speech server.

Runs on a machine with an NVIDIA GPU and reads flashcards aloud for the desktop
app, which caches every clip it gets. See README.md next to this file.

Requests arrive one card at a time (the app asks for up to 16 at once) and are
gathered into batches: on an RTX 3060 a batch of 16 takes about as long per
clip as one card alone takes in total, so batching is most of the speed.

Every clip is checked before it is sent back. OmniVoice now and then returns
silence or nothing at all for a single word, so a clip that is too short or too
quiet is made again, up to three times, before the card is reported as failed.
A clip that passes is trimmed to a short pause at each end: OmniVoice copies
the silence around its reference recording, up to 0.7 s before the first word.

The model is loaded on the first request and let go after a spell with no
requests, so the GPU is free for other work (Ollama, games) in between.
"""

from __future__ import annotations

import argparse
import asyncio
import hmac
import io
import logging
import os
import threading
import time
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

# Trimming: a 10 ms stretch counts as speech when it is within EDGE_DB of the
# clip's loudest, which keeps quiet consonants and the fade of the last word.
FRAME_S = 0.010
EDGE_DB = -35.0
KEEP_LEAD_S = 0.10
KEEP_TRAIL_S = 0.15
FADE_S = 0.005

# FluentFlow's deck languages, as OmniVoice language codes. OmniVoice has about
# 700 hours of Bosnian against 2,800 of Croatian, and Bosnian text read in
# Croatian mode sounds right, so Bosnian cards use Croatian.
LANGUAGES = {"bs": "hr", "es": "es"}

log = logging.getLogger("omnivoice-server")


class SpeechRequest(BaseModel):
    text: str
    language: str
    voice: str = "female"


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

    def __init__(self, voices_dir: Path, batch_size: int, num_step: int, idle_unload_s: float, device: str):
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
        with self.lock:
            if self.model is None or self.queue.qsize() or time.monotonic() - self.last_used < self.idle_unload_s:
                return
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
                        job.future.set_result(to_wav(trim_silence(audio)))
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
            await asyncio.sleep(30)
            await asyncio.to_thread(self.unload_if_idle)


class ClipRejected(Exception):
    pass


def trim_silence(audio: np.ndarray) -> np.ndarray:
    """The clip with no more than a short pause before the first word and after the last."""
    hop = int(SAMPLE_RATE * FRAME_S)
    frames = len(audio) // hop
    if frames == 0:
        return audio
    rms = np.sqrt(np.mean(np.square(audio[: frames * hop].astype(np.float64).reshape(frames, hop)), axis=1))
    peak = float(rms.max())
    if not np.isfinite(peak) or peak <= 0:
        return audio
    speech = np.flatnonzero(rms > peak * 10 ** (EDGE_DB / 20))
    start = max(0, int(speech[0]) * hop - int(KEEP_LEAD_S * SAMPLE_RATE))
    end = min(len(audio), (int(speech[-1]) + 1) * hop + int(KEEP_TRAIL_S * SAMPLE_RATE))
    trimmed = np.array(audio[start:end], dtype=np.float32)
    fade = min(int(FADE_S * SAMPLE_RATE), len(trimmed) // 2)
    if fade and start > 0:
        trimmed[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)
    if fade and end < len(audio):
        trimmed[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
    return trimmed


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
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    engine = Engine(args.voices, args.batch_size, args.steps, args.idle_unload, args.device)
    if not engine.voices():
        parser.error(f"no voices in {args.voices}: add <voice>-<lang>.wav with a matching .txt transcript")
    log.info("voices: %s", engine.voice_files().keys())
    log.info("token %s", "required" if args.token else "not required")
    uvicorn.run(make_app(engine, args.token), host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
