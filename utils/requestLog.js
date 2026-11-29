// One log line per request, in the style of Strapi's logs:
//
//   [2026-11-29 19:03:45.871] http: POST /api/trips 201 (212 ms)
//
// The time is Kerala's (Render logs run in UTC). Only the path is written:
// the query string is dropped because it can carry secrets (the cron key in
// /api/telegram/run?key=...) and personal search text. No bodies, headers or
// user details are logged.
//
// Server errors (5xx) go to stderr, which Render shows in red. Those and slow
// requests get a ⚠ so they stand out.

const KERALA_OFFSET_MS = 330 * 60000; // UTC+05:30
const SLOW_MS = 3000;

/** "2026-11-29 19:03:45.871", Kerala time, whatever the server's zone. */
function keralaTimestamp(at = Date.now()) {
  return new Date(at + KERALA_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 23);
}

/** The path alone: no query string, no fragment. */
function pathOnly(url = '') {
  return String(url).split(/[?#]/)[0] || '/';
}

/**
 * The log line for a finished request. status is null when the client went
 * away before an answer was sent.
 */
function formatLine({ at, method, url, status, ms }) {
  const statusText = status == null ? 'aborted' : String(status);
  const duration = `${Math.round(ms)} ms`;
  const warn = status == null || status >= 500 || ms >= SLOW_MS ? ' ⚠' : '';
  return `[${keralaTimestamp(at)}] http: ${method} ${pathOnly(url)} ${statusText} (${duration})${warn}`;
}

/** Express middleware. `log` is swappable for tests. */
function requestLog({ log = console.log, error = console.error } = {}) {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    const url = req.originalUrl || req.url;
    let done = false;

    const write = (finished) => {
      if (done) return;
      done = true;
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const status = finished ? res.statusCode : null;
      const line = formatLine({ at: Date.now(), method: req.method, url, status, ms });
      (status != null && status >= 500 ? error : log)(line);
    };

    res.on('finish', () => write(true));
    res.on('close', () => write(res.writableFinished));
    next();
  };
}

module.exports = { requestLog, formatLine, keralaTimestamp, pathOnly };
