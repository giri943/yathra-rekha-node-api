// Downloading a voice note from Telegram: the size limits, and that no error
// ever carries the bot token (it is part of the download URL). fetch is
// replaced; no network.

const test = require('node:test');
const assert = require('node:assert/strict');

const TOKEN = '123456789:AAsecret-token_value';
process.env.TELEGRAM_BOT_TOKEN = TOKEN;
process.env.TELEGRAM_BOT_USERNAME = 'yathrarekha_test_bot';
const api = require('../services/telegram/api');

const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; });

/** getFile answers with [file]; the download with [download] (a function or a response). */
function telegram({ file, download }) {
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    if (url.endsWith('/getFile')) return { ok: true, status: 200, json: async () => ({ ok: true, result: file }) };
    return typeof download === 'function' ? download() : download;
  };
  return urls;
}
const bytes = (n) => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array(n).fill(7).buffer });
const noToken = async (promise) => {
  const error = await promise.then(() => null, (e) => e);
  assert.ok(error, 'should fail');
  assert.ok(!String(error.message).includes(TOKEN), `token leaked: ${error.message}`);
  assert.ok(!String(error.message).includes('secret'), `token leaked: ${error.message}`);
  return error;
};

test('downloadFile: the file, from the path getFile gives', async () => {
  const urls = telegram({ file: { file_path: 'voice/file_7.oga', file_size: 300 }, download: bytes(300) });
  const buffer = await api.downloadFile('abc');
  assert.equal(buffer.length, 300);
  assert.equal(urls[1], `https://api.telegram.org/file/bot${TOKEN}/voice/file_7.oga`);
});

test('downloadFile: too large is refused before downloading, or after if unannounced', async () => {
  let urls = telegram({ file: { file_path: 'voice/a.oga', file_size: 5000 }, download: bytes(5000) });
  await noToken(api.downloadFile('abc', { maxBytes: 1000 }));
  assert.equal(urls.length, 1, 'not downloaded');

  urls = telegram({ file: { file_path: 'voice/a.oga' }, download: bytes(5000) });
  await noToken(api.downloadFile('abc', { maxBytes: 1000 }));
});

test('downloadFile: failures never quote the token', async () => {
  telegram({ file: { file_path: 'voice/a.oga' }, download: { ok: false, status: 404 } });
  const notFound = await noToken(api.downloadFile('abc'));
  assert.equal(notFound.status, 404);

  telegram({
    file: { file_path: 'voice/a.oga' },
    download: () => { throw new TypeError(`fetch failed for https://api.telegram.org/file/bot${TOKEN}/voice/a.oga`); }
  });
  await noToken(api.downloadFile('abc'));

  telegram({ file: {}, download: bytes(1) });
  await noToken(api.downloadFile('abc'));
});
