// Reading a typed trip with AI: the checks on the model's answer, the prompt,
// and the Gemini client's handling of answers and failures. No network and
// no database: fetch is replaced.

const test = require('node:test');
const assert = require('node:assert/strict');

const gemini = require('../services/ai/gemini');
const tx = require('../services/ai/tripExtract');
const { looksLikeTrip } = require('../services/telegram/aiEntry');

const today = new Date(2026, 11, 19); // Saturday
const candidates = {
  vehicles: [
    { key: 'v1', id: 'veh-a', label: 'P1 · KL 07 B 1003', model: 'Etios' },
    { key: 'v2', id: 'veh-b', label: 'KL 07 C 2004', model: 'Innova' }
  ],
  drivers: [{ key: 'd1', id: 'drv-a', name: 'Raju' }],
  contracts: [{ key: 'c1', id: 'con-a', name: 'ABC School' }]
};
const clean = (raw) => tx.cleanExtraction(raw, { today, candidates });

test('cleanExtraction: a full savari trip keeps every value, with ids for keys', () => {
  const draft = clean({
    isTrip: true, tripType: 'savari', vehicleKey: 'v1', driverKey: 'd1', date: '2026-12-18',
    startKm: 45230, endKm: 45410, fromPlace: ' ആലുവ ', toPlace: 'Airport',
    clientName: 'Suresh', clientMobile: '94470 12345', fare: 1499.6, driverSalary: 400, driverSalaryPaid: true
  });
  assert.deepEqual(draft, {
    isTrip: true, type: 'savari', vehicleId: 'veh-a', driverId: 'drv-a', date: '2026-12-18',
    startKm: 45230, endKm: 45410, fromPlace: 'ആലുവ', toPlace: 'Airport',
    clientName: 'Suresh', clientMobile: '94470 12345', fare: 1500, salary: 400, salaryPaid: true
  });
  assert.equal(clean({ isTrip: true, driverSalaryPaid: false }).salaryPaid, undefined, 'not paid is the default');
  assert.equal(clean({ isTrip: true, driverSalaryPaid: 'yes' }).salaryPaid, undefined);
  assert.equal(clean({ isTrip: true, driverSalary: 0 }).salary, undefined, 'an unstated salary the model filled with 0');
});

test('cleanExtraction: not a trip, or no answer, is { isTrip: false }', () => {
  assert.deepEqual(clean({ isTrip: false, fare: 100 }), { isTrip: false });
  assert.deepEqual(clean(null), { isTrip: false });
  assert.deepEqual(clean('yes'), { isTrip: false });
});

test('cleanExtraction: a key not on the list is dropped, never used', () => {
  const draft = clean({ isTrip: true, vehicleKey: 'v9', driverKey: 'veh-a', contractKey: 'c7' });
  assert.deepEqual(draft, { isTrip: true });
});

test('cleanExtraction: a contract trip takes the contract, not a passenger or fare', () => {
  const draft = clean({
    isTrip: true, tripType: 'savari', contractKey: 'c1', clientName: 'Someone', fare: 900,
    discountPercent: 10, startKm: 100, endKm: 140
  });
  assert.equal(draft.type, 'contract');
  assert.equal(draft.contractId, 'con-a');
  assert.equal(draft.clientName, undefined);
  assert.equal(draft.fare, undefined);
  assert.equal(draft.discountPercent, undefined);
  assert.equal(draft.endKm, 140);
});

test('cleanExtraction: km readings must run forwards, or neither is kept', () => {
  assert.deepEqual(clean({ isTrip: true, startKm: 500, endKm: 400 }), { isTrip: true });
  assert.deepEqual(clean({ isTrip: true, startKm: 500, endKm: 500 }), { isTrip: true });
  assert.deepEqual(clean({ isTrip: true, startKm: 500 }), { isTrip: true, startKm: 500 });
  assert.deepEqual(clean({ isTrip: true, startKm: -1, endKm: 10 }), { isTrip: true });
});

test('cleanExtraction: a distance counts only without readings', () => {
  assert.deepEqual(clean({ isTrip: true, distanceKm: 18 }), { isTrip: true, distanceKm: 18 });
  assert.equal(clean({ isTrip: true, startKm: 10, endKm: 20, distanceKm: 18 }).distanceKm, undefined);
  assert.equal(clean({ isTrip: true, distanceKm: 0 }).distanceKm, undefined);
});

