// Sending to Telegram when the connection fails: one retry when nothing was
// sent, none when something may have been, and a log line that names the
// addresses tried without ever showing the token. Also the outbound network
// settings (IPv4 first, 3 s per connection attempt).

const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('dns');
const net = require('net');

process.env.TELEGRAM_BOT_TOKEN = '123456:SECRET_token-value';
const api = require('../services/telegram/api');
const { configureOutboundNetwork, ATTEMPT_TIMEOUT_MS } = require('../utils/network');

/** What Node's fetch throws when every address of the host timed out. */
function allAddressesTimedOut() {
  const inner = [
    Object.assign(new Error('connect ETIMEDOUT 149.154.167.220:443'), { code: 'ETIMEDOUT', syscall: 'connect' }),
    Object.assign(new Error('connect ENETUNREACH 2001:67c:4e8:f004::9:443'), { code: 'ENETUNREACH', syscall: 'connect' })
  ];
  const cause = Object.assign(new AggregateError(inner, ''), { code: 'ETIMEDOUT' });
  return new TypeError('fetch failed', { cause });
}

const ok = () => new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
  headers: { 'content-type': 'application/json' }
});

test('Telegram client: connection failures', async (t) => {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  t.after(() => {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  });

  await t.test('could not connect, then could: sent, once', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) throw allAddressesTimedOut();
      return ok();
    };
    const message = await api.sendMessage(111, 'hello');
    assert.equal(message.message_id, 7);
    assert.equal(calls, 2);
    assert.match(warnings.at(-1), /could not connect .*149\.154\.167\.220:443.*trying once more/);
  });

  await t.test('could not connect twice: the error names each address, never the token', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw allAddressesTimedOut();
    };
    await assert.rejects(api.sendMessage(111, 'hello'), (error) => {
      assert.match(error.message, /network error \(ETIMEDOUT: connect ETIMEDOUT 149\.154\.167\.220:443; connect ENETUNREACH/);
      assert.ok(!error.message.includes('SECRET'), 'no token');
      return true;
    });
    assert.equal(calls, 2);
  });

  await t.test('dropped after connecting: not retried (it may have been sent)', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    };
    await assert.rejects(api.sendMessage(111, 'hello'), /ECONNRESET/);
    assert.equal(calls, 1);
  });

  await t.test('a refusal from Telegram itself is not a network error: not retried', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot was blocked by the user' }), { status: 403 });
    };
    await assert.rejects(api.sendMessage(111, 'hello'), (error) => error.chatGone);
    assert.equal(calls, 1);
  });
});

test('outbound network: IPv4 first, a realistic wait per connection attempt', () => {
  configureOutboundNetwork();
  assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), ATTEMPT_TIMEOUT_MS);
  assert.ok(ATTEMPT_TIMEOUT_MS >= 1000);
});
