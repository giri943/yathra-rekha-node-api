// Measures how well the AI reads trips, typed or spoken: runs every case in
// evals/trip-extract/cases.json through the real model, with the same prompt,
// schema and checks as the bot (services/ai/tripExtract.js), and compares the
// result with what a person would have entered.
//
//   GEMINI_API_KEY=... node scripts/eval-trip-extract.js [--delay 5000] [--timeout 60000] [--only <id>] [--text | --voice] [--fresh] [--save]
//
// Voice cases have "audio": a recording of their "script" read aloud, at
// evals/trip-extract/<audio> (.ogg from Telegram, .mp3, .wav or .m4a). The
// recordings are a real voice, so that folder is gitignored: a case whose
// file is missing is skipped, not failed. The transcript the model wrote is
// printed under each voice case. --text or --voice runs only that kind.
//
// Cached answers (evals/trip-extract/cache.json): a model's answer is kept,
// keyed by everything that decides it (model, thinking, prompt, schema, and
// the case's full request: today, the vehicle / driver / contract lists and
// the message). A run asks Gemini only for cases whose key is new, so adding
// a case costs one call, and changing only the expected values or the
// server-side checks (cleanExtraction) costs none. Changing the prompt,
// schema, model or the account lists changes every key, so every case runs
// again: that is the regression check. --fresh ignores the cache (to see if
// the model itself has drifted). With everything cached, no key is needed.
//
// Needs GEMINI_API_KEY (and GEMINI_MODEL to try another model) for cases not
// in the cache. It touches no database. --delay waits between calls: about 10 a minute, under
// the free tier's 15 RPM for gemini-3.1-flash-lite (500 a day, shared with the
// bot unless the eval uses its own project's key). --timeout gives each call longer than the bot's
// 10 s, to see how slow a model really is. --save writes the run to
// evals/trip-extract/results/<date>-<model>.json, to compare runs.
//
// What is reported:
//   - correct: expected fields read right
//   - wrong:   expected fields read wrong or missed
//   - guessed: fields filled that a person would have left out (a wrong
//              guess the user has to notice and fix: the worst kind of error)
//   - isTrip:  messages correctly told apart as trip / not a trip
//   - exact:   messages with every field right and nothing guessed

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const gemini = require('../services/ai/gemini');
const tx = require('../services/ai/tripExtract');
const { vehicleLabel } = require('../utils/vehicleName');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const DELAY_MS = Number(option('--delay', 5000));
const ONLY = option('--only', null);
const TIMEOUT_MS = Number(option('--timeout', 60000));
const SAVE = args.includes('--save');
const FRESH = args.includes('--fresh');
const KIND = args.includes('--voice') ? 'voice' : args.includes('--text') ? 'text' : null;
const EVAL_DIR = path.join(__dirname, '..', 'evals', 'trip-extract');
const AUDIO_TYPES = { '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4' };
const CACHE_FILE = path.join(__dirname, '..', 'evals', 'trip-extract', 'cache.json');

const FIELDS = ['type', 'contractId', 'vehicleId', 'driverId', 'date', 'startKm', 'endKm', 'distanceKm',
  'fromPlace', 'toPlace', 'clientName', 'clientMobile', 'fare', 'discountPercent', 'salary', 'salaryPaid'];