test('cleanExtraction: dates from 2020 up to today only', () => {
  assert.equal(clean({ isTrip: true, date: '2026-12-19' }).date, '2026-12-19');
  assert.equal(clean({ isTrip: true, date: '2026-12-20' }).date, undefined, 'tomorrow');
  assert.equal(clean({ isTrip: true, date: '2019-12-31' }).date, undefined);
  assert.equal(clean({ isTrip: true, date: '2026-02-30' }).date, undefined);
  assert.equal(clean({ isTrip: true, date: '18/12/2026' }).date, undefined);
});

test('cleanExtraction: doubtful text and money are left out', () => {
  const draft = clean({
    isTrip: true, tripType: 'savari', fromPlace: 'x'.repeat(61), toPlace: '   ',
    clientName: 'Anu', clientMobile: '123', fare: 0, discountPercent: 120, driverSalary: -5
  });
  assert.deepEqual(draft, { isTrip: true, type: 'savari', clientName: 'Anu' });
});

test('buildUserText: today, the lists by key, and the message; no phone numbers', () => {
  const text = tx.buildUserText('ഇന്നലെ P1 രാജു 45230 45410', { today, candidates });
  assert.match(text, /TODAY: 2026-12-19 \(Saturday\)/);
  assert.match(text, /v1: P1 · KL 07 B 1003 · Etios/);
  assert.match(text, /d1: Raju/);
  assert.match(text, /c1: ABC School/);
  assert.match(text, /MESSAGE:\nഇന്നലെ P1 രാജു 45230 45410$/);
  const empty = tx.buildUserText('x', { today, candidates: { vehicles: [], drivers: [], contracts: [] } });
  assert.match(empty, /DRIVERS:\n\(none\)/);
});

test('makeCandidates: short keys in list order', () => {
  const made = tx.makeCandidates({
    vehicles: [{ _id: 'a', vehicleNumber: 'KL 1', shortName: 'P1', model: 'Etios' }],
    drivers: [{ _id: 'b', name: 'Raju', phone: '999' }],
    contracts: [{ _id: 'c', contractName: 'ABC' }]
  }, (v) => `${v.shortName} · ${v.vehicleNumber}`);
  assert.deepEqual(made, {
    vehicles: [{ key: 'v1', id: 'a', label: 'P1 · KL 1', model: 'Etios' }],
    drivers: [{ key: 'd1', id: 'b', name: 'Raju' }],
    contracts: [{ key: 'c1', id: 'c', name: 'ABC' }]
  });
  assert.ok(!JSON.stringify(made).includes('999'), 'no phone numbers');
});

test('looksLikeTrip: digits or a few words, not "ok"', () => {
  assert.equal(looksLikeTrip('ok'), false);
  assert.equal(looksLikeTrip('thank you'), false);
  assert.equal(looksLikeTrip('P1 45230 45410'), true);
  assert.equal(looksLikeTrip('ഇന്നലെ P1 ആലുവ എയർപോർട്ട്'), true);
  assert.equal(looksLikeTrip('x '.repeat(400)), true, 'a descriptive message of a few sentences');
  assert.equal(looksLikeTrip('x'.repeat(1501)), false);
});

// ------------------------------------------------------------ Gemini client

const realFetch = globalThis.fetch;
const reply = (status, body) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body
});

test('gemini: off without a key', async () => {
  delete process.env.GEMINI_API_KEY;
  assert.equal(gemini.isEnabled(), false);
  await assert.rejects(gemini.generateJson({ system: 's', parts: [], schema: {} }), { reason: 'disabled' });
});

