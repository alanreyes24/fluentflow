# Instructions for coding agents

## Keep the macOS desktop app running against the repo

After making any code change, ensure both development processes are running so
the local macOS Electron app reflects the current working tree:

```bash
npm run dev
npm run desktop:dev
```

These commands are long-running and should be started in separate terminals or
background sessions. If either process is already running, do not start a
duplicate; verify that it is healthy instead. `npm run dev` provides the Expo
web server and local API, while `npm run desktop:dev` launches Electron against
the web server with Fast Refresh. Restart the Electron process if a change to
the main process, preload, or other Electron-only code is not picked up by
Fast Refresh.

## Inspect the running desktop app with the CLI

To check what the desktop app is doing, use the CLI. Do not take control of
the user's screen (computer use, screenshots, clicking in the app window) or
relaunch the app with a DevTools port to find out: the user does not want
their machine driven for this. The CLI talks to the running app over a local
socket and answers without touching the window:

```bash
npm run cli -- status    # account, sync state, what is waiting to upload
npm run cli -- sync      # sync now
npm run cli -- decks     # due counts, card states, streak
npm run cli -- limits "Spanish" --reviews 100 --new 0
                         # show or set a deck's daily limits
npm run cli -- logs      # recent console output (--errors, --warnings, -n 50)
npm run cli -- reload    # reload the window
npm run cli -- app       # shell version, web build, data folder
npm run cli -- examples "Da, želim." --language bs --meaning "Yes, I do."
                         # what the model writes for a card now; saves nothing
npm run cli -- omnivoice --check
                         # OmniVoice server, whether a token is set, one test clip
                         # (save a token with: ... | npm run cli -- omnivoice --token-stdin)
```

Add `--json` for the raw answer. If the question needs something the CLI
cannot tell you yet, add a command for it rather than reaching for the screen.
New commands go in
`apps/mobile/src/state/desktop-control.ts` (answered by the page) or
`handleControl` in `apps/desktop/main.js` (answered by the shell).
