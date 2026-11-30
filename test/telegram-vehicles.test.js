// Vehicles in Telegram, end to end against a real MongoDB with a fake
// Telegram: each vehicle's month, recording a service, the service
// reminder, the Sunday summary, and "hi" starting over.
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
const TelegramSettings = require('../models/TelegramSettings');
const VehicleService = require('../models/VehicleService');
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

test('Telegram: vehicles, service and the week', { skip }, async (t) => {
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
    assert.match(text, /💰 ആകെ: /);
  });

  await t.test('one vehicle: money in, each cost, profit, fuel, service', async () => {
    outbox = [];
    const card = await tap('🚙 KL-07-AB-1234');
    const text = shownText(card);
    assert.match(text, /💵 <b>വരവ്<\/b> · ₹10,000/);
    assert.match(text, /🧑‍✈️ ഡ്രൈവർക്ക്: ₹1,000\n⛽ ഇന്ധനം: ₹4,200/);
    assert.match(text, /👍 <b>ലാഭം ₹4,800<\/b>/);
    assert.match(text, /📏 800 കി\.മീ ഓടി\n⛽ കി\.മീ-ക്ക് <b>₹5\.3<\/b> · ലിറ്ററിന് 19 കി\.മീ/);
    assert.match(text, /സർവീസ് വിവരം ചേർത്തിട്ടില്ല/);
  });

  await t.test('the week, on Sunday evening only, once', async () => {
    const monday = new Date(2026, 10, 16);
    await Trip.create([
      trip(jeep, new Date(2026, 10, 17), { tripType: 'contract', contractId: new mongoose.Types.ObjectId(), tripRate: 1000, driverSalary: 250, ownerTakeHome: 750 }),
      trip(jeep, new Date(2026, 10, 20), { startKm: 5000, endKm: 5100, distance: 100, tripRate: 3000, driverSalary: 750, ownerTakeHome: 2250, driverSalaryPaid: true }),
      trip(jeep, new Date(2026, 10, 10), { startKm: 4900, endKm: 4950, distance: 50, tripRate: 1500, driverSalary: 375, ownerTakeHome: 1125, driverSalaryPaid: true })
    ]);
    await Expense.create({ category: 'maintenance', amount: 800, vehicleId: jeep._id, expenseDate: new Date(2026, 10, 18), userId });

    outbox = [];
    await bot.runDueJobs({ now: new Date(2026, 10, 21, 21, 0) }); // Saturday
    assert.ok(!sent().some((m) => /ഈ ആഴ്ചയുടെ കണക്ക്/.test(m.text)), 'not on Saturday');

    outbox = [];
    await bot.runDueJobs({ now: new Date(2026, 10, 22, 21, 0) }); // Sunday
    const weekly = sent().filter((m) => /ഈ ആഴ്ചയുടെ കണക്ക്/.test(m.text));
    assert.equal(weekly.length, 1);
    const text = weekly[0].text;
    assert.match(text, /<i>16 – 22 നവംബർ<\/i>/);
    assert.match(text, /🚕 2 ട്രിപ്പ് \(കരാർ 1 · സവാരി 1\)/);
    assert.match(text, /💵 വരവ്: <b>₹4,000<\/b>/);
    assert.match(text, /🧾 മറ്റു ചെലവ്: ₹800/);
    // 4,000 − 1,000 pay − 800 = 2,200; the week before: 1,500 − 375 = 1,125.
    assert.match(text, /👍 <b>ലാഭം ₹2,200<\/b>/);
    assert.match(text, /കഴിഞ്ഞ ആഴ്ച: ₹1,125 \(▲ ₹1,075\)/);
    assert.match(text, /💰 ഡ്രൈവർമാർക്ക് കൊടുക്കാനുള്ളത്/);
    void monday;

    outbox = [];
    await bot.runDueJobs({ now: new Date(2026, 10, 22, 22, 0) });
    assert.ok(!sent().some((m) => /ഈ ആഴ്ചയുടെ കണക്ക്/.test(m.text)), 'once');

    await bot.updateSettings(userId, { weekly: false });
    assert.equal((await bot.status(userId)).settings.weekly, false);
    outbox = [];
    await bot.runDueJobs({ now: new Date(2026, 10, 29, 21, 0) });
    assert.ok(!sent().some((m) => /ഈ ആഴ്ചയുടെ കണക്ക്/.test(m.text)), 'switched off');
    await bot.updateSettings(userId, { weekly: true });
  });

  await t.test('recording a service: today, at the latest meter', async () => {
    outbox = [];
    await tap('🔧 സർവീസ് ചേർക്കുക');
    assert.match(lastSent().text, /ഇപ്പോഴത്തെ മീറ്റർ: <b>21,800<\/b> കി\.മീ/);
    await tap('✅ ഇന്ന് സർവീസ് ചെയ്തു (21,800');
    assert.equal(lastAnswer(), 'സർവീസ് ചേർത്തു 👍');
    const record = await VehicleService.findOne({ userId, vehicleId: taxi._id }).lean();
    assert.equal(record.lastKm, 21800);
    assert.equal(record.everyKm, 10000);
    assert.equal(record.lastDate.getTime(), today.getTime());
    assert.ok(findButton('✓ 10,000'));
  });

  await t.test('how often: a tap', async () => {
    await tap('5,000');
    assert.equal((await VehicleService.findOne({ userId }).lean()).everyKm, 5000);
    assert.ok(findButton('✓ 5,000'));
  });

  await t.test('an earlier service, typed; checked against the meter', async () => {
    outbox = [];
    await tap('✍️ വേറെ മീറ്റർ റീഡിംഗ്');
    assert.match(lastSent().text, /സർവീസ് ചെയ്തപ്പോൾ മീറ്റർ എത്രയായിരുന്നു/);
    await say('abc');
    assert.match(lastSent().text, /സംഖ്യ ആയി മനസ്സിലായില്ല/);
    await say('99,999');
    assert.match(lastSent().text, /ഇപ്പോഴത്തെ മീറ്റർ 21,800 ആണ്/);
    await say('17,000 km');
    const record = await VehicleService.findOne({ userId }).lean();
    assert.equal(record.lastKm, 17000);
    assert.equal(record.lastDate, null, 'the day of an earlier service is not known');
    assert.equal((await TelegramLink.findOne({ chatId: OWNER }).lean()).flow, null);
    // 17,000 + 5,000 = 22,000; the meter is at 21,800.
    assert.match(lastSent().text, /അടുത്തത്: 22,000 കി\.മീ-ൽ\n⚠️ ഇനി <b>200 കി\.മീ<\/b>/);
  });

  await t.test('typing a reading can be cancelled', async () => {
    await tap('✍️ വേറെ മീറ്റർ റീഡിംഗ്');
    await tap('റദ്ദാക്കുക');
    assert.equal((await TelegramLink.findOne({ chatId: OWNER }).lean()).flow, null);
    assert.equal((await VehicleService.findOne({ userId }).lean()).lastKm, 17000);
  });

  await t.test('the reminder: once when near, once when past, not every day', async () => {
    const reminders = () => sent().filter((m) => /സർവീസ് സമയമായി/.test(m.text));
    outbox = [];
    await bot.runDueJobs({ now: new Date(2030, 0, 10, 9, 30) });
    assert.equal(reminders().length, 1);
    assert.match(reminders()[0].text, /<b>KL-07-AB-1234<\/b>\nഇനി 200 കി\.മീ കൂടി \(22,000-ൽ\)/);
    assert.equal(reminders()[0].extra.reply_markup.inline_keyboard[0][0].callback_data, `sv:${taxi._id}`);

    outbox = [];
    await bot.runDueJobs({ now: new Date(2030, 0, 11, 9, 30) });
    assert.equal(reminders().length, 0, 'said already');

    await Trip.create(trip(taxi, today, { startKm: 21800, endKm: 22100, distance: 300 }));
    outbox = [];
    await bot.runDueJobs({ now: new Date(2030, 0, 12, 9, 30) });
    assert.equal(reminders().length, 1);
    assert.match(reminders()[0].text, /100 കി\.മീ കഴിഞ്ഞു/);

    outbox = [];
    await bot.runDueJobs({ now: new Date(2030, 0, 13, 9, 30) });
    assert.equal(reminders().length, 0);

    // Serviced: the next one starts from there.
    await tap('🔧 KL-07-AB-1234');
    await tap('✅ ഇന്ന് സർവീസ് ചെയ്തു (22,100');
    const record = await VehicleService.findOne({ userId }).lean();
    assert.equal(record.lastKm, 22100);
    assert.deepEqual(record.alerted, { forKm: null, stage: null });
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

  await t.test('deleting the account removes service records', async () => {
    await bot.deleteAccountData(userId);
    assert.equal(await VehicleService.countDocuments({ userId }), 0);
    assert.equal(await TelegramSettings.countDocuments({ userId }), 0);
  });
});
