// A thin client for the Telegram Bot API.
//
// The token (TELEGRAM_BOT_TOKEN) is part of every request URL, so errors are
// rebuilt from Telegram's own description and never carry the URL: a logged
// network error must not leak the token.

const API = 'https://api.telegram.org';
// Looked up per call, so a test can stand in for it.
const fetchFn = (...args) => (globalThis.fetch || require('node-fetch'))(...args);

/**
 * Failures to connect at all: nothing reached Telegram, so trying again
 * can't send a message twice. (A reset or timeout after connecting could
 * have, and is not retried.)
 */
const CONNECT_FAILURES = new Set([
  'ETIMEDOUT', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT'
]);
const RETRY_AFTER_MS = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function failedToConnect(error) {
  const cause = (error && error.cause) || error || {};
  if (CONNECT_FAILURES.has(cause.code)) {
    // A timeout once connected (a slow answer) is not a connect failure.
    return cause.code !== 'ETIMEDOUT' || cause.syscall === 'connect' || Array.isArray(cause.errors) ||
      /connect/i.test(cause.message || '') || !cause.message;
  }
  return false;
}

// Trimmed: a token pasted into a dashboard with a trailing space or newline
// would otherwise make every request URL invalid.
const token = () => (process.env.TELEGRAM_BOT_TOKEN || '').trim();

// "123456789:AA..." - digits, a colon, then letters, digits, _ and -.
const TOKEN_SHAPE = /^\d+:[A-Za-z0-9_-]+$/;
const botUsername = () => (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');

/** Whether the bot is set up on this server; the app hides Telegram if not. */
const isConfigured = () => Boolean(token() && botUsername());

class TelegramError extends Error {
  constructor(method, status, description) {
    super(`Telegram ${method} failed (${status}): ${description || 'no description'}`);
    this.method = method;
    this.status = status;
    this.description = description || '';
  }

  /** The person blocked the bot or deleted the chat: stop writing to it. */
  get chatGone() {
    return this.status === 403 ||
      /chat not found|user is deactivated|bot was blocked/i.test(this.description);
  }

  /** Editing a message to what it already says; harmless. */
  get notModified() {
    return /message is not modified/i.test(this.description);
  }
}

/**
 * Why a request never got an answer, safe to log: the error code and message
 * of the underlying failure (e.g. "ETIMEDOUT: connect ETIMEDOUT 1.2.3.4:443"),
 * with the token cut out in case the message quotes the URL.
 */
function networkReason(error) {
  const cause = (error && error.cause) || error || {};
  const code = cause.code || error.code || error.name || 'unknown';
  // Every address tried ends up in an AggregateError with no message of its
  // own: name each attempt ("connect ETIMEDOUT 149.154.167.220:443") instead
  // of the bare "fetch failed".
  const inner = Array.isArray(cause.errors) && cause.errors.length
    ? cause.errors.map((e) => e.message || e.code).join('; ')
    : '';
  const detail = String(inner || cause.message || error.message || '')
    .split(token()).join('<token>')
    .replace(/https?:\/\/\S+/g, '<url>')
    .slice(0, 200);
  return detail && detail !== code ? `${code}: ${detail}` : code;
}

async function request(method, init) {
  if (!token()) throw new TelegramError(method, 0, 'TELEGRAM_BOT_TOKEN is not set');
  if (!TOKEN_SHAPE.test(token())) {
    throw new TelegramError(method, 0,
      'TELEGRAM_BOT_TOKEN is malformed (check for quotes, spaces or a missing part)');
  }
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetchFn(`${API}/bot${token()}/${method}`, init);
      break;
    } catch (error) {
      if (attempt === 0 && failedToConnect(error)) {
        console.warn(`Telegram ${method}: could not connect (${networkReason(error)}); trying once more`);
        await sleep(RETRY_AFTER_MS);
        continue;
      }
      throw new TelegramError(method, 0, `network error (${networkReason(error)})`);
    }
  }
  const data = await response.json().catch(() => ({}));
  if (!data.ok) throw new TelegramError(method, response.status, data.description);
  return data.result;
}

const call = (method, payload) => request(method, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload)
});

const sendMessage = (chatId, text, extra = {}) => call('sendMessage', {
  chat_id: chatId,
  text,
  parse_mode: 'HTML',
  disable_web_page_preview: true,
  ...extra
});

const editMessageText = (chatId, messageId, text, extra = {}) => call('editMessageText', {
  chat_id: chatId,
  message_id: messageId,
  text,
  parse_mode: 'HTML',
  disable_web_page_preview: true,
  ...extra
});

/** Replaces only a message's buttons; its text stays as it is. */
const editMessageReplyMarkup = (chatId, messageId, replyMarkup) => call('editMessageReplyMarkup', {
  chat_id: chatId,
  message_id: messageId,
  reply_markup: replyMarkup
});

/**
 * Deletes up to 100 messages of one chat. Telegram lets a bot delete its own
 * messages and, in a private chat, the person's; only those under 48 hours
 * old. Ones it can't delete are skipped without an error.
 */
const deleteMessages = (chatId, messageIds) => call('deleteMessages', {
  chat_id: chatId,
  message_ids: messageIds
});

const answerCallbackQuery = (id, text) => call('answerCallbackQuery', {
  callback_query_id: id,
  ...(text ? { text } : {})
});

/**
 * A file someone sent (a voice note) as a Buffer. [fileId]: from the message.
 * A file over [maxBytes] is refused before it is downloaded. The download URL
 * holds the token, so no error here ever quotes it.
 */
async function downloadFile(fileId, { maxBytes = 5 * 1024 * 1024 } = {}) {
  const file = await call('getFile', { file_id: fileId });
  if (!file || !file.file_path) throw new TelegramError('getFile', 0, 'no file path given');
  if (file.file_size > maxBytes) {
    throw new TelegramError('getFile', 0, `file too large (${file.file_size} bytes)`);
  }
  let response;
  try {
    response = await fetchFn(`${API}/file/bot${token()}/${file.file_path}`);
  } catch (error) {
    throw new TelegramError('downloadFile', 0, `network error (${networkReason(error)})`);
  }
  if (!response.ok) throw new TelegramError('downloadFile', response.status, 'download failed');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > maxBytes) {
    throw new TelegramError('downloadFile', 0, `file too large (${buffer.length} bytes)`);
  }
  return buffer;
}

/** Sends a PDF (or any file) from memory. */
function sendDocument(chatId, buffer, filename, caption) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption);
  form.append('document', new Blob([buffer], { type: 'application/pdf' }), filename);
  return request('sendDocument', { method: 'POST', body: form });
}

module.exports = {
  isConfigured,
  botUsername,
  call,
  sendMessage,
  editMessageText,
  editMessageReplyMarkup,
  deleteMessages,
  answerCallbackQuery,
  sendDocument,
  downloadFile,
  TelegramError,
  networkReason
};
