import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMNIVOICE_MODEL,
  OmniVoiceUnreachableError,
  isOmniVoiceVoice,
  isSpeechVoice,
  normalizeOmniVoiceEndpoint,
  pcmToWav,
  synthesizeOmniVoice,
} from '../dist/index.js';

function fakeServer(capture, { status = 200, body, seconds = 0.5 } = {}) {
  return async (url, init) => {
    capture.url = url;
    capture.body = JSON.parse(init.body);
    capture.headers = init.headers;
    if (status !== 200) return Response.json(body ?? {}, { status });
    return new Response(pcmToWav(new Uint8Array(Math.round(seconds * 48_000))), {
      headers: { 'content-type': 'audio/wav' },
    });
  };
}

test('a card goes to the server with its language and the bare voice name, and comes back as WAV', async () => {
  const capture = {};
  const clip = await synthesizeOmniVoice(
    { endpoint: 'http://desktop:8765/', fetchImpl: fakeServer(capture) },
    ' Baš ti hvala. ',
    'bs',
    'omnivoice:male',
  );
  assert.equal(capture.url, 'http://desktop:8765/speech');
  assert.deepEqual(capture.body, { text: 'Baš ti hvala.', language: 'bs', voice: 'male' });
  assert.equal(clip.model, OMNIVOICE_MODEL);
  assert.equal(clip.voice, 'omnivoice:male');
  assert.equal(clip.mimeType, 'audio/wav');
  assert.equal(Buffer.from(clip.audio.slice(0, 4)).toString('ascii'), 'RIFF');
});

test('OmniVoice voices are not Gemini voices, so the hosted server never sends one to Gemini', () => {
  assert.ok(isOmniVoiceVoice('omnivoice:female'));
  assert.ok(!isSpeechVoice('omnivoice:female'));
  assert.ok(!isOmniVoiceVoice('Aoede'));
});

test('an unreachable server is its own error, so the background run can stop instead of retrying every card', async () => {
  const refused = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(
    synthesizeOmniVoice({ endpoint: 'http://desktop:8765', fetchImpl: refused }, 'Da.', 'bs'),
    (error) => error instanceof OmniVoiceUnreachableError && /desktop:8765/.test(error.message),
  );
});

test("the server's own message is passed on with its status", async () => {
  const capture = {};
  await assert.rejects(
    synthesizeOmniVoice(
      { endpoint: 'http://desktop:8765', fetchImpl: fakeServer(capture, { status: 422, body: { error: 'OmniVoice made a silent clip 3 times.' } }) },
      'endeble',
      'es',
    ),
    (error) => error.status === 422 && /silent clip/.test(error.message),
  );
});

test('a clip far longer than the card is refused, as with Gemini', async () => {
  const capture = {};
  await assert.rejects(
    synthesizeOmniVoice({ endpoint: 'http://desktop:8765', fetchImpl: fakeServer(capture, { seconds: 30 }) }, 'Da.', 'bs'),
    (error) => error.status === 422,
  );
});

test('no server address, or text that is too long, never reaches the network', async () => {
  const capture = {};
  await assert.rejects(synthesizeOmniVoice({ endpoint: '', fetchImpl: fakeServer(capture) }, 'Da.', 'bs'), /server address/);
  await assert.rejects(
    synthesizeOmniVoice({ endpoint: 'http://desktop:8765', fetchImpl: fakeServer(capture) }, 'a'.repeat(601), 'bs'),
    /too long/,
  );
  assert.equal(capture.url, undefined);
});

test('a bare host or a trailing slash is turned into a usable address', () => {
  assert.equal(normalizeOmniVoiceEndpoint('desktop:8765'), 'http://desktop:8765');
  assert.equal(normalizeOmniVoiceEndpoint(' http://100.64.0.1:8765/ '), 'http://100.64.0.1:8765');
  assert.equal(normalizeOmniVoiceEndpoint('ftp://desktop'), null);
  assert.equal(normalizeOmniVoiceEndpoint(''), null);
});

test('a token is sent as a bearer header, and none is sent without one', async () => {
  const withToken = {};
  await synthesizeOmniVoice({ endpoint: 'http://desktop:8765', token: ' s3cret ', fetchImpl: fakeServer(withToken) }, 'Da.', 'bs');
  assert.equal(withToken.headers.authorization, 'Bearer s3cret');

  const without = {};
  await synthesizeOmniVoice({ endpoint: 'http://desktop:8765', fetchImpl: fakeServer(without) }, 'Da.', 'bs');
  assert.equal(without.headers.authorization, undefined);
});
