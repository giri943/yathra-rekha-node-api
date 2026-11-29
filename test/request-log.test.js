const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { requestLog, formatLine, keralaTimestamp, pathOnly } = require('../utils/requestLog');
const { networkReason } = require('../services/telegram/api');

// 2026-11-29 13:30:02.114 UTC = 19:00:02.114 in Kerala.
const AT = Date.UTC(2026, 10, 29, 13, 30, 2, 114);

test('timestamp is Kerala time with milliseconds', () => {
  assert.equal(keralaTimestamp(AT), '2026-11-29 19:00:02.114');
  // Crossing midnight: 20:00 UTC is 01:30 next day in Kerala.
  assert.equal(keralaTimestamp(Date.UTC(2026, 10, 29, 20, 0, 0, 5)), '2026-11-30 01:30:00.005');
});

test('query strings and fragments never reach the log', () => {
  assert.equal(pathOnly('/api/telegram/run?key=secret'), '/api/telegram/run');
  assert.equal(pathOnly('/api/vehicles?search=KL07#x'), '/api/vehicles');
  assert.equal(pathOnly(''), '/');
});

test('line format, like Strapi', () => {
  assert.equal(
    formatLine({ at: AT, method: 'GET', url: '/api/telegram/run?key=abc', status: 202, ms: 37.6 }),
    '[2026-11-29 19:00:02.114] http: GET /api/telegram/run 202 (38 ms)'
  );
});

test('server errors, slow and aborted requests are flagged', () => {
  const line = (status, ms) => formatLine({ at: AT, method: 'POST', url: '/api/trips', status, ms });
  assert.ok(line(500, 10).endsWith(' ⚠'));
  assert.ok(line(200, 3200).endsWith(' ⚠'));
  assert.ok(line(null, 10).includes(' aborted '));
  assert.ok(!line(404, 10).endsWith(' ⚠'));
});

function fakeExchange(url) {
  const req = { method: 'GET', originalUrl: url };
  const res = new EventEmitter();
  res.statusCode = 200;
  res.writableFinished = false;
  return { req, res };
}

test('middleware logs once per request; 5xx goes to the error stream', () => {
  const out = [];
  const err = [];
  const mw = requestLog({ log: (l) => out.push(l), error: (l) => err.push(l) });

  const ok = fakeExchange('/api/vehicles?x=1');
  let nextCalled = false;
  mw(ok.req, ok.res, () => { nextCalled = true; });
  assert.ok(nextCalled);
  ok.res.writableFinished = true;
  ok.res.emit('finish');
  ok.res.emit('close'); // both fire for a normal request: still one line
  assert.equal(out.length, 1);
  assert.match(out[0], /http: GET \/api\/vehicles 200 \(\d+ ms\)$/);

  const bad = fakeExchange('/api/reports/dashboard');
  mw(bad.req, bad.res, () => {});
  bad.res.statusCode = 500;
  bad.res.writableFinished = true;
  bad.res.emit('finish');
  assert.equal(err.length, 1);
  assert.match(err[0], /GET \/api\/reports\/dashboard 500 .* ⚠$/);

  const gone = fakeExchange('/api/trips');
  mw(gone.req, gone.res, () => {});
  gone.res.emit('close'); // client left before an answer
  assert.match(out[1], /GET \/api\/trips aborted/);
});

test('Telegram network errors name the cause but never the token or URL', () => {
  process.env.TELEGRAM_BOT_TOKEN = '123456:SECRET-token_value';
  const undiciStyle = new TypeError('fetch failed');
  undiciStyle.cause = Object.assign(new Error('connect ETIMEDOUT 149.154.167.220:443'), { code: 'ETIMEDOUT' });
  assert.equal(networkReason(undiciStyle), 'ETIMEDOUT: connect ETIMEDOUT 149.154.167.220:443');

  const leaky = new TypeError('Failed to parse URL from https://api.telegram.org/bot123456:SECRET-token_value/sendMessage');
  const reason = networkReason(leaky);
  assert.ok(!reason.includes('SECRET'), reason);
  assert.ok(reason.includes('<url>'), reason);

  delete process.env.TELEGRAM_BOT_TOKEN;
});
