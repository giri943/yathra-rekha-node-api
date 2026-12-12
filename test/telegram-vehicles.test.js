// Vehicles in Telegram, end to end against a real MongoDB with a fake
// Telegram: each vehicle's month, and "hi" starting over.
//
// Runs only when TEST_MONGODB_URI is set; uses its own database (the name
// plus "-vbot"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-vbot$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_BOT_USERNAME = 'yathrarekha_test_bot';

const api = require('../services/telegram/api');
const { checkTelegramHtml } = require('./telegramHtml');

const htmlErrors = [];
const checkHtml = (text) => {
  try { checkTelegramHtml(text); } catch (error) { htmlErrors.push(error.message); }
};
const bot = require('../services/telegram/bot');
const Trip = require('../models/Trip');
const Expense = require('../models/Expense');
const Vehicle = require('../models/Vehicle');
const User = require('../models/User');
const TelegramLink = require('../models/TelegramLink');
const { startOfBusinessToday } = require('../utils/clock');

let outbox = [];
let nextMessageId = 1;
const screen = new Map();

api.sendMessage = async (chatId, text, extra = {}) => {
  checkHtml(text);
  const message = { kind: 'send', chatId, text, extra, message_id: nextMessageId++ };
  outbox.push(message);
  screen.set(message.message_id, { chatId, text, markup: extra.reply_markup || null });
  return message;
};
api.editMessageText = async (chatId, messageId, text, extra = {}) => {
  checkHtml(text);
  outbox.push({ kind: 'edit', chatId, messageId, text, extra });
  screen.set(messageId, { chatId, text, markup: extra.reply_markup || null });
};
api.answerCallbackQuery = async (id, text) => {
  outbox.push({ kind: 'answer', id, text });
};
api.sendDocument = async (chatId, buffer, filename, caption) => {
  outbox.push({ kind: 'document', chatId, filename, caption });
};

const OWNER = 111;

const say = (text, extra) => bot.handleUpdate({
  message: { chat: { id: OWNER, type: 'private' }, from: { first_name: 'Owner' }, text }
}, extra);

const pressData = (messageId, data) => bot.handleUpdate({
  callback_query: {
    id: `q${Math.random()}`, data, from: { first_name: 'Owner' },
    message: { chat: { id: OWNER }, message_id: messageId }
  }
});

function findButton(label) {
  const ids = [...screen.keys()].sort((a, b) => b - a);
  for (const id of ids) {
    for (const row of screen.get(id).markup?.inline_keyboard || []) {
      for (const b of row) if (b.text.includes(label)) return { messageId: id, button: b };
    }
  }
  throw new Error(`No button "${label}" on screen`);
}

async function tap(label) {
  const { messageId, button } = findButton(label);
  await pressData(messageId, button.callback_data);
  return messageId;
}

const sent = (kind = 'send') => outbox.filter((m) => m.kind === kind);
const lastSent = () => sent().at(-1);
const lastAnswer = () => sent('answer').at(-1)?.text;
const shownText = (messageId) => screen.get(messageId)?.text;

test('Telegram: vehicles', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const user = await User.create({ name: 'Owner', email: 'vbot@example.com', phone: '9999999990', password: 'secret1' });
  const userId = String(user._id);
  const docs = {
    insuranceExpiry: new Date(2027, 5, 1), taxDate: new Date(2027, 5, 1),
    testDate: new Date(2027, 5, 1), pollutionDate: new Date(2027, 5, 1),
    model: 'Etios', manufacturer: 'Toyota', classificationId: new mongoose.Types.ObjectId(), userId
  };
  const taxi = await Vehicle.create({ vehicleNumber: 'KL-07-AB-1234', ...docs });
  const jeep = await Vehicle.create({ vehicleNumber: 'KL-07-CD-5678', ...docs });
  const today = startOfBusinessToday();
  const trip = (vehicle, day, extra) => ({
    tripType: 'savari', vehicleId: vehicle._id, clientName: 'Client', driverName: 'Girish',
    driverSalary: 500, tripRate: 5000, ownerTakeHome: 4500, tripDate: day, userId, ...extra
  });
  await Trip.create([
    trip(taxi, today, { startKm: 21000, endKm: 21500, distance: 500 }),
    trip(taxi, today, { startKm: 21600, endKm: 21800, distance: 200 })
  ]);
  await Expense.create({ category: 'fuel', amount: 4200, quantity: 42, vehicleId: taxi._id, expenseDate: today, userId });
  await TelegramLink.create({ userId, chatId: OWNER, name: 'Owner' });

  t.after(() => assert.deepEqual(htmlErrors, [], 'every message is valid Telegram HTML'));

  await t.test('the menu has 🚙 വാഹനങ്ങൾ: every vehicle\'s month, best first', async () => {
    outbox = [];
    await say('hi');
    const menu = sent()[1].extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(menu.includes('m:vehicles'));

    outbox = [];
    await tap('🚙 വാഹനങ്ങൾ');
    const text = lastSent().text;
    assert.match(text, /^🚙 <b>വാഹനങ്ങൾ · /);
    assert.ok(text.indexOf('KL-07-AB-1234') < text.indexOf('KL-07-CD-5678'), 'the earner first');
    assert.match(text, /<b>KL-07-AB-1234<\/b> · 👍 ലാഭം ₹4,800\n2 ട്രിപ്പ് · ⛽ കി\.മീ-ക്ക് ₹5\.3/);
    // The total first; a vehicle that neither ran nor cost anything: one line.
    assert.match(text, /^🚙 <b>വാഹനങ്ങൾ · .*<\/b>\n\n👍 <b>ലാഭം ₹4,800<\/b> <i>\(ആകെ\)<\/i>\n/);
    assert.match(text, /💤 ഓടിയില്ല: KL-07-CD-5678/);
    assert.doesNotMatch(text, /ലാഭം ₹0/, 'no row of zeros');
  });

  await t.test('one vehicle: money in, each cost, profit, fuel', async () => {
    outbox = [];
    const card = await tap('🚙 KL-07-AB-1234');
    const text = shownText(card);
    assert.match(text, /💵 <b>വരവ്<\/b> · ₹10,000/);
    assert.match(text, /🧑‍✈️ ഡ്രൈവർ ശമ്പളം: ₹1,000\n⛽ ഇന്ധനം: ₹4,200/);
    assert.match(text, /👍 <b>ലാഭം ₹4,800<\/b>/);
    assert.match(text, /📏 800 കി\.മീ ഓടി\n⛽ കി\.മീ-ക്ക് <b>₹5\.3<\/b> · ലിറ്ററിന് 19 കി\.മീ/);
    assert.doesNotMatch(text, /സർവീസ്/);
  });

  await t.test('"hi" mid-entry starts over, with the menu', async () => {
    await say('➕ ചെലവ്');
    assert.ok((await TelegramLink.findOne({ chatId: OWNER }).lean()).flow);
    outbox = [];
    await say('Hello');
    assert.equal(sent().length, 2);
    assert.equal((await TelegramLink.findOne({ chatId: OWNER }).lean()).flow, null);
  });

  await t.test('last month: still lists every vehicle', async () => {
    outbox = [];
    await tap('🚙 വാഹനങ്ങൾ');
    await tap('◀️');
    const text = sent('edit').at(-1).text;
    assert.match(text, /KL-07-AB-1234/);
    assert.match(text, /KL-07-CD-5678/);
  });
});
