import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, beforeEach } from 'node:test';

/**
 * The shell's background audio run, which spends the user's Gemini credit on
 * its own: it must skip clips already on disk, make each distinct clip once,
 * slow down rather than give up on a rate limit or a busy GPU server, and stop
 * on a refused key.
 *
 * Electron and the keychain-backed key store are stubbed; the Gemini API is a
 * fake `fetch`. Everything else, the vendored core included, is real.
 */

const userData = mkdtempSync(join(tmpdir(), 'fluentflow-speech-'));
after(() => rmSync(userData, { recursive: true, force: true }));

let apiKey = 'test-key';
let speechServer = 'http://gpu-box:8765';
let speechServerToken = null;
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => userData } };
  if (request === './cloud' && parent?.filename?.endsWith('ai.js')) {
    return { apiKey: () => apiKey, speechServer: () => speechServer, speechServerToken: () => speechServerToken, model: () => undefined, status: () => ({}) };
  }
  if (request === './dictionary' && parent?.filename?.endsWith('ai.js')) return { status: () => ({}) };
  return originalLoad.call(this, request, parent, isMain);
};
/** Set to make the next clip's save fail halfway, as quitting or a full disk does. */
let cutShort = false;
const { writeFile } = fsPromises;
fsPromises.writeFile = async (file, data, ...rest) => {
  if (!cutShort) return writeFile(file, data, ...rest);
  cutShort = false;
  await writeFile(file, data.subarray(0, 10));
  throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
};
const ai = createRequire(import.meta.url)('../ai.js');

const calls = [];
let respond = () => wavResponse();
/** Requests to the OmniVoice server, and how many were open at once. */
const omniCalls = [];
let omniOpen = 0;
let omniMostOpen = 0;
/** Responses wait until this many requests are open (or 500 ms pass), like a GPU batch filling up. */
let omniBatch = 1;
let respondOmni = () => new Response(Buffer.from(wavBytes()), { headers: { 'content-type': 'audio/wav' } });
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/speech')) {
    omniCalls.push({ url, authorization: init.headers?.authorization, ...JSON.parse(init.body) });
    omniOpen++;
    omniMostOpen = Math.max(omniMostOpen, omniOpen);
    try {
      // Stay open until a batch has gathered, as the GPU server does.
      const opened = Date.now();
      while (omniOpen < omniBatch && Date.now() - opened < 500) await new Promise((resolve) => setTimeout(resolve, 1));
      return await respondOmni();
    } finally {
      omniOpen--;
    }
  }
  calls.push(JSON.parse(init.body).contents[0].parts[0].text);
  return respond();
};

/** A short, valid WAV, as the OmniVoice server sends. */
function wavBytes() {
  const pcm = new Uint8Array(4800);
  const wav = new Uint8Array(44 + pcm.length);
  const view = new DataView(wav.buffer);
  wav.set(Buffer.from('RIFF'), 0);
  view.setUint32(4, 36 + pcm.length, true);
  wav.set(Buffer.from('WAVEfmt '), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true);
  view.setUint32(28, 48000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  wav.set(Buffer.from('data'), 36);
  view.setUint32(40, pcm.length, true);
  return wav;
}

function wavResponse() {
  const pcm = Buffer.from([1, 0, 2, 0]).toString('base64');
  return new Response(
    JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: pcm } }] } }] }),
    { status: 200 },
  );
}

/** Resolve once the run has nothing left to do. */
function run(items, voice) {
  return new Promise((resolve) => {
    void ai.prepareSpeech(items, voice, (status) => {
      if (!status.running) resolve(status);
    }).then((status) => {
      if (!status.running) resolve(status);
    });
  });
}

/**
 * Turn the event loop until `ready()` holds, moving the mocked clock by
 * `stepMs` between turns. The clip cache is real disk I/O, which finishes on
 * its own time, so a fixed number of turns is not enough on a slow CI runner;
 * this waits on the condition instead, for up to five seconds of real time.
 */
async function until(t, ready, stepMs = 0) {
  const started = performance.now();
  while (!ready()) {
    if (performance.now() - started > 5_000) throw new Error('timed out waiting for the backfill');
    await new Promise((resolve) => setImmediate(resolve));
    if (stepMs) t.mock.timers.tick(stepMs);
  }
}

