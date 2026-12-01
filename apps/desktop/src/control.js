'use strict';

/**
 * A local control socket, so the running app can be inspected and nudged from
 * a terminal (`npm run cli -- status`) instead of by clicking around its window.
 *
 * The protocol is one line of JSON each way per connection:
 *
 *   → {"command":"status","args":{}}
 *   ← {"ok":true,"result":{...}}   or   {"ok":false,"error":"..."}
 *
 * Who can connect: on macOS and Linux the socket is a file in the app's own
 * `userData` folder with mode 0600, so only this user's processes can open it —
 * the same ones that could already read the app's database off disk. On
 * Windows it is a named pipe whose name is derived from that folder, which
 * Windows restricts to the creating user by default. Every command is either
 * read-only or something the user could trigger from the window (sync, reload);
 * nothing here edits cards or settings.
 *
 * Kept free of Electron so the CLI can share `controlSocketPath` and the tests
 * can drive a real server.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

/** A request bigger than this is not one of ours. */
const MAX_REQUEST_BYTES = 64 * 1024;

/** Where the control socket for an app storing under `userData` lives. */
function controlSocketPath(userData, platform = process.platform) {
  if (platform === 'win32') {
    const id = crypto.createHash('sha256').update(userData.toLowerCase()).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\fluentflow-control-${id}`;
  }
  return path.join(userData, 'control.sock');
}

/**
 * Listen on `socketPath` and answer each request with `handle(command, args)`.
 * A thrown error becomes `{ ok: false, error }`; the server keeps running.
 */
async function startControlServer({ socketPath, handle, platform = process.platform }) {
  if (platform !== 'win32') removeStaleSocket(socketPath);

  const server = net.createServer((socket) => {
    let buffer = '';
    let answered = false;
    const reply = (message) => {
      if (answered) return;
      answered = true;
      socket.end(`${JSON.stringify(message)}\n`);
    };

    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_REQUEST_BYTES) {
        reply({ ok: false, error: 'Request too large.' });
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;

      let request;
      try {
        request = JSON.parse(buffer.slice(0, newline));
      } catch {
        reply({ ok: false, error: 'Request is not JSON.' });
        return;
      }
      if (!request || typeof request.command !== 'string') {
        reply({ ok: false, error: 'Request has no command.' });
        return;
      }
      const args = request.args && typeof request.args === 'object' ? request.args : {};
      Promise.resolve()
        .then(() => handle(request.command, args))
        .then(
          (result) => reply({ ok: true, result: result ?? null }),
          (error) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (platform !== 'win32') {
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      // The folder is already the user's own; the mode is a second fence.
    }
  }

  return {
    socketPath,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        if (platform !== 'win32') removeStaleSocket(socketPath);
      }),
  };
}

/**
 * Send one request and resolve with its result, or reject with the app's error
 * message. `code` on the rejection is ENOENT or ECONNREFUSED when no app is
 * listening there.
 */
function sendControlRequest(socketPath, command, args = {}, { timeoutMs = 150_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error(`FluentFlow did not answer "${command}" in time.`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);

    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ command, args })}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('end', () => {
      clearTimeout(timer);
      let message;
      try {
        message = JSON.parse(buffer.trim());
      } catch {
        reject(new Error('FluentFlow sent an answer that is not JSON.'));
        return;
      }
      if (message.ok) resolve(message.result);
      else reject(new Error(message.error ?? 'FluentFlow refused the request.'));
    });
  });
}

/** A socket file left by a copy that crashed would make `listen` fail. */
function removeStaleSocket(socketPath) {
  try {
    if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath);
  } catch {
    // Nothing there.
  }
}

/**
 * The last few hundred console lines from the page, so `cli logs` can show
 * what the app warned about without DevTools.
 */
function createLogBuffer(limit = 500) {
  const lines = [];
  return {
    add(level, message, source) {
      lines.push({ at: new Date().toISOString(), level, message: String(message).slice(0, 4000), source });
      if (lines.length > limit) lines.splice(0, lines.length - limit);
    },
    list({ limit: count = 50, level } = {}) {
      const wanted = level === 'error' ? ['error'] : level === 'warning' ? ['warning', 'error'] : null;
      const matching = wanted ? lines.filter((line) => wanted.includes(line.level)) : lines;
      return matching.slice(-Math.max(1, Math.min(Number(count) || 50, limit)));
    },
  };
}

/** Electron reports console levels as names in new versions and numbers in old ones. */
function consoleLevelName(level) {
  if (typeof level === 'string') return level === 'warn' ? 'warning' : level;
  return ['debug', 'info', 'warning', 'error'][level] ?? 'info';
}

module.exports = {
  controlSocketPath,
  startControlServer,
  sendControlRequest,
  createLogBuffer,
  consoleLevelName,
};