test('gemini: answers, failures and what is logged', async (t) => {
  process.env.GEMINI_API_KEY = 'test-key';
  const logged = [];
  const realLog = console.log;
  console.log = (line) => logged.push(line);
  t.after(() => {
    console.log = realLog;
    globalThis.fetch = realFetch;
    delete process.env.GEMINI_API_KEY;
  });

  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return reply(200, {
      candidates: [{ content: { parts: [{ text: '{"isTrip":true,"vehicleKey":"v1"}' }] } }],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20 }
    })();
  };
  const result = await tx.extractTrip('P1 45230 45410 secret-name', { today, candidates });
  assert.deepEqual(result.draft, { isTrip: true, vehicleId: 'veh-a' });
  assert.match(request.url, /models\/gemini-[^:]+:generateContent$/);
  assert.equal(request.options.headers['x-goog-api-key'], 'test-key');
  assert.ok(!request.url.includes('test-key'), 'the key goes in a header, not the URL');
  const body = JSON.parse(request.options.body);
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(body.generationConfig.responseJsonSchema, tx.TRIP_SCHEMA);
  assert.equal(body.generationConfig.temperature, 0);
  assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'low' }, 'little thinking: fast answers');

  const line = JSON.parse(logged.at(-1).replace(/^\[ai\] /, ''));
  assert.equal(line.outcome, 'ok');
  assert.equal(line.inputTokens, 300);
  assert.equal(line.feature, 'trip-extract');
  assert.ok(!logged.join('\n').includes('secret-name'), 'the message is never logged');

  process.env.GEMINI_THINKING = 'default';
  await tx.extractTrip('x', { today, candidates });
  assert.equal(JSON.parse(request.options.body).generationConfig.thinkingConfig, undefined);
  delete process.env.GEMINI_THINKING;

  process.env.GEMINI_MODEL = 'gemini-other';
  await tx.extractTrip('x', { today, candidates });
  assert.match(request.url, /models\/gemini-other:generateContent$/);
  delete process.env.GEMINI_MODEL;

  globalThis.fetch = reply(429, { error: { message: 'Resource exhausted' } });
  await assert.rejects(tx.extractTrip('x', { today, candidates }), { reason: 'quota', status: 429 });

  globalThis.fetch = reply(500, null);
  await assert.rejects(tx.extractTrip('x', { today, candidates }), { reason: 'http' });

  globalThis.fetch = reply(200, { candidates: [{ content: { parts: [{ text: 'not json' }] } }] });
  await assert.rejects(tx.extractTrip('x', { today, candidates }), { reason: 'bad_json' });

  globalThis.fetch = reply(200, { promptFeedback: { blockReason: 'SAFETY' } });
  await assert.rejects(tx.extractTrip('x', { today, candidates }), { reason: 'blocked' });

  globalThis.fetch = async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); };
  await assert.rejects(tx.extractTrip('x', { today, candidates }), { reason: 'timeout' });

  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(tx.extractTrip('x', { today, candidates }), { reason: 'network' });
});

test('gemini: a busy or slow model hands over to the fallback, once', async (t) => {
  process.env.GEMINI_API_KEY = 'test-key';
  const realLog = console.log;
  console.log = () => {};
  t.after(() => {
    console.log = realLog;
    globalThis.fetch = realFetch;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_FALLBACK_MODEL;
  });
  const ok = { candidates: [{ content: { parts: [{ text: '{"isTrip":false}' }] } }] };
  let urls;
  /** Answers with [statuses] in turn, recording which model was asked. */
  const answers = (...statuses) => {
    urls = [];
    globalThis.fetch = async (url) => {
      urls.push(url.match(/models\/([^:]+):/)[1]);
      const status = statuses.shift();
      if (status === 'timeout') throw Object.assign(new Error('t'), { name: 'TimeoutError' });
      return reply(status, status === 200 ? ok : { error: { message: 'x' } })();
    };
  };
  const ask = (extra = {}) => gemini.generateJson({ system: 's', parts: [{ text: 'x' }], schema: {}, ...extra });

  answers(503, 200);
  let result = await ask();
  assert.deepEqual(urls, [gemini.DEFAULT_MODEL, gemini.DEFAULT_FALLBACK_MODEL]);
  assert.equal(result.fellBack, true);
  assert.equal(result.model, gemini.DEFAULT_FALLBACK_MODEL);

  for (const first of [429, 500, 'timeout']) {
    answers(first, 200);
    assert.equal((await ask()).fellBack, true, `after ${first}`);
  }

  answers(200);
  result = await ask();
  assert.equal(result.fellBack, false);
  assert.equal(urls.length, 1);

  // A bad request would fail on any model: not tried again.
  answers(400, 200);
  await assert.rejects(ask(), { reason: 'http', status: 400 });
  assert.equal(urls.length, 1);

  // Both busy: the second error is the one reported, and no third try.
  answers(503, 503, 200);
  await assert.rejects(ask(), { reason: 'overloaded' });
  assert.equal(urls.length, 2);

  answers(503, 200);
  await assert.rejects(ask({ fallback: false }), { reason: 'overloaded' });
  assert.equal(urls.length, 1, 'the eval measures one model');

  process.env.GEMINI_FALLBACK_MODEL = 'none';
  answers(503, 200);
  await assert.rejects(ask(), { reason: 'overloaded' });
  assert.equal(urls.length, 1);
});

