// Sending and editing messages, shared by the bot (bot.js) and the chat
// entry of trips and expenses (entry.js). Never throws: one bad chat must
// not stop the rest.

const api = require('./api');
const TelegramLink = require('../../models/TelegramLink');

/**
 * Sends to one chat. A chat that blocked the bot or was deleted is unlinked,
 * so it stops being tried and disappears from the app's list.
 */
async function safeSend(chatId, text, extra) {
  try {
    return await api.sendMessage(chatId, text, extra);
  } catch (error) {
    if (error instanceof api.TelegramError && error.chatGone) {
      await TelegramLink.deleteOne({ chatId });
      console.warn(`Telegram chat ${chatId} is gone; unlinked`);
    } else {
      console.error('Telegram send failed:', error.message);
    }
    return null;
  }
}

/** Sends to every chat; returns the copies that arrived. */
async function sendToChats(chats, text, extra) {
  const sent = [];
  for (const chat of chats) {
    const message = await safeSend(chat.chatId, text, extra);
    if (message) sent.push({ chatId: chat.chatId, messageId: message.message_id });
  }
  return sent;
}

/** Edits a message; without reply_markup in [extra] its buttons go. */
async function safeEdit(chatId, messageId, text, extra) {
  try {
    await api.editMessageText(chatId, messageId, text, extra);
  } catch (error) {
    if (!(error instanceof api.TelegramError && error.notModified)) {
      console.error('Telegram edit failed:', error.message);
    }
  }
}

/** Swaps a message's buttons, keeping its text. */
async function safeEditMarkup(chatId, messageId, replyMarkup) {
  try {
    await api.editMessageReplyMarkup(chatId, messageId, replyMarkup);
  } catch (error) {
    if (!(error instanceof api.TelegramError && error.notModified)) {
      console.error('Telegram button edit failed:', error.message);
    }
  }
}

/**
 * Deletes messages, a hundred at a time, except [keep]. For tidying an
 * entry's steps away: a failure only leaves them in the chat.
 */
async function safeDelete(chatId, messageIds, { keep = [] } = {}) {
  const kept = new Set(keep.filter(Boolean));
  const ids = [...new Set((messageIds || []).filter((id) => Number.isInteger(id) && !kept.has(id)))];
  for (let i = 0; i < ids.length; i += 100) {
    try {
      await api.deleteMessages(chatId, ids.slice(i, i + 100));
    } catch (error) {
      console.error('Telegram delete failed:', error.message);
    }
  }
}

module.exports = { safeSend, sendToChats, safeEdit, safeEditMarkup, safeDelete };
