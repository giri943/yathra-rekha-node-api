// Doing the app's work from Telegram, end to end against a real MongoDB,
// with Telegram replaced by a fake that remembers every message and its
// buttons. Each test taps and types the way a person would.
//
// Runs only when TEST_MONGODB_URI is set; uses its own database (the name
// plus "-entry"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-entry$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_BOT_USERNAME = 'yathrarekha_test_bot';

const api = require('../services/telegram/api');
const { checkTelegramHtml } = require('./telegramHtml');

/** Messages Telegram would refuse; checked at the end. */
const htmlErrors = [];
const checkHtml = (text) => {
  try { checkTelegramHtml(text); } catch (error) { htmlErrors.push(error.message); }
};
const bot = require('../services/telegram/bot');
const Trip = require('../models/Trip');
const Expense = require('../models/Expense');
const Vehicle = require('../models/Vehicle');
const VehicleClassification = require('../models/VehicleClassification');
const Contract = require('../models/Contract');
const Driver = require('../models/Driver');
const User = require('../models/User');
const TelegramLink = require('../models/TelegramLink');
const SalaryNotice = require('../models/SalaryNotice');
const { startOfBusinessToday } = require('../utils/clock');

// ------------------------------------------------------------ fake Telegram

let outbox = [];
let nextMessageId = 1;
/** Every message's current text and buttons, by id, as the chat shows it. */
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
/** Messages tidied away, as [chatId, messageId]. */
let deleted = [];
api.deleteMessages = async (chatId, messageIds) => {
  for (const id of messageIds) {
    deleted.push([chatId, id]);
    screen.delete(id);
  }
  return true;
};
api.answerCallbackQuery = async (id, text) => {
  outbox.push({ kind: 'answer', id, text });
};
api.sendDocument = async (chatId, buffer, filename, caption) => {
  outbox.push({ kind: 'document', chatId, filename, caption, size: buffer.length });
};

const OWNER = 111;
const SON = 222;
const OTHER = 444; // linked to a different account

/** His message, with an id as Telegram gives one; returns the id. */
const say = async (text, chatId = OWNER) => {
  const messageId = nextMessageId++;
  await bot.handleUpdate({
    message: { chat: { id: chatId, type: 'private' }, message_id: messageId, from: { first_name: 'Owner' }, text }
  });
  return messageId;
};

const pressData = (messageId, data, chatId = OWNER) => bot.handleUpdate({
  callback_query: {
    id: `q${Math.random()}`,
    data,
    from: { first_name: 'Owner' },
    message: { chat: { id: chatId }, message_id: messageId }
  }
});

/** The newest message in [chatId] with an inline button whose text includes [label]. */
function findButton(label, chatId = OWNER) {
  const ids = [...screen.keys()].sort((a, b) => b - a);
  for (const id of ids) {
    const shown = screen.get(id);
    if (shown.chatId !== chatId) continue;
    for (const row of shown.markup?.inline_keyboard || []) {
      for (const b of row) {
        if (b.text.includes(label)) return { messageId: id, button: b };
      }
    }
  }
  throw new Error(`No button "${label}" on screen`);
}

/** Opens ☰ മെനു and taps [label] on it, as he does for anything not at the bottom. */
async function menu(label, chatId = OWNER) {
  await say('☰ മെനു', chatId);
  return tap(label, chatId);
}

async function tap(label, chatId = OWNER) {
  const { messageId, button } = findButton(label, chatId);
  assert.ok(button.callback_data, `"${label}" is a link, not a button`);
  await pressData(messageId, button.callback_data, chatId);
  return messageId;
}

const sent = (kind = 'send') => outbox.filter((m) => m.kind === kind);
const lastSent = () => sent().at(-1);
const lastAnswer = () => sent('answer').at(-1)?.text;
const shownText = (messageId) => screen.get(messageId)?.text;

// ------------------------------------------------------------------- tests