beforeEach(() => {
  calls.length = 0;
  respond = () => wavResponse();
  apiKey = 'test-key';
  speechServer = 'http://gpu-box:8765';
  speechServerToken = null;
  omniCalls.length = 0;
  omniOpen = 0;
  omniMostOpen = 0;
  omniBatch = 1;
  respondOmni = () => new Response(Buffer.from(wavBytes()), { headers: { 'content-type': 'audio/wav' } });
  rmSync(join(userData, 'speech-cache'), { recursive: true, force: true });
});

test('every distinct card gets one clip on disk, and a second pass makes none', async () => {
  const items = [
    { text: 'Baš ti hvala.', language: 'bs' },
    { text: 'Baš ti hvala.', language: 'bs' },
    { text: ' fugaz ', language: 'es' },
    { text: 'tramposo', language: 'es' },
    { text: '', language: 'es' },
    { text: 'unsupported', language: 'fr' },
  ];

  const first = await run(items, 'Aoede');
  assert.equal(first.total, 3);
  assert.equal(first.ready, 3);
  assert.equal(first.failed, 0);
  assert.equal(calls.length, 3);
  assert.equal(readdirSync(join(userData, 'speech-cache')).length, 3);

  calls.length = 0;
  const second = await run(items, 'Aoede');
  assert.equal(second.ready, 3);
  assert.equal(calls.length, 0, 'clips already on disk are not paid for twice');
});

test('a rate limit slows the run down and retries instead of dropping the card', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let limited = 1;
  respond = () => (limited-- > 0 ? new Response('{}', { status: 429 }) : wavResponse());

  let status = null;
  void run([{ text: 'Da, da.', language: 'bs' }], 'Aoede').then((value) => {
    status = value;
  });
  // Let the 429 land, then let the back-off elapse.
  await until(t, () => status !== null, 20_000);
  assert.equal(status.ready, 1);
  assert.equal(status.failed, 0);
  assert.equal(calls.length, 2);
});

test('the daily cap pauses the run until the reset time, then it carries on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let capped = 1;
  const daily = JSON.stringify({
    error: {
      message: 'Quota exceeded for metric: generate_requests_per_model_per_day, limit: 100',
      details: [{ retryDelay: '3600s' }],
    },
  });
  respond = () => (capped-- > 0 ? new Response(daily, { status: 429 }) : wavResponse());

  const seen = [];
  let status = null;
  void ai.prepareSpeech([{ text: 'Da, da.', language: 'bs' }, { text: 'Da, je.', language: 'bs' }], 'Aoede', (value) => {
    seen.push(value);
    if (!value.running) status = value;
  });

  // The capped request lands without the clock moving: the run is paused.
  // The clock moves a second a turn: enough to clear any short back-off an
  // earlier test left in the shell's (module-wide) run, far short of the hour.
  await until(t, () => seen.some((value) => value.resumesAt), 1_000);
  const paused = seen.find((value) => value.resumesAt);
  assert.equal(paused.failed, 0, 'nothing is marked failed for hitting the cap');
  assert.ok(Date.parse(paused.resumesAt) - Date.now() >= 3_000_000, 'it waits for the reset Gemini gave');

  // Once the hour passes, the capped card is made and the run finishes.
  await until(t, () => status !== null, 10 * 60_000);
  assert.equal(status.ready, 2);
  assert.equal(status.failed, 0);
});

test('a refused key stops the run rather than failing every card one by one', async () => {
  respond = () => new Response('{}', { status: 403 });
  const items = Array.from({ length: 12 }, (_, i) => ({ text: `rečenica ${i}.`, language: 'bs' }));

  const status = await run(items, 'Aoede');
  assert.equal(status.ready, 0);
  assert.match(status.error, /API key was refused/);
  assert.ok(calls.length <= 4, `stopped after the first wave, made ${calls.length} calls`);
});

test('without a key nothing is attempted', async () => {
  apiKey = '';
  const status = await ai.prepareSpeech([{ text: 'Da.', language: 'bs' }], 'Aoede', () => undefined);
  assert.match(status.error, /Gemini API key/);
  assert.equal(calls.length, 0);
});

