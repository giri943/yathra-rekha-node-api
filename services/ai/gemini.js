// A thin client for the Gemini API (Google AI Studio), used to read a typed
// Telegram message into a trip draft (./tripExtract.js).
//
// Off unless GEMINI_API_KEY is set: without it, `isEnabled()` is false and
// the bot behaves exactly as before.
//
// Models: GEMINI_MODEL (default below), then GEMINI_FALLBACK_MODEL when the
// first is busy or slow (503 "high demand", 429, a timeout, no network, a
// 5xx). A model being retired, renamed or overloaded is an env change, not a
// code change. GEMINI_FALLBACK_MODEL=none turns the fallback off.
//   Why these defaults (eval, 2026-12-19, free tier): gemini-3.8-flash timed
//   out on most calls and answered 503 "high demand" on others;
//   gemini-3.1-flash-lite read all 24 eval messages with every expected
//   field right, in 1.4 s on average.
//
// Thinking: Gemini 3 models reason before answering, by default at "high".
// Reading a message needs little of it, so calls ask for GEMINI_THINKING
// (default "low", the lowest the newer Flash models accept).
// GEMINI_THINKING=default leaves the model's own setting.
//
// Each attempt waits GEMINI_TIMEOUT_MS (default 10 s), so with the fallback
// he waits 20 s at the very worst.
//
// Every attempt logs one line, "[ai] {...}": feature, model, thinking, time
// taken, token counts and outcome. Never the message or the answer: those
// carry names and phone numbers.
//
// Free tier note: on Google's free tier, prompts may be used to improve their
// products. Send only what the feature needs.

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.1-flash-lite';
const DEFAULT_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_THINKING = 'low';

// Looked up per call, so a test can stand in for it.
const fetchFn = (...args) => (globalThis.fetch || require('node-fetch'))(...args);

const env = (name) => (process.env[name] || '').trim();
const apiKey = () => env('GEMINI_API_KEY');
const model = () => env('GEMINI_MODEL') || DEFAULT_MODEL;
const fallbackModel = () => {
  const name = env('GEMINI_FALLBACK_MODEL') || DEFAULT_FALLBACK_MODEL;
  return name === 'none' ? null : name;
};
const thinking = () => env('GEMINI_THINKING') || DEFAULT_THINKING;
const timeout = () => Number(env('GEMINI_TIMEOUT_MS')) || DEFAULT_TIMEOUT_MS;

/** Whether AI features are switched on for this server. */
const isEnabled = () => Boolean(apiKey());

class AiError extends Error {
  /**
   * [reason]: 'disabled', 'timeout', 'network', 'quota' (429), 'overloaded'
   * (503), 'http' (any other error status), 'blocked' (no answer given),
   * 'bad_json'.
   */
  constructor(reason, message, status = null) {
    super(message);
    this.reason = reason;
    this.status = status;
  }

  /** Google busy, slow or out of reach: another model may well answer. */
  get worthAnotherModel() {
    return ['timeout', 'network', 'quota', 'overloaded'].includes(this.reason) ||
      (this.reason === 'http' && this.status >= 500);
  }
}

function log(entry) {
  console.log(`[ai] ${JSON.stringify(entry)}`);
}

/** One request to one model. Returns { data, usage, ms, model }; throws AiError. */
async function attempt(name, { system, parts, schema, feature, timeoutMs }) {
  const level = thinking();
  const started = Date.now();
  const entry = { feature, model: name, thinking: level };
  const done = (outcome, extra = {}) => log({ ...entry, ms: Date.now() - started, outcome, ...extra });

  let response;
  try {
    response = await fetchFn(`${ENDPOINT}/${encodeURIComponent(name)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey() },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseJsonSchema: schema,
          ...(level === 'default' ? {} : { thinkingConfig: { thinkingLevel: level } })
        }
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    done(timedOut ? 'timeout' : 'network');
    throw new AiError(timedOut ? 'timeout' : 'network',
      timedOut ? `${name} gave no answer within ${timeoutMs} ms` : `${name} unreachable`);
  }

  let body = null;
  try { body = await response.json(); } catch { /* reported below */ }

  if (!response.ok) {
    const reason = { 429: 'quota', 503: 'overloaded' }[response.status] || 'http';
    // Google's own message (never contains the key, which goes in a header).
    const detail = String(body?.error?.message || '').slice(0, 300);
    done(reason, { status: response.status });
    throw new AiError(reason, `${name} ${response.status}: ${detail}`, response.status);
  }

  const usage = {
    inputTokens: body?.usageMetadata?.promptTokenCount ?? null,
    outputTokens: body?.usageMetadata?.candidatesTokenCount ?? null,
    thinkingTokens: body?.usageMetadata?.thoughtsTokenCount ?? null
  };
  const text = (body?.candidates?.[0]?.content?.parts || [])
    .map((p) => (typeof p.text === 'string' && !p.thought ? p.text : ''))
    .join('');
  if (!text) {
    done('blocked', { finish: body?.candidates?.[0]?.finishReason || body?.promptFeedback?.blockReason || null });
    throw new AiError('blocked', `${name} gave no answer`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    done('bad_json', usage);
    throw new AiError('bad_json', `${name} answer was not JSON`);
  }
  const ms = Date.now() - started;
  done('ok', usage);
  return { data, usage, ms, model: name };
}

/**
 * Asks for JSON matching [schema]: the main model, then (when it is busy,
 * slow or out of reach) the fallback model, once.
 *
 * [system]: the instructions. [parts]: the content, Gemini "parts"
 * ({ text } or { inlineData: { mimeType, data } }). [feature]: a short name
 * for the log line. [fallback]: false to try only the main model (the eval
 * measures one model at a time).
 *
 * Returns { data, usage, ms, model, fellBack }. Throws the last AiError.
 */
async function generateJson({ system, parts, schema, feature = 'ai', timeoutMs = timeout(), fallback = true }) {
  if (!isEnabled()) throw new AiError('disabled', 'GEMINI_API_KEY is not set');
  const first = model();
  const second = fallback ? fallbackModel() : null;
  const request = { system, parts, schema, feature, timeoutMs };
  try {
    return { ...(await attempt(first, request)), fellBack: false };
  } catch (error) {
    if (!second || second === first || !(error instanceof AiError) || !error.worthAnotherModel) throw error;
    return { ...(await attempt(second, request)), fellBack: true };
  }
}

module.exports = {
  isEnabled,
  generateJson,
  AiError,
  DEFAULT_MODEL,
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_THINKING
};
