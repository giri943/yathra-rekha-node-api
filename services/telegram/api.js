// A thin client for the Telegram Bot API.
//
// The token (TELEGRAM_BOT_TOKEN) is part of every request URL, so errors are
// rebuilt from Telegram's own description and never carry the URL: a logged
// network error must not leak the token.

const API = 'https://api.telegram.org';
const fetchFn = globalThis.fetch || require('node-fetch');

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
  const detail = String(cause.message || error.message || '')
    .split(token()).join('<token>')
    .replace(/https?:\/\/\S+/g, '<url>')
    .slice(0, 160);
  return detail && detail !== code ? `${code}: ${detail}` : code;
}

async function request(method, init) {
  if (!token()) throw new TelegramError(method, 0, 'TELEGRAM_BOT_TOKEN is not set');
  if (!TOKEN_SHAPE.test(token())) {
    throw new TelegramError(method, 0,
      'TELEGRAM_BOT_TOKEN is malformed (check for quotes, spaces or a missing part)');
  }
  let response;
  try {
    response = await fetchFn(`${API}/bot${token()}/${method}`, init);
  } catch (error) {
    throw new TelegramError(method, 0, `network error (${networkReason(error)})`);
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
  TelegramError,
  networkReason
};
