import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The control socket behind `npm run cli`, driven over a real socket: one JSON
 * line in, one out, errors as messages, and a file only this user can open.
 */

const require = createRequire(import.meta.url);
const { controlSocketPath, startControlServer, sendControlRequest, createLogBuffer, consoleLevelName } =
  require('../src/control.js');

function tempDir() {
  // Short on purpose: macOS caps a socket path at 104 bytes.
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ffc-'));
}

test('answers a command with its result, and an error as a message', async () => {
  const dir = tempDir();
  const socketPath = controlSocketPath(dir);
  const server = await startControlServer({
    socketPath,
    handle: async (command, args) => {
      if (command === 'echo') return { args };
      throw new Error(`Unknown command "${command}".`);
    },
  });
  try {
    assert.deepEqual(await sendControlRequest(socketPath, 'echo', { n: 1 }), { args: { n: 1 } });
    await assert.rejects(sendControlRequest(socketPath, 'nope'), /Unknown command "nope"/);
    // Still serving after a failed request.
    assert.deepEqual(await sendControlRequest(socketPath, 'echo'), { args: {} });
  } finally {
    await server.close();
  }
});

test('only this user can open the socket', { skip: process.platform === 'win32' }, async () => {
  const dir = tempDir();
  const socketPath = controlSocketPath(dir);
  const server = await startControlServer({ socketPath, handle: () => 'ok' });
  try {
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  } finally {
    await server.close();
  }
  assert.equal(fs.existsSync(socketPath), false);
});

test('replaces a socket file left behind by a crashed copy', { skip: process.platform === 'win32' }, async () => {
  const dir = tempDir();
  const socketPath = controlSocketPath(dir);
  // A crashed copy leaves a socket file with nothing behind it: listen in a
  // child process and kill it before it can clean up.
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [
    '-e',
    `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => console.log('up'))`,
  ]);
  await new Promise((resolve) => child.stdout.once('data', resolve));
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(fs.lstatSync(socketPath).isSocket(), true);

  const server = await startControlServer({ socketPath, handle: () => 'second' });
  try {
    assert.equal(await sendControlRequest(socketPath, 'ping'), 'second');
  } finally {
    await server.close();
  }
});

test('says nobody is listening with a code the CLI can recognise', async () => {
  const socketPath = controlSocketPath(tempDir());
  await assert.rejects(sendControlRequest(socketPath, 'ping', {}, { timeoutMs: 1000 }), (error) =>
    ['ENOENT', 'ECONNREFUSED'].includes(error.code),
  );
});

test('a Windows pipe name depends on the data folder only, not its case', () => {
  const a = controlSocketPath('C:\\Users\\Ana\\AppData\\Roaming\\FluentFlow', 'win32');
  const b = controlSocketPath('c:\\users\\ana\\appdata\\roaming\\fluentflow', 'win32');
  assert.equal(a, b);
  assert.match(a, /^\\\\\.\\pipe\\fluentflow-control-[0-9a-f]{16}$/);
});

test('the log buffer keeps the newest lines and filters by level', () => {
  const log = createLogBuffer(3);
  log.add('info', 'one');
  log.add('warning', 'two');
  log.add('error', 'three');
  log.add('info', 'four');
  assert.deepEqual(log.list().map((line) => line.message), ['two', 'three', 'four']);
  assert.deepEqual(log.list({ level: 'warning' }).map((line) => line.message), ['two', 'three']);
  assert.deepEqual(log.list({ level: 'error' }).map((line) => line.message), ['three']);
  assert.deepEqual(log.list({ limit: 1 }).map((line) => line.message), ['four']);
  assert.equal(consoleLevelName(2), 'warning');
  assert.equal(consoleLevelName('warn'), 'warning');
  assert.equal(consoleLevelName('error'), 'error');
});