test('a recording that came with the deck is played and counted, and Gemini is not asked', async () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 9, 9]);
  assert.equal(await ai.saveRecordings([{ text: 'Es lo que es.', language: 'es', audio: mp3 }]), 1);

  assert.deepEqual([...(await ai.speech({ text: 'Es lo que es.', language: 'es', voice: 'Leda' }))], [...mp3]);
  const status = await run([{ text: 'Es lo que es.', language: 'es' }, { text: 'tramposo', language: 'es' }], 'Aoede');
  assert.equal(status.total, 2);
  assert.equal(status.ready, 2);
  assert.deepEqual(calls, ['tramposo'], 'only the card without a recording is made');
});

test('deck recordings are listed for upload once per account', async () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 1]);
  await ai.saveRecordings([
    { text: 'Uno.', language: 'es', audio: mp3 },
    { text: 'Dos.', language: 'es', audio: mp3 },
  ]);

  const first = await ai.pendingRecordings('user-a', 1);
  assert.equal(first.length, 1);
  assert.match(first[0].id, /^[0-9a-f]{64}$/);
  assert.deepEqual([...Buffer.from(first[0].audio, 'base64')], [...mp3]);

  await ai.markRecordingsUploaded('user-a', [first[0].id]);
  const rest = await ai.pendingRecordings('user-a', 50);
  assert.equal(rest.length, 1);
  assert.notEqual(rest[0].id, first[0].id);

  // Another account on the same computer still has both to send.
  assert.equal((await ai.pendingRecordings('user-b', 50)).length, 2);
});

test('an OmniVoice voice is made on the GPU server, a full batch at a time, and Gemini is not asked', async () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ text: `kartica ${i}`, language: i % 2 ? 'es' : 'bs' }));
  omniBatch = 16;
  const status = await run(items, 'omnivoice:female');

  assert.equal(status.ready, 40);
  assert.equal(status.failed, 0);
  assert.equal(calls.length, 0, 'no Gemini requests');
  assert.equal(omniCalls.length, 40);
  // Cards reach the server in whatever order their cache checks finish.
  const first = omniCalls.find((call) => call.text === 'kartica 0');
  assert.equal(first.url, 'http://gpu-box:8765/speech');
  assert.deepEqual({ language: first.language, voice: first.voice }, { language: 'bs', voice: 'female' });
  assert.equal(omniMostOpen, 16, 'keeps one batch of 16 in flight');
});

test('Gemini and OmniVoice clips of the same card are cached apart', async () => {
  await run([{ text: 'Baš ti hvala.', language: 'bs' }], 'Aoede');
  const status = await run([{ text: 'Baš ti hvala.', language: 'bs' }], 'omnivoice:male');
  assert.equal(status.ready, 1);
  assert.equal(omniCalls.length, 1, 'the Gemini clip does not stand in for the OmniVoice one');
  assert.equal(readdirSync(join(userData, 'speech-cache')).length, 2);
});

test('an OmniVoice server that is off or too busy is waited for, then the run carries on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let down = true;
  respondOmni = () => {
    if (down) throw new TypeError('fetch failed');
    return new Response(Buffer.from(wavBytes()), { headers: { 'content-type': 'audio/wav' } });
  };
  const items = Array.from({ length: 100 }, (_, i) => ({ text: `rečenica ${i}.`, language: 'bs' }));

  const seen = [];
  let status = null;
  void ai.prepareSpeech(items, 'omnivoice:female', (value) => {
    seen.push(value);
    if (!value.running) status = value;
  });

  // The first batch fails and the run waits rather than ending or marking cards failed.
  await until(t, () => seen.some((value) => value.waiting));
  const waiting = seen.find((value) => value.waiting);
  assert.equal(waiting.running, true);
  assert.equal(waiting.failed, 0);
  assert.match(waiting.error, /Can't reach the OmniVoice server at http:\/\/gpu-box:8765/);
  const firstWave = omniCalls.length;
  assert.ok(firstWave <= 16, `one batch, then a wait: made ${firstWave} calls`);

  // After the wait it asks again, with fewer at once.
  await until(t, () => omniCalls.length > firstWave, 1_000);
  await until(t, () => seen.at(-1).waiting, 100);
  assert.ok(omniCalls.length - firstWave <= 8, `the second try is smaller: ${omniCalls.length - firstWave} calls`);

  // Once the server is back, every card is made and the message clears.
  down = false;
  await until(t, () => status !== null, 1_000);
  assert.equal(status.ready, 100);
  assert.equal(status.failed, 0);
  assert.equal(status.error, null);
  assert.equal(status.waiting, false);
});