// A guess here is harmless or expected: the type follows from other fields.
const NOT_COUNTED_AS_GUESS = new Set(['type']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (field, value) => {
  if (value === undefined || value === null) return null;
  if (field === 'clientMobile') return String(value).replace(/\D/g, '');
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim().toLowerCase();
  return value;
};

/** One case's result: per-field verdicts. */
function score(expect, got) {
  const fields = [];
  if (expect.isTrip !== got.isTrip) return { isTripRight: false, fields, exact: false };
  if (!expect.isTrip) return { isTripRight: true, fields, exact: true };
  for (const field of FIELDS) {
    // A list: any of these answers is right (Malayalam spellings vary).
    const wants = [].concat(expect[field] ?? []).map((w) => norm(field, w));
    const have = norm(field, got[field]);
    if (wants.length) fields.push({ field, verdict: wants.includes(have) ? 'correct' : 'wrong', want: expect[field], have: got[field] });
    else if (have !== null && !NOT_COUNTED_AS_GUESS.has(field)) fields.push({ field, verdict: 'guessed', have: got[field] });
  }
  return { isTripRight: true, fields, exact: fields.every((f) => f.verdict === 'correct') };
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return {}; }
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/**
 * What decides the model's answer, as one key. A typed case's key is the same
 * as before voice cases existed, so their cached answers stay valid; a voice
 * case's adds a hash of the recording (re-recording it asks again).
 */
function cacheKey(model, thinking, request, audioHash) {
  const userText = request.parts[0].text;
  if (!audioHash) return sha256(JSON.stringify({ model, thinking, system: request.system, schema: request.schema, userText }));
  return sha256(JSON.stringify({ model, thinking, system: request.system, schema: request.schema, userText, audio: audioHash }));
}

/** The request for one case, or null when its recording isn't there. */
function requestFor(c, ctx) {
  if (!c.audio) return { request: tx.buildRequest({ text: c.text }, ctx) };
  const file = path.join(EVAL_DIR, c.audio);
  const mimeType = AUDIO_TYPES[path.extname(file).toLowerCase()];
  if (!mimeType) throw new Error(`${c.id}: unknown audio type ${path.extname(file)}`);
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  return { request: tx.buildRequest({ audio: { mimeType, data: bytes.toString('base64') } }, ctx), audioHash: sha256(bytes) };
}

const newTotals = () => ({ cases: 0, correct: 0, wrong: 0, guessed: 0, isTripRight: 0, exact: 0, errors: 0, ms: 0, slowest: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, calls: 0, spentTokens: 0 });

async function main() {
  const suite = JSON.parse(fs.readFileSync(path.join(EVAL_DIR, 'cases.json'), 'utf8'));
  const [y, m, d] = suite.today.split('-').map(Number);
  const today = new Date(y, m - 1, d);
  const candidates = tx.makeCandidates(suite.account, vehicleLabel);
  const kindOf = (c) => (c.audio ? 'voice' : 'text');
  const model = process.env.GEMINI_MODEL || gemini.DEFAULT_MODEL;
  const thinking = process.env.GEMINI_THINKING || gemini.DEFAULT_THINKING;
  const cache = readCache();

  const skipped = [];
  const cases = [];
  for (const c of suite.cases) {
    if ((ONLY && c.id !== ONLY) || (KIND && kindOf(c) !== KIND)) continue;
    const built = requestFor(c, { today, candidates });
    if (!built) { skipped.push(c); continue; }
    cases.push({ ...c, request: built.request, key: cacheKey(model, thinking, built.request, built.audioHash) });
  }
  const toCall = cases.filter((c) => FRESH || !cache[c.key]).length;
  console.log(`${cases.length} cases: ${cases.length - toCall} from the cache, ${toCall} to ask ${model}.`);
  if (skipped.length) {
    console.log(`Skipped ${skipped.length} voice case(s) with no recording yet: ${skipped.map((c) => c.audio).join(', ')}`);
  }
  if (toCall && !gemini.isEnabled()) {
    console.error('Set GEMINI_API_KEY first (from https://aistudio.google.com/apikey).');
    process.exit(1);
  }

  const results = [];
  const totals = newTotals();
  const byKind = { text: newTotals(), voice: newTotals() };
  // Every count goes to the whole run and to its kind (typed or voice).
  const add = (c, field, n = 1) => { totals[field] += n; byKind[kindOf(c)][field] += n; };

  for (const c of cases) {
    const { key } = c;
    add(c, 'cases');
    let got;
    let call = FRESH ? null : cache[key] || null;
    const cached = Boolean(call);
    try {
      if (!call) {
        if (totals.calls > 0) await sleep(DELAY_MS);
        add(c, 'calls');
        const answer = await gemini.generateJson({
          feature: c.audio ? 'trip-voice-eval' : 'trip-extract-eval',
          ...c.request,
          timeoutMs: TIMEOUT_MS,
          // One model per run: GEMINI_MODEL is what is measured.
          fallback: false
        });
        call = { data: answer.data, usage: answer.usage, ms: answer.ms, model: answer.model, at: new Date().toISOString() };
        cache[key] = call;
        // Written after every answer, so a run stopped halfway keeps what it paid for.
        fs.writeFileSync(CACHE_FILE, `${JSON.stringify(cache, null, 2)}\n`);
        add(c, 'spentTokens', (call.usage.inputTokens || 0) + (call.usage.outputTokens || 0) + (call.usage.thinkingTokens || 0));
      }
      got = tx.cleanExtraction(call.data, { today, candidates });
    } catch (error) {
      add(c, 'errors');
      console.log(`✖ ${c.id}: ${error.reason || 'error'} ${error.message}`);
      results.push({ id: c.id, error: error.message });
      continue;
    }
    const s = score(c.expect, got);
    add(c, 'ms', call.ms);
    add(c, 'inputTokens', call.usage.inputTokens || 0);
    add(c, 'outputTokens', call.usage.outputTokens || 0);
    add(c, 'thinkingTokens', call.usage.thinkingTokens || 0);
    totals.slowest = Math.max(totals.slowest, call.ms);
    byKind[kindOf(c)].slowest = Math.max(byKind[kindOf(c)].slowest, call.ms);
    if (s.isTripRight) add(c, 'isTripRight');
    if (s.exact) add(c, 'exact');
    for (const f of s.fields) add(c, f.verdict);
    const transcript = c.audio ? tx.cleanTranscript(call.data.transcript) : undefined;

    const problems = s.isTripRight
      ? s.fields.filter((f) => f.verdict !== 'correct')
        .map((f) => (f.verdict === 'guessed' ? `${f.field}: guessed ${JSON.stringify(f.have)}` : `${f.field}: want ${JSON.stringify(f.want)} got ${JSON.stringify(f.have)}`))
      : [`isTrip: want ${c.expect.isTrip} got ${got.isTrip}`];
    const heard = c.audio ? `\n    🎤 ${transcript === null ? '(no transcript)' : transcript}` : '';
    console.log(`${s.exact ? '✔' : '✖'} ${c.id} (${cached ? 'cached' : `${call.ms} ms`})${heard}${problems.length ? `\n    ${problems.join('\n    ')}` : ''}`);
    results.push({ id: c.id, kind: kindOf(c), exact: s.exact, isTripRight: s.isTripRight, fields: s.fields, ms: call.ms, cached, transcript, raw: call.data });
  }

  const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');
  const report = (t) => {
    const answered = t.cases - t.errors;
    return {
      cases: t.cases,
      errors: t.errors,
      exact: pct(t.exact, answered),
      isTrip: pct(t.isTripRight, answered),
      fieldAccuracy: pct(t.correct, t.correct + t.wrong),
      guessedFields: t.guessed,
      avgMs: answered ? Math.round(t.ms / answered) : null,
      slowestMs: t.slowest,
      avgInputTokens: answered ? Math.round(t.inputTokens / answered) : null
    };
  };
  const summary = {
    model,
    thinking,
    cases: cases.length,
    skippedNoRecording: skipped.length,
    askedThisRun: totals.calls,
    tokensSpentThisRun: totals.spentTokens,
    ...report(totals),
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    thinkingTokens: totals.thinkingTokens
  };
  // Typed and voice side by side, when the run had both.
  if (byKind.text.cases && byKind.voice.cases) summary.byKind = { text: report(byKind.text), voice: report(byKind.voice) };
  console.log('\n', summary);

  if (SAVE) {
    const dir = path.join(__dirname, '..', 'evals', 'trip-extract', 'results');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const out = path.join(dir, `${stamp}-${summary.model}.json`);
    fs.writeFileSync(out, `${JSON.stringify({ summary, results }, null, 2)}\n`);
    console.log(`Saved ${path.relative(process.cwd(), out)}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