test('Telegram: entering and finding work', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const user = await User.create({ name: 'Owner', email: 'entry@example.com', phone: '9999999999', password: 'secret1' });
  const userId = String(user._id);
  const type = await VehicleClassification.create({
    category: 'Passenger Carriers',
    type: 'Taxi',
    operationalCostPerKm: 8,
    savariPricing: { fixedRateFor5Km: 300, perKmRate: 25 }
  });
  const docs = {
    insuranceExpiry: new Date(2027, 5, 1), taxDate: new Date(2027, 5, 1),
    testDate: new Date(2027, 5, 1), pollutionDate: new Date(2027, 5, 1)
  };
  const taxi = await Vehicle.create({
    vehicleNumber: 'KL-07-AB-1234', model: 'Etios', manufacturer: 'Toyota',
    classificationId: type._id, userId, ...docs
  });
  // A vehicle whose type was never set: no savari rates, so the fare is asked.
  const jeep = await Vehicle.create({
    vehicleNumber: 'KL-07-CD-5678', model: 'Jeep', manufacturer: 'Mahindra',
    classificationId: new mongoose.Types.ObjectId(), userId, ...docs
  });
  const girish = await Driver.create({ name: 'Girish', phone: '98765 43210', userId });
  const contract = await Contract.create({
    contractName: 'ABC School', rate: 1000, vehicleId: taxi._id, averageDistance: 20,
    contractEndDate: new Date(2027, 2, 31), contactPhone: '9447000000', userId
  });
  // Where the taxi's meter stood after its last trip.
  await Trip.create({
    tripType: 'savari', vehicleId: taxi._id, clientName: 'Earlier', driverId: girish._id,
    driverName: 'Girish', driverSalary: 100, tripRate: 400, ownerTakeHome: 300,
    startKm: 11900, endKm: 12000, distance: 100, tripDate: new Date(2026, 9, 1), userId
  });

  await TelegramLink.create({ userId, chatId: OWNER, name: 'Owner' });
  await TelegramLink.create({ userId, chatId: SON, name: 'Son' });
  const other = await User.create({ name: 'Other', email: 'other@example.com', phone: '8888888888', password: 'secret1' });
  await TelegramLink.create({ userId: String(other._id), chatId: OTHER, name: 'Other' });

  const flowOf = async (chatId = OWNER) => (await TelegramLink.findOne({ chatId }).lean()).flow;
  const today = startOfBusinessToday();

  await t.test('"hi" gets a greeting, the bottom buttons and the menu', async () => {
    outbox = [];
    await say('hi');
    assert.equal(sent().length, 2);
    assert.match(sent()[0].text, /നമസ്കാരം Owner/);
    assert.ok(sent()[0].extra.reply_markup.keyboard.flat().some((b) => b.text === '➕ ട്രിപ്പ്'));
    const menu = sent()[1].extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.deepEqual(menu, [
      'm:trip', 'm:expense', 'm:month', 'm:vehicles', 'm:salary', 'm:documents',
      'm:expenses', 'm:bill', 'm:driver', 'm:recent', 'm:search'
    ]);
  });

  let savedTripId;
  await t.test('a savari trip: tap, tap, type the km and name, the fare is worked out', async () => {
    outbox = [];
    await tap('ട്രിപ്പ് ചേർക്കുക');
    assert.match(lastSent().text, /ഏത് തരം ട്രിപ്പ്/);

    const typePrompt = await tap('സവാരി');
    assert.match(shownText(typePrompt), /സവാരി/);
    assert.equal(screen.get(typePrompt).markup, null, 'an answered prompt loses its buttons');

    await tap('KL-07-AB-1234');
    await tap('Girish');
    await tap('ഇന്ന്');
    assert.match(lastSent().text, /കഴിഞ്ഞ ട്രിപ്പ് തീർന്നത് <b>12,000<\/b>/);
    await tap('12,000');
    await say('12,012');
    assert.match(lastSent().text, /എവിടെ നിന്ന്/);
    assert.throws(() => findButton('കഴിഞ്ഞ തവണ'), /No button/, 'a savari trip has no route to repeat');
    await say('  Aluva ');
    assert.match(lastSent().text, /എവിടേക്ക്.*തുടങ്ങിയത് Aluva/);
    await say('നെടുമ്പാശ്ശേരി എയർപോർട്ട്');
    await say('Fathima');
    await say('98470 12345');

    const summary = lastSent().text;
    assert.match(summary, /നിരക്ക്: <b>₹475<\/b>/);
    assert.match(summary, /ആദ്യ 5 കി\.മീ ₹300 \+ 7 കി\.മീ × ₹25/);
    assert.match(summary, /ഡ്രൈവർ ശമ്പളം: <b>₹119<\/b> \(25%\)/);
    assert.match(summary, /👍 <b>ലാഭം ₹356<\/b>/);
    assert.match(summary, /\+91 98470 12345/);
    assert.match(summary, /📍 Aluva – നെടുമ്പാശ്ശേരി എയർപോർട്ട്/);

    await tap('കിഴിവ്');
    await tap('10%');
    assert.match(lastSent().text, /കിഴിവ് 10%: −₹48\n💵 വാങ്ങേണ്ടത്: <b>₹427<\/b>/);
    assert.match(lastSent().text, /ഡ്രൈവർ ശമ്പളം: <b>₹107<\/b>/);

    const summaryId = await tap('ശമ്പളം കൊടുത്തു');
    assert.match(shownText(summaryId), /✅ ഡ്രൈവർക്ക് ശമ്പളം കൊടുത്തു/, 'toggled in place');

    await tap('സേവ് ചെയ്യുക');
    assert.match(shownText(summaryId), /ട്രിപ്പ് ചേർത്തു/);
    assert.equal(await flowOf(), null);

    const trip = await Trip.findOne({ clientName: 'Fathima' }).lean();
    savedTripId = String(trip._id);
    assert.equal(trip.tripType, 'savari');
    assert.equal(String(trip.vehicleId), String(taxi._id));
    assert.equal(String(trip.driverId), String(girish._id));
    assert.equal(trip.driverName, 'Girish');
    assert.equal(trip.clientMobile, '98470 12345');
    assert.equal(trip.fromPlace, 'Aluva');
    assert.equal(trip.toPlace, 'നെടുമ്പാശ്ശേരി എയർപോർട്ട്');
    assert.equal(trip.tripRate, 427);
    assert.equal(trip.fareBeforeDiscount, 475);
    assert.equal(trip.discountPercent, 10);
    assert.equal(trip.driverSalary, 107);
    assert.equal(trip.driverSalaryPaid, true);
    assert.equal(trip.ownerTakeHome, 320);
    assert.equal(trip.distance, 12);
    assert.equal(trip.additionalKm, 7);
    assert.equal(trip.fixedRateUsed, 300);
    assert.equal(trip.perKmRateUsed, 25);
    assert.equal(trip.tripDate.getTime(), today.getTime());
    assert.equal(trip.userId, userId);
  });

  await t.test('a saved savari trip offers its bill straight away', async () => {
    const saved = findButton('പിൻവലിക്കുക');
    const bills = screen.get(saved.messageId).markup.inline_keyboard.flat().map((b) => b.text);
    assert.deepEqual(bills, ['↩️ പിൻവലിക്കുക', '📄 ബിൽ', '📄 Bill (English)']);
  });

  await t.test('pressing save twice saves once', async () => {
    const { messageId } = findButton('പിൻവലിക്കുക');
    const staleSave = outbox.find((m) => m.kind === 'send' && /ട്രിപ്പ് ഒന്ന് നോക്കൂ/.test(m.text));
    const saveData = staleSave.extra.reply_markup.inline_keyboard[0][0].callback_data;
    await pressData(messageId, saveData);
    assert.equal(await Trip.countDocuments({ clientName: 'Fathima' }), 1);
    assert.match(lastAnswer(), /പഴയതാണ്/);
  });

  await t.test('undo removes the trip just saved', async () => {
    const messageId = await tap('പിൻവലിക്കുക');
    assert.equal(await Trip.countDocuments({ _id: savedTripId }), 0);
    assert.match(shownText(messageId), /പിൻവലിച്ചു/);
  });

  await t.test('a contract trip: vehicle, fare and client come from the contract', async () => {
    outbox = [];
    await say('➕ ട്രിപ്പ്');
    await tap('കരാർ');
    await tap('ABC School');
    // The contract's vehicle first and marked; the others below it.
    const vehiclePrompt = lastSent();
    assert.match(vehiclePrompt.text, /കരാറിലെ വാഹനം/);
    const vehicleButtons = vehiclePrompt.extra.reply_markup.inline_keyboard.map((row) => row[0].text);
    assert.deepEqual(vehicleButtons.slice(0, 2),
      ['✅ KL-07-AB-1234 · Etios (കരാറിലെ വാഹനം)', 'KL-07-CD-5678 · Jeep']);
    await tap('KL-07-AB-1234');
    await tap('Girish');
    await tap('ഇന്നലെ');
    assert.throws(() => findButton('കി.മീ ഇല്ലാതെ'), /No button/, 'every trip needs its km: the bill\'s trip sheet lists them');
    await say('500');
    await say('526');
    assert.ok(!lastSent().text.includes('കഴിഞ്ഞ തവണ'), 'the first trip of a contract has no route to repeat');
    await say('ആലുവ');
    await say('ABC School');
    let summary = lastSent().text;
    assert.match(summary, /📍 ആലുവ – ABC School/);
    // Changed from the summary, then straight back to it.
    await tap('📍 സ്ഥലം');
    await say('Aluva');
    await say('ABC School, Kakkanad');
    summary = lastSent().text;
    assert.match(summary, /📍 Aluva – ABC School, Kakkanad/);
    assert.match(summary, /ABC School/);
    assert.match(summary, /അധിക 6 കി\.മീ × ₹8 = ₹48 ചെലവ്/);
    assert.match(summary, /👍 <b>ലാഭം ₹702<\/b>/);
    assert.ok(!summary.includes('കിഴിവ്'), 'no discount on a contract');
    await tap('സേവ് ചെയ്യുക');

    const trip = await Trip.findOne({ tripType: 'contract' }).lean();
    assert.equal(String(trip.contractId), String(contract._id));
    assert.equal(String(trip.vehicleId), String(taxi._id));
    assert.equal(trip.clientName, 'ABC School');
    assert.equal(trip.clientMobile, '9447000000');
    assert.equal(trip.fromPlace, 'Aluva');
    assert.equal(trip.toPlace, 'ABC School, Kakkanad');
    assert.equal(trip.tripRate, 1000);
    assert.equal(trip.driverSalary, 250);
    assert.equal(trip.averageDistanceUsed, 20);
    assert.equal(trip.operationalCostUsed, 8);
    assert.equal(trip.excessKm, 6);
    assert.equal(trip.excessCost, 48);
    assert.equal(trip.ownerTakeHome, 702);
    assert.equal(trip.driverSalaryPaid, false);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    assert.equal(trip.tripDate.getTime(), yesterday.getTime());
  });

  await t.test('an entry begun without km (before they were needed) asks for them at Save', async () => {
    await say('➕ ട്രിപ്പ്');
    await tap('കരാർ');
    await tap('ABC School');
    await tap('KL-07-AB-1234');
    await tap('Girish');
    await tap('ഇന്ന്');
    await say('600');
    await say('620');
    // The contract's last route, one tap.
    assert.match(lastSent().text, /കഴിഞ്ഞ തവണ <b>Aluva – ABC School, Kakkanad<\/b>/);
    await tap('✅ Aluva – ABC School, Kakkanad');
    assert.equal((await flowOf()).step, 'summary');
    // As an entry that skipped the km under the old rule would be.
    await TelegramLink.updateOne({ chatId: OWNER },
      { $set: { 'flow.data.startKm': null, 'flow.data.endKm': null } });
    const before = await Trip.countDocuments();
    await tap('സേവ് ചെയ്യുക');
    assert.equal(await Trip.countDocuments(), before, 'nothing saved without km');
    assert.equal((await flowOf()).step, 'startKm');
    assert.match(lastSent().text, /തുടങ്ങുമ്പോൾ മീറ്ററിൽ/);
    await say('600');
    await say('620');
    assert.equal((await flowOf()).step, 'summary', 'the route given before is kept');
    await tap('സേവ് ചെയ്യുക');
    assert.equal(await Trip.countDocuments(), before + 1);
    const trip = await Trip.findOne({ tripType: 'contract', startKm: 600 }).lean();
    assert.equal(trip.distance, 20);
    assert.equal(trip.toPlace, 'ABC School, Kakkanad');
  });

  await t.test('an entry begun before from/to were needed asks for them at Save', async () => {
    await say('➕ ട്രിപ്പ്');
    await tap('കരാർ');
    await tap('ABC School');
    await tap('KL-07-AB-1234');
    await tap('Girish');
    await tap('ഇന്ന്');
    await say('700');
    await say('720');
    await tap('✅ Aluva');
    await TelegramLink.updateOne({ chatId: OWNER },
      { $unset: { 'flow.data.fromPlace': 1, 'flow.data.toPlace': 1 } });
    const before = await Trip.countDocuments();
    await tap('സേവ് ചെയ്യുക');
    assert.equal(await Trip.countDocuments(), before, 'nothing saved without from and to');
    assert.equal((await flowOf()).step, 'fromPlace');
    await say('കാക്കനാട്');
    await say('ആലുവ');
    await tap('സേവ് ചെയ്യുക');
    assert.equal(await Trip.countDocuments(), before + 1);
    const trip = await Trip.findOne({ startKm: 700 }).lean();
    assert.equal(trip.fromPlace, 'കാക്കനാട്');
    assert.equal(trip.toPlace, 'ആലുവ');
  });

  await t.test('a contract trip run by another vehicle, changed from the summary', async () => {
    await say('➕ ട്രിപ്പ്');
    await tap('കരാർ');
    await tap('ABC School');
    await tap('KL-07-CD-5678');
    await tap('Girish');
    await tap('ഇന്ന്');
    await say('300');
    await say('320');
    await tap('✅ കാക്കനാട്');
    assert.match(lastSent().text, /🚗 KL-07-CD-5678/);
    // Changed back from the summary, and straight back to it.
    await tap('🚗 വാഹനം');
    assert.equal((await flowOf()).step, 'vehicle');
    await tap('KL-07-AB-1234');
    assert.equal((await flowOf()).step, 'summary');
    assert.match(lastSent().text, /🚗 KL-07-AB-1234/);
    await tap('🚗 വാഹനം');
    await tap('KL-07-CD-5678');
    assert.match(lastSent().text, /നിരക്ക്: <b>₹1,000<\/b>/, 'the contract\'s rate whatever the vehicle');
    await tap('സേവ് ചെയ്യുക');
    const trip = await Trip.findOne({ startKm: 300 }).lean();
    assert.equal(String(trip.vehicleId), String(jeep._id));
    assert.equal(String(trip.contractId), String(contract._id));
    assert.equal(trip.tripRate, 1000);
    assert.equal(trip.clientName, 'ABC School');
  });

  await t.test('a savari fare from the km follows a vehicle changed from the summary', async () => {
    await say('➕ ട്രിപ്പ്');
    await tap('സവാരി');
    await tap('KL-07-AB-1234');
    await tap('Girish');
    await tap('ഇന്ന്');
    await say('5000');
    await say('5012');
    await say('Aluva');
    await say('Kochi');
    await say('Vehicle Swap');
    await tap('നമ്പർ ഇല്ല');
    assert.match(lastSent().text, /നിരക്ക്: <b>₹475<\/b>/);
    // The jeep has no savari rates, so its fare is asked for.
    await tap('🚗 വാഹനം');
    await tap('KL-07-CD-5678');
    assert.equal((await flowOf()).step, 'fare');
    await say('600');
    assert.match(lastSent().text, /🚗 KL-07-CD-5678/);
    assert.match(lastSent().text, /നിരക്ക്: <b>₹600<\/b>/);
    // A fare he typed stays when the vehicle changes again.
    await tap('🚗 വാഹനം');
    await tap('KL-07-AB-1234');
    assert.equal((await flowOf()).step, 'summary');
    assert.match(lastSent().text, /നിരക്ക്: <b>₹600<\/b>/);
    await tap('❌ റദ്ദാക്കുക');
    assert.equal(await flowOf(), null);
  });

  await t.test('a saved entry tidies its steps away, keeping the saved trip', async () => {
    deleted = [];
    const started = await say('➕ ട്രിപ്പ്');
    const sentBefore = sent().length;
    await tap('കരാർ');
    await tap('ABC School');
    await tap('KL-07-AB-1234');
    await tap('Girish');
    await tap('ഇന്ന്');
    const typed = await say('800');
    const wrong = await say('790');
    const warning = lastSent();
    assert.match(warning.text, /⚠️/);
    await say('820');
    await tap('✅ കാക്കനാട്');
    const summaryId = findButton('സേവ് ചെയ്യുക').messageId;
    await tap('സേവ് ചെയ്യുക');

    const gone = new Set(deleted.map(([chatId, id]) => (chatId === OWNER ? id : null)));
    for (const id of [started, typed, wrong, warning.message_id]) assert.ok(gone.has(id), `message ${id} tidied`);
    const entryMessages = sent().slice(sentBefore).map((m) => m.message_id);
    for (const id of entryMessages) {
      if (id !== summaryId) assert.ok(gone.has(id), `prompt ${id} tidied`);
    }
    assert.ok(!gone.has(summaryId), 'the saved trip stays');
    assert.match(shownText(summaryId), /ട്രിപ്പ് ചേർത്തു/);
    assert.ok(await Trip.exists({ startKm: 800, endKm: 820 }));
  });

  await t.test('a cancelled entry tidies its steps away, keeping "cancelled"', async () => {
    deleted = [];
    const started = await say('➕ ട്രിപ്പ്');
    const typePrompt = await tap('സവാരി');
    const cancelled = await tap('റദ്ദാക്കുക');
    const gone = deleted.map(([, id]) => id);
    assert.deepEqual(gone.sort(), [started, typePrompt].sort());
    assert.match(shownText(cancelled), /റദ്ദാക്കി/);
    assert.equal(await flowOf(), null);
  });

  await t.test('a failed delete (older than 48 hours) leaves the entry saved', async () => {
    const real = api.deleteMessages;
    api.deleteMessages = async () => { throw new api.TelegramError('deleteMessages', 400, 'Bad Request: message can\'t be deleted'); };
    try {
      await say('➕ ചെലവ്');
      await tap('ഇൻഷുറൻസ്');
      await say('1500');
      await tap('KL-07-AB-1234');
      await tap('ഇന്ന്');
      await tap('സേവ് ചെയ്യുക');
      assert.ok(await Expense.exists({ amount: 1500, category: 'insurance' }));
      assert.equal(await flowOf(), null);
    } finally {
      api.deleteMessages = real;
    }
  });

  await t.test('the vehicle button on an expense summary is stale', async () => {
    const nonce = 'deadbeef';
    await TelegramLink.updateOne({ chatId: OWNER }, { $set: { flow: {
      kind: 'expense', step: 'summary', nonce, promptId: 999,
      data: { category: 'fuel', amount: 100, date: '2026-12-01' },
      expiresAt: new Date(Date.now() + 60000)
    } } });
    await pressData(999, `f:${nonce}:ed:veh`);
    assert.match(lastAnswer(), /പഴയതാണ്/);
    await TelegramLink.updateOne({ chatId: OWNER }, { $set: { flow: null } });
  });

  await t.test('a vehicle without rates asks the fare; a new driver is added on the way', async () => {
    outbox = [];
    await say('➕ ട്രിപ്പ്');
    await tap('സവാരി');
    await tap('KL-07-CD-5678');
    await tap('പുതിയ ഡ്രൈവർ');
    await say('Suresh');
    await say('98950 22222');
    const suresh = await Driver.findOne({ name: 'Suresh', userId }).lean();
    assert.equal(suresh.phone, '98950 22222');
    await tap('വേറെ ദിവസം');
    await say('31/02');
    assert.match(lastSent().text, /ആ തീയതി ശരിയല്ല/);
    await say('25/11');
    await say('100');
    await say('90');
    assert.match(lastSent().text, /കൂടുതലാവണം/, 'end km must be past the start');
    await say('110');
    await say('Kaloor');
    await say('x'.repeat(61));
    assert.match(lastSent().text, /60 അക്ഷരത്തിൽ കൂടരുത്/);
    await say('Vyttila');
    await say('Kunjumon');
    await tap('നമ്പർ ഇല്ല');
    assert.match(lastSent().text, /സവാരി നിരക്ക് ആപ്പിൽ ചേർത്തിട്ടില്ല/);
    await say('six hundred');
    assert.match(lastSent().text, /സംഖ്യ ആയി മനസ്സിലായില്ല/);
    await say('600');
    assert.match(lastSent().text, /നിരക്ക്: <b>₹600<\/b>/);
    assert.match(lastSent().text, /ഡ്രൈവർ ശമ്പളം: <b>₹150<\/b>/);

    await tap('✏️ ഡ്രൈവർ ശമ്പളം');
    await say('200');
    assert.match(lastSent().text, /ഡ്രൈവർ ശമ്പളം: <b>₹200<\/b> \(മാറ്റിയത്\)/);
    await tap('കുറിപ്പ്');
    await say('Airport drop');
    await tap('സേവ് ചെയ്യുക');

    const trip = await Trip.findOne({ clientName: 'Kunjumon' }).lean();
    assert.equal(String(trip.driverId), String(suresh._id));
    assert.equal(trip.tripRate, 600);
    assert.equal(trip.driverSalary, 200);
    assert.equal(trip.isDriverSalaryManual, true);
    assert.equal(trip.ownerTakeHome, 400);
    assert.equal(trip.clientMobile, null);
    assert.equal(trip.notes, 'Airport drop');
    assert.equal(trip.tripDate.getMonth(), 10);
    assert.equal(trip.tripDate.getDate(), 25);
  });

  await t.test('typing an existing driver\'s name uses them', async () => {
    await say('➕ ട്രിപ്പ്');
    await tap('സവാരി');
    await tap('KL-07-AB-1234');
    await tap('പുതിയ ഡ്രൈവർ');
    await say('girish');
    assert.match(sent().at(-2).text, /ഇപ്പോൾ തന്നെ ഡ്രൈവർ ലിസ്റ്റിൽ ഉണ്ട്/);
    assert.equal(await Driver.countDocuments({ userId, name: /girish/i }), 1);
    assert.equal((await flowOf()).data.driverId, String(girish._id));
    await say('വേണ്ട');
  });

  await t.test('cancel, a quick button, an old button, and typing at a button step', async () => {
    await say('➕ ട്രിപ്പ്');
    await say('Fathima');
    assert.match(lastSent().text, /ബട്ടണുകളിൽ ഒന്ന് അമർത്തൂ/);
    await tap('റദ്ദാക്കുക');
    assert.equal(await flowOf(), null);

    await say('➕ ട്രിപ്പ്');
    const oldPrompt = findButton('സവാരി');
    await say('📊 ഈ മാസം');
    assert.equal(await flowOf(), null, 'a quick button drops the entry');

    await say('➕ ട്രിപ്പ്');
    await pressData(oldPrompt.messageId, oldPrompt.button.callback_data);
    assert.match(lastAnswer(), /പഴയതാണ്/);
    assert.equal((await flowOf()).step, 'type', 'the old button changed nothing');
    await say('cancel');
    assert.equal(await flowOf(), null);
  });

  let fuelId;
  await t.test('an expense: fuel with litres and the meter, on a typed date', async () => {
    outbox = [];
    await say('➕ ചെലവ്');
    await tap('ഇന്ധനം');
    await say('2,000');
    await say('20');
    await tap('KL-07-AB-1234');
    await tap('വേറെ ദിവസം');
    await say('28/11');
    assert.match(lastSent().text, /ലിറ്ററിന് ₹100/);
    await tap('മീറ്റർ');
    await say('45000');
    await tap('സേവ് ചെയ്യുക');

    const fuel = await Expense.findOne({ category: 'fuel' }).lean();
    fuelId = String(fuel._id);
    assert.equal(fuel.amount, 2000);
    assert.equal(fuel.quantity, 20);
    assert.equal(fuel.odometer, 45000);
    assert.equal(String(fuel.vehicleId), String(taxi._id));
    assert.equal(fuel.expenseDate.getDate(), 28);
    assert.equal(fuel.userId, userId);
  });

  await t.test('an expense for no vehicle; undo', async () => {
    await say('➕ ചെലവ്');
    await tap('മറ്റുള്ളവ');
    await say('500');
    await tap('ഒരു വാഹനത്തിനുമല്ല');
    await tap('ഇന്ന്');
    await tap('സേവ് ചെയ്യുക');
    const otherCost = await Expense.findOne({ category: 'other' }).lean();
    assert.equal(otherCost.vehicleId, undefined);
    assert.equal(otherCost.expenseDate.getTime(), today.getTime());
    await tap('പിൻവലിക്കുക');
    assert.equal(await Expense.countDocuments({ category: 'other' }), 0);
  });

  await t.test('fuel in a can for several vehicles: split equally, one expense each', async () => {
    outbox = [];
    await say('➕ ചെലവ്');
    await tap('ഇന്ധനം');
    await say('4000');
    await say('40');
    const prompt = lastSent();
    const labels = prompt.extra.reply_markup.inline_keyboard.flat().map((b) => b.text);
    assert.ok(labels.some((l) => l.includes('പല വാഹനങ്ങൾക്ക്')), 'fuel can be shared');
    assert.ok(!labels.some((l) => l.includes('ഒരു വാഹനത്തിനുമല്ല')), 'fuel is always some vehicle\'s');

    await tap('പല വാഹനങ്ങൾക്ക്');
    await tap('KL-07-AB-1234');
    const shareId = findButton('KL-07-AB-1234').messageId;
    const shown = screen.get(shareId).markup.inline_keyboard.flat().map((b) => b.text);
    assert.ok(shown.includes('☑️ KL-07-AB-1234 · Etios'), 'ticked in place');
    assert.ok(shown.includes('⬜ KL-07-CD-5678 · Jeep'));
    await tap('തുടരുക');
    assert.match(lastAnswer(), /കുറഞ്ഞത് 2/, 'one vehicle is not a share');
    await tap('KL-07-CD-5678');
    await tap('2 വാഹനങ്ങൾക്ക്');
    await tap('ഇന്ന്');

    const summary = lastSent();
    assert.match(summary.text, /🛢️ <b>2 വാഹനങ്ങൾക്ക് തുല്യമായി<\/b>/);
    assert.match(summary.text, /KL-07-AB-1234: <b>₹2,000<\/b> · 20 ലിറ്റർ/);
    assert.match(summary.text, /KL-07-CD-5678: <b>₹2,000<\/b> · 20 ലിറ്റർ/);
    assert.ok(!summary.extra.reply_markup.inline_keyboard.flat().some((b) => b.text.includes('മീറ്റർ')),
      'no meter reading for a can');
    await tap('സേവ് ചെയ്യുക');

    const parts = await Expense.find({ userId, splitGroup: { $exists: true } }).lean();
    assert.equal(parts.length, 2);
    assert.deepEqual(parts.map((e) => String(e.vehicleId)).sort(), [String(taxi._id), String(jeep._id)].sort());
    assert.ok(parts.every((e) => e.quantity === 20));
    assert.equal(String(parts[0].splitGroup), String(parts[1].splitGroup));
    assert.match(parts[0].notes, /കാനിൽ വാങ്ങിയ ഇന്ധനം: ആകെ ₹4,000, 2 വാഹനങ്ങൾക്ക്/);
    assert.match(shownText(summary.message_id), /ഇന്ധനം · ₹4,000 · 2 വാഹനങ്ങൾക്ക് വീതിച്ചു/);

    await tap('പിൻവലിക്കുക');
    assert.equal(await Expense.countDocuments({ splitGroup: parts[0].splitGroup }), 0, 'undo takes the whole can');
  });

  await t.test('deleting one share of a can deletes the whole can', async () => {
    const splitGroup = new mongoose.Types.ObjectId();
    const [one] = await Expense.insertMany([
      { category: 'fuel', amount: 1500, vehicleId: taxi._id, expenseDate: today, splitGroup, userId },
      { category: 'fuel', amount: 1500, vehicleId: jeep._id, expenseDate: today, splitGroup, userId }
    ]);
    outbox = [];
    await pressData(1, `dl:e:${one._id}`);
    assert.match(lastSent().text, /ആകെ ₹3,000\) നീക്കം ചെയ്യട്ടെ\?\nഇത് 2 വാഹനങ്ങൾക്ക് വീതിച്ചതാണ്/);
    await tap('അതെ, നീക്കം');
    assert.equal(await Expense.countDocuments({ splitGroup }), 0);
  });

  await t.test('insurance and tax are always one vehicle\'s; maintenance may be the business\'s', async () => {
    const options = async (category) => {
      await say('➕ ചെലവ്');
      await tap(category);
      await say('1000');
      const labels = lastSent().extra.reply_markup.inline_keyboard.flat().map((b) => b.text);
      await say('വേണ്ട');
      return labels;
    };
    for (const category of ['ഇൻഷുറൻസ്', 'ടാക്സ്']) {
      const labels = await options(category);
      assert.ok(!labels.some((l) => l.includes('ഒരു വാഹനത്തിനുമല്ല') || l.includes('പല വാഹനങ്ങൾക്ക്')), category);
    }
    const repairs = await options('അറ്റകുറ്റപ്പണി');
    assert.ok(repairs.some((l) => l.includes('ഒരു വാഹനത്തിനുമല്ല')));
    assert.ok(!repairs.some((l) => l.includes('പല വാഹനങ്ങൾക്ക്')), 'only fuel comes in a can');

    // An old button can't sneak "not for a vehicle" past the rule.
    await say('➕ ചെലവ്');
    await tap('ഇൻഷുറൻസ്');
    await say('1000');
    const flow = await flowOf();
    await pressData(flow.promptId, `f:${flow.nonce}:veh:none`);
    assert.match(lastAnswer(), /പഴയതാണ്/);
    assert.equal((await flowOf()).step, 'vehicle');
    await say('വേണ്ട');
  });

  await t.test('recent: newest first, open one, call and WhatsApp, delete with a warning', async () => {
    outbox = [];
    await menu('📋 അടുത്തിടെ');
    const list = lastSent();
    assert.match(list.text, /അടുത്തിടെയുള്ള ട്രിപ്പുകൾ/);
    const lines = list.text.match(/<b>\d+\.<\/b>[^\n]*/g);
    assert.match(lines[0], /ABC School/, 'today\'s contract trip first');

    // Kunjumon's trip, by its line number.
    const n = lines.findIndex((l) => l.includes('Kunjumon')) + 1;
    await pressData(list.message_id, list.extra.reply_markup.inline_keyboard.flat().find((b) => b.text === String(n)).callback_data);
    const details = lastSent();
    assert.match(details.text, /Kunjumon/);
    assert.match(details.text, /Suresh · \+91 98950 22222/);
    const links = details.extra.reply_markup.inline_keyboard.flat().filter((b) => b.url);
    assert.deepEqual(links.map((b) => b.url), ['https://wa.me/919895022222'], 'WhatsApp for the driver; the client gave no number');

    // The passenger's bill, in English, from the trip's card.
    outbox = [];
    await tap('Bill (English)');
    const pdf = sent('document')[0];
    assert.ok(pdf, 'the bill was sent');
    assert.match(pdf.filename, /^Kunjumon - (ബിൽ|Bill) - \d{2}-\d{2}-\d{4}\.pdf$/);
    assert.ok(pdf.size > 1000);
    assert.match(lastAnswer(), /ബിൽ താഴെ/);

    await tap('നീക്കം ചെയ്യുക');
    await tap('വേണ്ട');
    assert.equal(await Trip.countDocuments({ clientName: 'Kunjumon' }), 1);
    await tap('നീക്കം ചെയ്യുക');
    await tap('അതെ, നീക്കം');
    assert.equal(await Trip.countDocuments({ clientName: 'Kunjumon' }), 0);
  });

  await t.test('deleting a trip whose salary was paid warns first', async () => {
    const paid = await Trip.create({
      tripType: 'savari', vehicleId: taxi._id, clientName: 'Paid Already', driverId: girish._id,
      driverName: 'Girish', driverSalary: 150, driverSalaryPaid: true, tripRate: 600,
      ownerTakeHome: 450, startKm: 1, endKm: 2, distance: 1, tripDate: today, userId
    });
    outbox = [];
    await pressData(1, `dl:t:${paid._id}`);
    assert.match(lastSent().text, /ശമ്പളം \(₹150\) കൊടുത്തതായി രേഖയുണ്ട്/);
  });

  await t.test('recent pages, and switching to expenses', async () => {
    await Trip.insertMany(Array.from({ length: 12 }, (_, i) => ({
      tripType: 'savari', vehicleId: jeep._id, clientName: `Bulk ${i}`, driverId: girish._id,
      driverName: 'Girish', driverSalary: 10, tripRate: 40, ownerTakeHome: 30,
      startKm: 1, endKm: 2, distance: 1, tripDate: new Date(2026, 0, 1 + i), userId
    })));
    outbox = [];
    await menu('📋 അടുത്തിടെ');
    const listId = lastSent().message_id;
    await tap('പഴയവ');
    assert.match(shownText(listId), /\(11–/, 'the same message shows the next page');
    await tap('ചെലവുകൾ കാണുക');
    assert.match(shownText(listId), /അടുത്തിടെയുള്ള ചെലവുകൾ/);
    assert.match(shownText(listId), /ഇന്ധനം → <b>₹2,000<\/b>\n\d{1,2} \S+ · KL-07-AB-1234/);
  });

  await t.test('search finds trips and expenses; nothing found says so', async () => {
    outbox = [];
    await menu('🔎 തിരയുക');
    await say('abc school');
    assert.match(lastSent().text, /ട്രിപ്പുകൾ/);
    assert.match(lastSent().text, /ABC School/);

    await menu('🔎 തിരയുക');
    await say('ഇന്ധനം');
    assert.match(lastSent().text, /ചെലവുകൾ/);
    await tap('1');
    assert.match(lastSent().text, /ഇന്ധനം: ₹2,000/);

    await menu('🔎 തിരയുക');
    await say('zzzz');
    assert.match(lastSent().text, /ഒന്നും കണ്ടില്ല/);
  });

  await t.test('opening an expense and deleting it', async () => {
    outbox = [];
    await pressData(1, `o:e:${fuelId}`);
    assert.match(lastSent().text, /20 ലിറ്റർ/);
    await tap('നീക്കം ചെയ്യുക');
    await tap('അതെ, നീക്കം');
    assert.equal(await Expense.countDocuments({ _id: fuelId }), 0);
  });

  await t.test('a bill on demand: contract, month, language, PDF', async () => {
    outbox = [];
    await menu('📄 ബിൽ');
    const pickerId = lastSent().message_id;
    await tap('ABC School');
    assert.match(shownText(pickerId), /ഏത് മാസത്തെ ബിൽ/);
    await tap('ഇതുവരെ');
    assert.match(shownText(pickerId), /ഏത് ഭാഷയിൽ/);
    await tap('മലയാളം');
    const pdf = sent('document')[0];
    assert.ok(pdf, 'the PDF was sent');
    assert.match(pdf.filename, /^ABC School - (ബിൽ|Bill) - \S+ \d{4}\.pdf$/);
    assert.ok(pdf.size > 1000);
    assert.match(shownText(pickerId), /ബിൽ താഴെ/);
  });

  await t.test('a month without trips has no bill', async () => {
    outbox = [];
    await menu('📄 ബിൽ');
    const pickerId = lastSent().message_id;
    await tap('ABC School');
    const monthButtons = screen.get(pickerId).markup.inline_keyboard.flat();
    await pressData(pickerId, monthButtons.at(-1).callback_data); // three months ago
    await tap('English');
    assert.equal(sent('document').length, 0);
    assert.match(shownText(pickerId), /ട്രിപ്പുകൾ ഒന്നുമില്ല/);
  });

  await t.test('a driver\'s summary, last trips, and marking paid', async () => {
    outbox = [];
    await menu('🧑‍✈️ ഡ്രൈവർ');
    const pickerId = lastSent().message_id;
    await tap('Girish');
    const summary = shownText(pickerId);
    assert.match(summary, /Girish<\/b> · \+91 98765 43210/);
    assert.match(summary, /⏳ <b>കൊടുക്കാനുണ്ട്: ₹[\d,]+<\/b>/);
    assert.match(summary, /📅 \S+ \(ഇതുവരെ\): \d+ ട്രിപ്പ്/, 'this month');
    const waLink = screen.get(pickerId).markup.inline_keyboard.flat().find((b) => b.url);
    assert.equal(waLink.url, 'https://wa.me/919876543210');

    // This month's statement as a PDF, to forward to him.
    const pdfButtons = screen.get(pickerId).markup.inline_keyboard.flat().filter((b) => b.text.includes('PDF'));
    assert.ok(pdfButtons.length >= 1, 'a PDF for each month he drove');
    assert.ok(pdfButtons.every((b) => Buffer.byteLength(b.callback_data) <= 64));
    outbox = [];
    await pressData(pickerId, pdfButtons[0].callback_data);
    const statement = sent('document')[0];
    assert.ok(statement, 'the statement was sent');
    assert.match(statement.filename, /^Girish - ശമ്പള കണക്ക് - \S+ \d{4}\.pdf$/);
    assert.match(statement.caption, /Girish · \S+ \d{4} ശമ്പള കണക്ക്/);

    await tap('അവസാന 10 ട്രിപ്പ്');
    assert.match(lastSent().text, /Girish<\/b>-ന്റെ അവസാന ട്രിപ്പുകൾ/);

    await tap('കൊടുത്തു എന്ന് ചേർക്കുക');
    const notice = await SalaryNotice.findOne({ driverId: girish._id }).lean();
    assert.ok(notice, 'the usual salary message, with its paid button');
    await tap('കൊടുത്തു'); // the pay button
    await tap('അതെ, കൊടുത്തു');
    const owedToday = await Trip.countDocuments({
      driverId: girish._id, driverSalaryPaid: false, tripDate: { $lte: new Date(today.getTime() + 86399999) }
    });
    assert.equal(owedToday, 0);
  });

  await t.test('another account\'s chat cannot open, delete, bill or see anything', async () => {
    const trip = await Trip.findOne({ userId }).lean();
    outbox = [];
    await pressData(1, `o:t:${trip._id}`, OTHER);
    await pressData(1, `dy:t:${trip._id}`, OTHER);
    await pressData(1, `b:${contract._id}:202611:ml`, OTHER);
    await pressData(1, `d:${girish._id}`, OTHER);
    await pressData(1, `d:${girish._id}:p`, OTHER);
    await pressData(1, `dp:${girish._id}:202611`, OTHER);
    const savariTrip = await Trip.findOne({ userId, tripType: 'savari' }).lean();
    await pressData(1, `sb:${savariTrip._id}:ml`, OTHER);
    assert.ok(await Trip.exists({ _id: trip._id }), 'not deleted');
    assert.equal(sent().length, 0, 'nothing of the owner\'s was sent');
    assert.equal(sent('document').length, 0);
  });

  await t.test('the son can add too; each chat has its own entry', async () => {
    await say('➕ ട്രിപ്പ്', OWNER);
    await say('➕ ചെലവ്', SON);
    assert.equal((await flowOf(OWNER)).kind, 'trip');
    assert.equal((await flowOf(SON)).kind, 'expense');
    await tap('ടാക്സ്', SON);
    await say('1200', SON);
    await tap('KL-07-AB-1234', SON);
    await tap('ഇന്ന്', SON);
    await tap('സേവ് ചെയ്യുക', SON);
    assert.equal(await Expense.countDocuments({ category: 'tax', userId }), 1);
    assert.equal((await flowOf(OWNER)).kind, 'trip', 'the owner\'s entry untouched');
    await say('വേണ്ട', OWNER);
  });

  await t.test('two numbers arriving at once are taken in order', async () => {
    await say('➕ ട്രിപ്പ്');
    await tap('സവാരി');
    await tap('KL-07-CD-5678');
    await tap('Girish');
    await tap('ഇന്ന്');
    await Promise.all([say('300'), say('340')]);
    const flow = await flowOf();
    assert.equal(flow.data.startKm, 300);
    assert.equal(flow.data.endKm, 340);
    assert.equal(flow.step, 'fromPlace');
    await say('വേണ്ട');
  });

  await t.test('the month\'s expenses: by category, by vehicle, driver pay, last month; ◀️ ▶️', async () => {
    // Its own account, so every figure is exact.
    const EXP = 555;
    const owner = await User.create({ name: 'Exp', email: 'exp@example.com', phone: '7777777777', password: 'secret1' });
    const id = String(owner._id);
    await TelegramLink.create({ userId: id, chatId: EXP, name: 'Exp' });
    const car = await Vehicle.create({
      vehicleNumber: 'KL 03 Q 5708', model: 'Innova', manufacturer: 'Toyota',
      classificationId: type._id, userId: id, ...docs
    });
    const now = startOfBusinessToday();
    const thisMonth = (d) => new Date(now.getFullYear(), now.getMonth(), d);
    // Day 1, so "last month up to the same day" includes it whatever today is.
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    await Expense.create([
      { category: 'fuel', amount: 2000, quantity: 20, vehicleId: car._id, expenseDate: thisMonth(1), userId: id },
      { category: 'fuel', amount: 1000, vehicleId: car._id, expenseDate: thisMonth(1), userId: id }, // no litres
      { category: 'maintenance', amount: 4500, vehicleId: car._id, expenseDate: thisMonth(1), userId: id },
      { category: 'other', amount: 300, expenseDate: thisMonth(1), userId: id },
      { category: 'tax', amount: 9999, vehicleId: car._id, expenseDate: lastMonth, userId: id }
    ]);
    await Trip.create({
      tripType: 'savari', vehicleId: car._id, clientName: 'X', driverName: 'D', driverSalary: 700,
      tripRate: 2800, ownerTakeHome: 2100, startKm: 1, endKm: 2, distance: 1, tripDate: thisMonth(1), userId: id
    });

    outbox = [];
    await say('hi', EXP);
    await tap('🧾 ചെലവുകൾ', EXP);
    const message = lastSent();
    const text = message.text;
    assert.match(text, /\(ഇതുവരെ\)/);
    // The total first, against last month up to the same day.
    assert.match(text, /\n\n<b>ആകെ ₹7,800<\/b>\n<i>4 ചെലവ് · കഴിഞ്ഞ മാസം ഇതേ ദിവസം വരെ: ₹9,999 ▼<\/i>/);
    // Each category with its share; price per litre from the bills with litres only.
    assert.match(text, /🔧 അറ്റകുറ്റപ്പണി: <b>₹4,500<\/b>\n▓▓▓▓▓▓░░░░ 58%/);
    assert.match(text, /⛽ ഇന്ധനം: <b>₹3,000<\/b> · 20 ലി, ലിറ്ററിന് ₹100\n▓▓▓▓░░░░░░ 38%/);
    assert.match(text, /📦 മറ്റുള്ളവ: <b>₹300<\/b>\n░░░░░░░░░░ 4%/);
    assert.ok(text.indexOf('അറ്റകുറ്റപ്പണി') < text.indexOf('ഇന്ധനം'), 'largest first');
    // The same money by vehicle: vehicles first, the business last.
    assert.match(text, /🚗 <b>വാഹനം തിരിച്ച്<\/b>\n<blockquote>KL 03 Q 5708: ₹7,500\n🏢 ഒരു വാഹനത്തിനുമല്ല: ₹300<\/blockquote>/);
    assert.match(text, /<i>ഇതിന് പുറമേ ഡ്രൈവർ ശമ്പളം: ₹700<\/i>/);
    assert.ok(!message.extra.reply_markup.inline_keyboard.flat().some((b) => b.text.includes('▶️')), 'no month after this one');

    await tap('◀️', EXP);
    const before = shownText(message.message_id);
    assert.match(before, /<b>ആകെ ₹9,999<\/b>\n<i>1 ചെലവ് · കഴിഞ്ഞ മാസം: ₹0 ▲<\/i>/, 'the same message shows last month, against the whole month before');
    assert.ok(!before.includes('ഇതുവരെ'));
    await tap('▶️', EXP);
    assert.match(shownText(message.message_id), /₹7,800/);

    // Someone else's chat sees only their own (here: nothing this month).
    outbox = [];
    await pressData(message.message_id, `x:${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`, OTHER);
    assert.match(sent('edit').at(-1).text, /ചെലവുകൾ ഒന്നും ചേർത്തിട്ടില്ല/);
  });

  await t.test('an entry left for over an hour is forgotten', async () => {
    await say('➕ ട്രിപ്പ്');
    await TelegramLink.updateOne({ chatId: OWNER }, { $set: { 'flow.expiresAt': new Date(Date.now() - 1000) } });
    outbox = [];
    await say('hello');
    assert.match(sent()[0].text, /നമസ്കാരം/, 'treated as a fresh "hi"');
  });

  await t.test('every message is HTML Telegram accepts', () => {
    assert.deepEqual(htmlErrors, []);
  });

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
