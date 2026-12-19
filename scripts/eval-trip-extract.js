// Measures how well the AI reads typed trips: runs every message in
// evals/trip-extract/cases.json through the real model, with the same prompt,
// schema and checks as the bot (services/ai/tripExtract.js), and compares the
// result with what a person would have entered.
//
//   GEMINI_API_KEY=... node scripts/eval-trip-extract.js [--delay 4000] [--timeout 60000] [--only <id>] [--save]
//
// Needs only GEMINI_API_KEY (and GEMINI_MODEL to try another model). It
// touches no database. --delay waits between calls (the free tier allows a
// few requests a minute). --timeout gives each call longer than the bot's
// 20 s, to see how slow a model really is. --save writes the run to
// evals/trip-extract/results/<date>-<model>.json, to compare runs.
//
// What is reported:
//   - correct: expected fields read right
//   - wrong:   expected fields read wrong or missed
//   - guessed: fields filled that a person would have left out (a wrong
//              guess the user has to notice and fix: the worst kind of error)
//   - isTrip:  messages correctly told apart as trip / not a trip
//   - exact:   messages with every field right and nothing guessed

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
const DELAY_MS = Number(option('--delay', 4000));
const ONLY = option('--only', null);
const TIMEOUT_MS = Number(option('--timeout', 60000));
const SAVE = args.includes('--save');

const FIELDS = ['type', 'contractId', 'vehicleId', 'driverId', 'date', 'startKm', 'endKm', 'distanceKm',
  'fromPlace', 'toPlace', 'clientName', 'clientMobile', 'fare', 'discountPercent', 'salary'];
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
    const want = norm(field, expect[field]);
    const have = norm(field, got[field]);
    if (want !== null) fields.push({ field, verdict: want === have ? 'correct' : 'wrong', want: expect[field], have: got[field] });
    else if (have !== null && !NOT_COUNTED_AS_GUESS.has(field)) fields.push({ field, verdict: 'guessed', have: got[field] });
  }
  return { isTripRight: true, fields, exact: fields.every((f) => f.verdict === 'correct') };
}

async function main() {
  if (!gemini.isEnabled()) {
    console.error('Set GEMINI_API_KEY first (from https://aistudio.google.com/apikey).');
    process.exit(1);
  }
  const file = path.join(__dirname, '..', 'evals', 'trip-extract', 'cases.json');
  const suite = JSON.parse(fs.readFileSync(file, 'utf8'));
  const [y, m, d] = suite.today.split('-').map(Number);
  const today = new Date(y, m - 1, d);
  const candidates = tx.makeCandidates(suite.account, vehicleLabel);
  const cases = suite.cases.filter((c) => !ONLY || c.id === ONLY);

  const results = [];
  const totals = { correct: 0, wrong: 0, guessed: 0, isTripRight: 0, exact: 0, errors: 0, ms: 0, slowest: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0 };

  for (const [i, c] of cases.entries()) {
    if (i > 0) await sleep(DELAY_MS);
    let got;
    let call;
    try {
      call = await gemini.generateJson({
        feature: 'trip-extract-eval',
        system: tx.SYSTEM,
        parts: [{ text: tx.buildUserText(c.text, { today, candidates }) }],
        schema: tx.TRIP_SCHEMA,
        timeoutMs: TIMEOUT_MS,
        // One model per run: GEMINI_MODEL is what is measured.
        fallback: false
      });
      got = tx.cleanExtraction(call.data, { today, candidates });
    } catch (error) {
      totals.errors++;
      console.log(`✖ ${c.id}: ${error.reason || 'error'} ${error.message}`);
      results.push({ id: c.id, error: error.message });
      continue;
    }
    const s = score(c.expect, got);
    totals.ms += call.ms;
    totals.inputTokens += call.usage.inputTokens || 0;
    totals.outputTokens += call.usage.outputTokens || 0;
    totals.thinkingTokens += call.usage.thinkingTokens || 0;
    totals.slowest = Math.max(totals.slowest, call.ms);
    if (s.isTripRight) totals.isTripRight++;
    if (s.exact) totals.exact++;
    for (const f of s.fields) totals[f.verdict]++;

    const problems = s.isTripRight
      ? s.fields.filter((f) => f.verdict !== 'correct')
        .map((f) => (f.verdict === 'guessed' ? `${f.field}: guessed ${JSON.stringify(f.have)}` : `${f.field}: want ${JSON.stringify(f.want)} got ${JSON.stringify(f.have)}`))
      : [`isTrip: want ${c.expect.isTrip} got ${got.isTrip}`];
    console.log(`${s.exact ? '✔' : '✖'} ${c.id} (${call.ms} ms)${problems.length ? `\n    ${problems.join('\n    ')}` : ''}`);
    results.push({ id: c.id, exact: s.exact, isTripRight: s.isTripRight, fields: s.fields, ms: call.ms, raw: call.data });
  }

  const answered = cases.length - totals.errors;
  const expectedFields = totals.correct + totals.wrong;
  const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');
  const summary = {
    model: process.env.GEMINI_MODEL || gemini.DEFAULT_MODEL,
    thinking: process.env.GEMINI_THINKING || gemini.DEFAULT_THINKING,
    cases: cases.length,
    errors: totals.errors,
    exact: pct(totals.exact, answered),
    isTrip: pct(totals.isTripRight, answered),
    fieldAccuracy: pct(totals.correct, expectedFields),
    guessedFields: totals.guessed,
    avgMs: answered ? Math.round(totals.ms / answered) : null,
    slowestMs: totals.slowest,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    thinkingTokens: totals.thinkingTokens
  };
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
