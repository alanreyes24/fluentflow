# OmniVoice speech server

Reads FluentFlow cards aloud with [OmniVoice](https://github.com/k2-fsa/OmniVoice)
on your own NVIDIA GPU, as an alternative to Gemini's speech model and its
daily request cap. The desktop app sends cards here and caches every clip, the
same way it caches Gemini's.

Measured on an RTX 3060 (12 GB): about 1.1 s a card at the default 32 steps,
0.56 s at `--steps 16`, with cards batched 16 at a time. That is roughly 1.7 h
or 55 min for 5,600 cards. The model uses 2–4 GB of GPU memory while loaded and
is released after 10 idle minutes.

Bosnian cards are read in Croatian mode: OmniVoice has far more Croatian than
Bosnian training data, and the two are pronounced almost alike.

## Set up (Windows, Linux)

```bash
uv venv --python 3.12 .venv
uv pip install --python .venv/Scripts/python.exe torch==2.8.0+cu128 torchaudio==2.8.0+cu128 --extra-index-url https://download.pytorch.org/whl/cu128
uv pip install --python .venv/Scripts/python.exe -r requirements.txt
```

(On Linux the interpreter is `.venv/bin/python`.)

## Voices

OmniVoice clones a voice from a short recording. Put 3–10 s clips in
`voices/`, one per voice and language, each with a transcript beside it:

```
voices/female-hr.wav   voices/female-hr.txt
voices/female-es.wav   voices/female-es.txt
voices/male-hr.wav     voices/male-hr.txt
voices/male-es.wav     voices/male-es.txt
```

The voice names the app offers are `female` and `male`; the language is
OmniVoice's (`hr` for Bosnian cards, `es` for Spanish). A recording in the same
language as the cards gives native pronunciation. Recordings are not checked in.

## Run

```bash
.venv/Scripts/python.exe server.py --host 0.0.0.0
```

`--host 0.0.0.0` listens on every network the machine is on; use the
machine's Tailscale address instead to listen only there. Then in FluentFlow:
**Settings › Read aloud › OmniVoice server**, enter `http://<that machine>:8765`,
and pick **OmniVoice** as the voice source.

`GET /health` reports whether the model is loaded, the voices it found, how
many clips it has made and rejected, and whether it is paused (see below).

### Sharing the GPU

OmniVoice steps aside for GPU work that matters more. While someone is using
the machine (`--idle-file`), while Ollama has a model loaded (`--ollama`, on by
default), while a process whose command line contains a `--yield-to` text runs,
and inside `--quiet` hours, it unloads its model and answers new clips with
503; the app then uses the device's own voice. The desktop here runs with:

```
--idle-unload 86400 --quiet 02:50-04:30 --yield-to the-tech-digest\.venv --idle-file idle.json --away-minutes 5
```

so it only uses the GPU once nobody has touched the keyboard or mouse for 5
minutes (games and everything else come first), never around the Tech
Digest's 3 AM run (its Ollama models need nearly all of the 12 GB card), and
never while anything from that project's environment is running.

The server runs outside the signed-in session, where Windows does not report
input, so `windows\report-idle.ps1` runs inside it and writes the idle time
to `idle.json` every 3 seconds. Register it once with
`windows\install-idle-task.ps1` ("FluentFlow OmniVoice idle", at logon, no
window). Parsec input counts, since it arrives in that session. With no fresh
report (nobody signed in), the idle rule does not apply.

## Keep it running (Windows)

To have the server start with Windows, before anyone logs in, and come back
if it ever stops, register a scheduled task once from an administrator
PowerShell in this folder:

```powershell
powershell -ExecutionPolicy Bypass -File windows\install-task.ps1 -HostAddress <this machine's Meshnet/Tailscale address>
```

The task ("FluentFlow OmniVoice") runs `windows\run-server.ps1` in the
background as you. That launcher waits for the VPN address to come up after a
boot, starts the server, and restarts it 10 s after it exits. Output goes to
`server.log`. Pass `-ExtraArgs "--token <secret>"` once the server is reachable
from the internet. To remove it:
`Unregister-ScheduledTask -TaskName 'FluentFlow OmniVoice'`.

## Reach it from the web app (Windows)

The web app's server runs on Railway, which cannot see a Meshnet or Tailscale
address. A Cloudflare quick tunnel gives the OmniVoice server a public
address with no Cloudflare account; the address changes whenever the tunnel
restarts, so the machine reports it to the FluentFlow server itself.

1. Put a long random token in `token.txt` next to `server.py`. The server
   then requires it on every clip (`run-server.ps1` reads it), and the
   FluentFlow server needs the same value as `OMNIVOICE_TOKEN` on Railway.
   Enter it in the desktop app too (**Settings › Read aloud › OmniVoice
   server**), which talks to the server directly.
2. `winget install Cloudflare.cloudflared`
3. From an administrator PowerShell in this folder:

   ```powershell
   powershell -ExecutionPolicy Bypass -File windows\install-tunnel-task.ps1 -HostAddress <the address the server listens on>
   ```

The task ("FluentFlow OmniVoice tunnel") runs `windows\run-tunnel.ps1`: it
starts the tunnel, POSTs the address to
`<server>/api/omnivoice/address` signed with the token, reports it again
every 10 minutes, and restarts the tunnel if it stops answering. The
FluentFlow server keeps the last address it was told in its database; it wins
over `OMNIVOICE_URL`. Output goes to `tunnel.log`.