// ------------------------------------------------------------------ voice

test('buildRequest: typed messages are asked exactly as before; voice adds the audio', () => {
  const typed = tx.buildRequest({ text: 'P1 45230 45410' }, { today, candidates });
  assert.equal(typed.system, tx.SYSTEM);
  assert.equal(typed.schema, tx.TRIP_SCHEMA);
  assert.deepEqual(typed.parts, [{ text: tx.buildUserText('P1 45230 45410', { today, candidates }) }]);
  assert.equal(tx.TRIP_SCHEMA.properties.transcript, undefined, 'typed schema unchanged');

  const voice = tx.buildRequest({ audio: { mimeType: 'audio/ogg', data: 'AAAA' } }, { today, candidates });
  assert.equal(voice.system, tx.VOICE_SYSTEM);
  assert.ok(tx.VOICE_SYSTEM.startsWith(tx.SYSTEM), 'the same rules, plus how to listen');
  assert.equal(voice.schema, tx.VOICE_SCHEMA);
  assert.equal(Object.keys(tx.VOICE_SCHEMA.properties)[0], 'transcript', 'written first: listen, then extract');
  for (const key of Object.keys(tx.TRIP_SCHEMA.properties)) assert.ok(tx.VOICE_SCHEMA.properties[key]);
  assert.match(voice.parts[0].text, /MESSAGE:\n\(the attached voice note\)$/);
  assert.match(voice.parts[0].text, /v1: P1/);
  assert.deepEqual(voice.parts[1], { inlineData: { mimeType: 'audio/ogg', data: 'AAAA' } });
});

test('cleanTranscript: tidied, empty or overlong is null', () => {
  assert.equal(tx.cleanTranscript('  ഇന്ന്   P1  '), 'ഇന്ന് P1');
  assert.equal(tx.cleanTranscript(''), null);
  assert.equal(tx.cleanTranscript(42), null);
  assert.equal(tx.cleanTranscript('x'.repeat(1001)), null);
});

test('extractTrip: a voice note goes as audio and comes back with what was heard', async (t) => {
  process.env.GEMINI_API_KEY = 'test-key';
  const logged = [];
  const realLog = console.log;
  console.log = (line) => logged.push(line);
  t.after(() => {
    console.log = realLog;
    globalThis.fetch = realFetch;
    delete process.env.GEMINI_API_KEY;
  });
  let body;
  globalThis.fetch = async (url, options) => {
    body = JSON.parse(options.body);
    return reply(200, {
      candidates: [{ content: { parts: [{ text: JSON.stringify({ transcript: 'ഇന്ന് പി വൺ 45230 45310', isTrip: true, vehicleKey: 'v1' }) }] } }]
    })();
  };
  const result = await tx.extractTrip({ audio: { mimeType: 'audio/ogg', data: 'T2dnUw==' } }, { today, candidates });
  assert.deepEqual(result.draft, { isTrip: true, vehicleId: 'veh-a' });
  assert.equal(result.transcript, 'ഇന്ന് പി വൺ 45230 45310');
  assert.deepEqual(body.contents[0].parts[1], { inlineData: { mimeType: 'audio/ogg', data: 'T2dnUw==' } });
  assert.deepEqual(body.generationConfig.responseJsonSchema, tx.VOICE_SCHEMA);
  assert.equal(JSON.parse(logged.at(-1).replace(/^\[ai\] /, '')).feature, 'trip-voice');
  assert.ok(!logged.join('').includes('T2dnUw'), 'the audio is never logged');

  const typed = await tx.extractTrip('P1 45230 45310', { today, candidates });
  assert.equal(typed.transcript, null, 'no transcript for a typed message');
});
