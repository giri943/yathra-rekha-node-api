// API Sathi (apisathi.in): paid lookups, called only from this server. The
// key (API_SATHI_KEY) never leaves it and is never logged.
//
// Their rules, followed here:
//  • POST https://apisathi.in/gw/v1/<product>/ — the trailing slash matters.
//  • One auth header, X-API-Key.
//  • An Idempotency-Key per logical request, the same on its retries, so a
//    retry is never charged twice.
//  • At least 20 s to answer.
//  • Retry only what they say is safe and not charged: 5xx (at most twice,
//    after 2 s then 6 s) and 429 (after Retry-After). Never 4xx: the same
//    input fails again, and some of those are charged.
//  • Every answer carries a call id (the X-Call-Id header, or error.call_id);
//    it is kept with each lookup, for their support.
//
// A test_ key reaches their sandbox, which answers every number with the
// same fake record: `sandbox` says so, and nothing from it is real.

const crypto = require('crypto');

const BASE_URL = 'https://apisathi.in/gw/v1';
const TIMEOUT_MS = 20000;
const RETRY_DELAYS_MS = [2000, 6000];
/** The longest Retry-After honoured; past this, give up and say "later". */
const MAX_RETRY_AFTER_MS = 10000;

class ApiSathiError extends Error {
  constructor({ code, message, httpStatus, callId = null, reason = null }) {
    super(message || code);
    this.name = 'ApiSathiError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.callId = callId;
    this.reason = reason;
  }

  /** Not charged and worth trying again later. */
  get transient() {
    return this.httpStatus === 429 || this.httpStatus >= 500;
  }
}

const isConfigured = () => Boolean(process.env.API_SATHI_KEY);
const isSandbox = () => String(process.env.API_SATHI_KEY || '').startsWith('test_');

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryAfterMs(response) {
  const value = response.headers.get('retry-after');
  if (!value) return RETRY_DELAYS_MS[0];
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : RETRY_DELAYS_MS[0];
}

/**
 * Calls [product] with [body]. Returns { data, callId, sandbox }; throws
 * ApiSathiError. [fetchImpl] and [sleep] are for tests.
 */
async function call(product, body, { fetchImpl = globalThis.fetch, sleep = realSleep } = {}) {
  const key = process.env.API_SATHI_KEY;
  if (!key) {
    throw new ApiSathiError({ code: 'NOT_CONFIGURED', message: 'API_SATHI_KEY is not set', httpStatus: 503 });
  }
  const idempotencyKey = crypto.randomUUID();
  const url = `${BASE_URL}/${product}/`;

  let attempt = 0;
  for (;;) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': key,
          'Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (error) {
      // No answer at all (timeout, network): like a 504, safe to retry.
      response = null;
      if (attempt >= RETRY_DELAYS_MS.length) {
        throw new ApiSathiError({
          code: error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK',
          message: 'API Sathi did not answer',
          httpStatus: 504
        });
      }
    }

    if (response) {
      const callId = response.headers.get('x-call-id');
      const text = await response.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_) { /* not JSON */ }

      if (response.ok) return { data: json || {}, callId, sandbox: isSandbox() };

      const failure = json?.error || {};
      const error = new ApiSathiError({
        code: failure.code || `HTTP_${response.status}`,
        message: failure.message || `API Sathi answered ${response.status}`,
        reason: failure.reason || null,
        httpStatus: response.status,
        callId: failure.call_id || callId
      });
      const canRetry = attempt < RETRY_DELAYS_MS.length &&
        (response.status >= 500 || response.status === 429);
      if (!canRetry) throw error;
      const wait = response.status === 429 ? retryAfterMs(response) : RETRY_DELAYS_MS[attempt];
      if (wait > MAX_RETRY_AFTER_MS) throw error;
      attempt += 1;
      await sleep(wait);
      continue;
    }

    await sleep(RETRY_DELAYS_MS[attempt]);
    attempt += 1;
  }
}

module.exports = { call, isConfigured, isSandbox, ApiSathiError, RETRY_DELAYS_MS };
