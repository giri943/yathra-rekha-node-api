// Builds too old for the server are turned away in words (426), but only
// once MIN_APP_LEVEL is set; Telegram's server calls are never touched.
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-security-tests-only';

test('app level check', async (t) => {
  const { createApp } = require('../app');
  const { UPDATE_MESSAGE } = require('../middleware/appLevel');
  const server = createApp({ log: false }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const before = process.env.MIN_APP_LEVEL;
  t.after(() => {
    server.close();
    if (before === undefined) delete process.env.MIN_APP_LEVEL;
    else process.env.MIN_APP_LEVEL = before;
  });

  // No token: a route that would answer 401 shows whether the check let the
  // request through (401) or stopped it first (426), without a database.
  const call = (path, level, method = 'GET') => fetch(base + path, {
    method,
    headers: level === undefined ? {} : { 'X-App-Level': String(level) },
  });

  await t.test('not set: every build is let through, old ones too', async () => {
    delete process.env.MIN_APP_LEVEL;
    assert.equal((await call('/api/trips')).status, 401);
    assert.equal((await call('/api/trips', 1)).status, 401);
    process.env.MIN_APP_LEVEL = '0';
    assert.equal((await call('/api/trips')).status, 401);
    process.env.MIN_APP_LEVEL = 'junk';
    assert.equal((await call('/api/trips')).status, 401);
  });

  await t.test('set: older builds are told to update, in words', async () => {
    process.env.MIN_APP_LEVEL = '2';
    for (const level of [undefined, 0, 1, 'x']) {
      const response = await call('/api/trips', level);
      assert.equal(response.status, 426, `level ${level}`);
      const body = await response.json();
      assert.equal(body.code, 'APP_UPDATE_REQUIRED');
      assert.equal(body.message, UPDATE_MESSAGE);
      assert.equal(body.minLevel, 2);
    }
    // Signing in, too: an old build can't get past the first screen.
    assert.equal((await call('/api/auth/login', undefined, 'POST')).status, 426);
    assert.equal((await call('/api/expenses/x', 1, 'DELETE')).status, 426);
  });

  await t.test('set: the same level or newer goes on as before', async () => {
    process.env.MIN_APP_LEVEL = '2';
    assert.equal((await call('/api/trips', 2)).status, 401);
    assert.equal((await call('/api/vehicles', 3)).status, 401);
  });

  await t.test("Telegram's server calls and the root are never checked", async () => {
    process.env.MIN_APP_LEVEL = '2';
    assert.notEqual((await call('/api/telegram/webhook', undefined, 'POST')).status, 426);
    assert.notEqual((await call('/api/telegram/run', undefined, 'POST')).status, 426);
    assert.equal((await call('/')).status, 200);
  });
});