test('without an OmniVoice server address nothing is attempted, even with a Gemini key', async () => {
  speechServer = null;
  const status = await ai.prepareSpeech([{ text: 'Da.', language: 'bs' }], 'omnivoice:female', () => undefined);
  assert.match(status.error, /OmniVoice server address/);
  assert.equal(omniCalls.length + calls.length, 0);
});

test("a deck's own recording still comes first with an OmniVoice voice", async () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 8, 8]);
  await ai.saveRecordings([{ text: 'Es lo que es.', language: 'es', audio: mp3 }]);

  const status = await run([{ text: 'Es lo que es.', language: 'es' }, { text: 'tramposo', language: 'es' }], 'omnivoice:female');
  assert.equal(status.ready, 2);
  assert.deepEqual(omniCalls.map((call) => call.text), ['tramposo'], 'the recorded card is not sent to the GPU');
  assert.deepEqual([...(await ai.speech({ text: 'Es lo que es.', language: 'es', voice: 'omnivoice:female' }))], [...mp3]);
});

test('a saved server token goes with every OmniVoice request', async () => {
  speechServerToken = 'meshnet-secret';
  await run([{ text: 'Da.', language: 'bs' }], 'omnivoice:male');
  assert.equal(omniCalls[0].authorization, 'Bearer meshnet-secret');
});

test('a clip the model gets wrong is not paid for again on the next pass', async (t) => {
  // A minute of audio for one word.
  const long = Buffer.alloc(24_000 * 2 * 60).toString('base64');
  respond = () => new Response(
    JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: long } }] } }] }),
    { status: 200 },
  );
  const items = [{ text: 'equivocado', language: 'es' }];
  assert.equal((await run(items, 'Aoede')).failed, 1);
  assert.equal(calls.length, 1);

  const again = await run(items, 'Aoede');
  assert.equal(calls.length, 1, 'the next pass leaves it alone');
  assert.equal(again.failed, 1, 'and still reports it');
  assert.ok(again.error);

  // A day later it gets another chance.
  respond = () => wavResponse();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * 60 * 60_000 });
  assert.equal((await run(items, 'Aoede')).ready, 1);
  assert.equal(calls.length, 2);
});

for (const [name, answer] of [
  ['that is off', () => { throw new TypeError('fetch failed'); }],
  ['paused for other work', () => new Response('{"error":"OmniVoice is paused."}', { status: 503 })],
]) {
  test(`asking again does not cut short the wait for an OmniVoice server ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    speechServer = `http://gpu-${name.length}:8765`;
    let down = true;
    respondOmni = () => (down ? answer() : new Response(Buffer.from(wavBytes()), { headers: { 'content-type': 'audio/wav' } }));
    const items = Array.from({ length: 40 }, (_, i) => ({ text: `čekanje ${name} ${i}.`, language: 'bs' }));
    let last = null;
    const ask = () => ai.prepareSpeech(items, 'omnivoice:female', (value) => { last = value; });

    await ask();
    await until(t, () => omniCalls.length === 16 && omniOpen === 0 && last.waiting);
    for (let pass = 0; pass < 3; pass++) {
      await ask();
      for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(omniCalls.length, 16, 'no request before the wait is over');
    assert.equal(last.waiting, true);

    down = false;
    await until(t, () => !last.running, 1_000);
    assert.equal(last.ready, 40);
    assert.equal(last.failed, 0);
  });
}

test('a save cut short leaves nothing behind that passes for a finished clip', async () => {
  const cache = join(userData, 'speech-cache');
  await run([{ text: 'antes', language: 'es' }], 'Aoede');
  const before = readdirSync(cache).sort();

  const item = { text: 'a medias', language: 'es', voice: 'Aoede' };
  cutShort = true;
  await assert.rejects(ai.speech(item), /no space left/);
  assert.deepEqual(readdirSync(cache).sort(), before);

  // So it is simply made again, and this time it is whole.
  const clip = await ai.speech(item);
  const added = readdirSync(cache).filter((name) => !before.includes(name));
  assert.equal(added.length, 1);
  assert.deepEqual(readFileSync(join(cache, added[0])), Buffer.from(clip));
});
