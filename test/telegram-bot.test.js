// The bot end to end against a real MongoDB, with Telegram replaced by a fake
// that records what would have been sent.
//
// Runs only when TEST_MONGODB_URI is set, and refuses any database whose name
// does not contain "test": it deletes everything in it.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27299/yathra-test node --test

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI;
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
const Vehicle = require('../models/Vehicle');
const Contract = require('../models/Contract');
const Driver = require('../models/Driver');
const fmt = require('../services/telegram/format');
const { date: fmtDate } = fmt;
const User = require('../models/User');
const TelegramLink = require('../models/TelegramLink');
const SalaryNotice = require('../models/SalaryNotice');
const TelegramSettings = require('../models/TelegramSettings');

// ------------------------------------------------------------ fake Telegram

let outbox = [];
let nextMessageId = 1;
const blockedChats = new Set();

api.sendMessage = async (chatId, text, extra = {}) => {
  checkHtml(text);
  if (blockedChats.has(chatId)) {
    throw new api.TelegramError('sendMessage', 403, 'Forbidden: bot was blocked by the user');
  }
  const message = { kind: 'send', chatId, text, extra, message_id: nextMessageId++ };
  outbox.push(message);
  return message;
};
api.editMessageText = async (chatId, messageId, text, extra = {}) => {
  checkHtml(text);
  outbox.push({ kind: 'edit', chatId, messageId, text, extra });
};
api.editMessageReplyMarkup = async (chatId, messageId, markup) => {
  outbox.push({ kind: 'markup', chatId, messageId, markup });
};
api.answerCallbackQuery = async (id, text) => {
  outbox.push({ kind: 'answer', id, text });
};
api.sendDocument = async (chatId, buffer, filename, caption) => {
  outbox.push({ kind: 'document', chatId, filename, caption, size: buffer.length });
};

const sent = (kind = 'send') => outbox.filter((m) => m.kind === kind);

// ------------------------------------------------------------------- data

const OWNER = 111;
const SON = 222;
const STRANGER = 333;
let userId;
let vehicle;

// Kerala wall clock, as businessNow() gives it.
const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min);

const message = (chatId, text, name = 'Owner') => ({
  message: { chat: { id: chatId, type: 'private' }, from: { first_name: name }, text }
});
const press = (chatId, messageId, data, name = 'Owner') => ({
  callback_query: {
    id: `q${Math.random()}`,
    data,
    from: { first_name: name },
    message: { chat: { id: chatId }, message_id: messageId }
  }
});

async function linkWithCode(chatId, name) {
  const { url } = await bot.createLinkCode(userId);
  const code = url.split('?start=')[1];
  await bot.handleUpdate(message(chatId, `/start ${code}`, name));
  return code;
}

test('Telegram bot', { skip }, async (t) => {
  assert.match(new URL(URI).pathname, /test/i, 'test database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const user = await User.create({ name: 'Owner', email: 'o@example.com', phone: '9999999999', password: 'secret1' });
  userId = String(user._id);
  vehicle = await Vehicle.create({
    vehicleNumber: 'KL-07-AB-1234',
    model: 'Bolero',
    manufacturer: 'Mahindra',
    insuranceExpiry: at(2026, 11, 17),
    taxDate: at(2026, 11, 10),
    testDate: at(2027, 6, 1),
    pollutionDate: at(2027, 6, 1),
    userId,
    classificationId: new mongoose.Types.ObjectId()
  });

  const driverA = new mongoose.Types.ObjectId();
  const driverB = new mongoose.Types.ObjectId();
  // Raju has a phone number, for the WhatsApp button on his statement.
  await Driver.create({ _id: driverB, name: 'Raju', phone: '98765 00000', userId });
  const contract = await Contract.create({
    contractName: 'ABC School',
    rate: 1000,
    vehicleId: vehicle._id,
    averageDistance: 20,
    contractEndDate: at(2027, 3, 31),
    userId
  });
  // Ends a week after "today" (12 Nov): in the morning message.
  await Contract.create({
    contractName: 'Hospital run',
    rate: 800,
    vehicleId: vehicle._id,
    averageDistance: 10,
    contractEndDate: at(2026, 11, 19),
    userId
  });
  const baseTrip = {
    tripType: 'contract',
    contractId: contract._id,
    vehicleId: vehicle._id,
    clientName: 'ABC School',
    tripRate: 1000,
    ownerTakeHome: 250,
    userId
  };
  await Trip.create([
    { ...baseTrip, driverId: driverA, driverName: 'Girish', driverSalary: 750, tripDate: at(2026, 11, 12) },
    { ...baseTrip, driverId: driverA, driverName: 'Girish', driverSalary: 750, tripDate: at(2026, 11, 11) },
    { ...baseTrip, driverId: driverB, driverName: 'Raju', driverSalary: 500, tripDate: at(2026, 11, 12) },
    // Already paid, future-dated, and last month's: none of these are owed today.
    { ...baseTrip, driverId: driverB, driverName: 'Raju', driverSalary: 500, tripDate: at(2026, 11, 12), driverSalaryPaid: true },
    { ...baseTrip, driverId: driverB, driverName: 'Raju', driverSalary: 500, tripDate: at(2026, 11, 20) },
    { ...baseTrip, driverId: driverB, driverName: 'Raju', driverSalary: 400, tripDate: at(2026, 10, 15), driverSalaryPaid: true }
  ]);

  await t.test('a stranger gets told how to link, nothing else', async () => {
    outbox = [];
    await bot.handleUpdate(message(STRANGER, 'ശമ്പളം ബാക്കി', 'Stranger'));
    assert.equal(sent().length, 1);
    assert.match(sent()[0].text, /ബന്ധിപ്പിച്ചിട്ടില്ല/);
  });

  await t.test('linking with a one-time code; the code works once', async () => {
    outbox = [];
    const code = await linkWithCode(OWNER, 'Owner');
    assert.equal(await TelegramLink.countDocuments({ userId }), 1);
    assert.match(sent()[0].text, /ബന്ധിപ്പിച്ചു/);
    assert.ok(sent()[0].extra.reply_markup.keyboard, 'quick buttons shown');

    outbox = [];
    await bot.handleUpdate(message(STRANGER, `/start ${code}`, 'Stranger'));
    assert.match(sent()[0].text, /പഴയതായല്ലോ/);
    assert.equal(await TelegramLink.countDocuments({ chatId: STRANGER }), 0);
  });

  await t.test('adding the son tells the owner', async () => {
    outbox = [];
    await linkWithCode(SON, 'Son');
    assert.equal(await TelegramLink.countDocuments({ userId }), 2);
    const toOwner = sent().filter((m) => m.chatId === OWNER);
    assert.equal(toOwner.length, 1);
    assert.match(toOwner[0].text, /Son<\/b>-നെ കൂടി/);
  });

  await t.test('nothing before 9 AM; documents at 9 to both', async () => {
    outbox = [];
    await bot.runDueJobs({ now: at(2026, 11, 12, 8, 30) });
    assert.equal(outbox.length, 0);

    await bot.runDueJobs({ now: at(2026, 11, 12, 9, 0) });
    assert.deepEqual(sent().map((m) => m.chatId).sort(), [OWNER, SON]);
    assert.match(sent()[0].text, /🔴 <b>തീർന്നുപോയവ<\/b> \(1\)\n<blockquote><b>KL-07-AB-1234<\/b>-ന്റെ ടാക്സ്\n2 ദിവസം മുമ്പ് തീർന്നു/);
    assert.match(sent()[0].text, /🟠 <b>KL-07-AB-1234<\/b>-ന്റെ ഇൻഷുറൻസ്\n5 ദിവസത്തിൽ തീരും/);
    assert.ok(sent()[0].text.includes('📄 <b>തീരാറായ കരാറുകൾ</b> (1)'));
    assert.ok(sent()[0].text.includes('<b>Hospital run</b>\n7 ദിവസത്തിൽ തീരും (19 നവം)'));
    assert.ok(!sent()[0].text.includes('ABC School'), 'a contract far from its end is not mentioned');

    outbox = [];
    await bot.runDueJobs({ now: at(2026, 11, 12, 9, 5) }); // the second wake-up call
    assert.equal(outbox.length, 0, 'not sent twice');
  });

  let girishCopies;
  await t.test('7 PM: one message per driver with its trips and a paid button', async () => {
    outbox = [];
    await bot.runDueJobs({ now: at(2026, 11, 12, 19, 0) });
    const toOwner = sent().filter((m) => m.chatId === OWNER);
    assert.equal(toOwner.length, 3); // header + Girish + Raju
    assert.match(toOwner[0].text, /2 പേർക്ക് ശമ്പളം കൊടുക്കാനുണ്ട്<\/b> · ആകെ <b>₹2,000<\/b>/);
    assert.match(toOwner[1].text, /Girish-ന് ₹1,500<\/b> കൊടുക്കാനുണ്ട്/);
    // Yesterday's and today's school run: one line.
    assert.match(toOwner[1].text, /<b>ABC School<\/b> · കരാർ × 2\nഇന്നലെ – ഇന്ന് · KL-07-AB-1234 → <b>₹1,500<\/b>/);
    assert.match(toOwner[2].text, /Raju-ന് ₹500<\/b> കൊടുക്കാനുണ്ട്\n<i>1 ട്രിപ്പ് · ഇന്ന്<\/i>/); // not the paid or future ones

    girishCopies = sent().filter((m) => /Girish-ന് ₹[\d,]+<\/b> കൊടുക്കാനുണ്ട്/.test(m.text));
    assert.equal(girishCopies.length, 2);
    const notice = await SalaryNotice.findOne({ driverName: 'Girish' });
    assert.equal(notice.messages.length, 2);
    assert.equal(notice.tripIds.length, 2);
  });

  await t.test('8:30 PM: the day in figures, to both, once', async () => {
    outbox = [];
    await bot.runDueJobs({ now: at(2026, 11, 12, 20, 29) });
    assert.equal(outbox.length, 0);

    await bot.runDueJobs({ now: at(2026, 11, 12, 20, 30) });
    assert.deepEqual(sent().map((m) => m.chatId).sort(), [OWNER, SON]);
    const text = sent()[0].text;
    assert.ok(text.startsWith('🌙 <b>ഇന്നത്തെ കണക്ക്</b> · 12 നവം\n\n👍 <b>ലാഭം ₹1,250</b>\n'));
    assert.ok(text.includes('<i>₹3,000 വരവ് − ₹1,750 ചെലവ്</i>\n🚕 3 ട്രിപ്പ് (എല്ലാം കരാർ)'));

    outbox = [];
    await bot.runDueJobs({ now: at(2026, 11, 12, 20, 35) });
    assert.equal(outbox.length, 0, 'not sent twice');

    // The day after a working day, with nothing entered: a nudge instead.
    await TelegramSettings.updateOne({ userId }, { $set: { documents: false, salary: false } });
    outbox = [];
    await bot.runDueJobs({ now: at(2026, 11, 13, 20, 30) });
    assert.match(sent()[0].text, /ട്രിപ്പ് ഒന്നും/);
    // The second idle day running is a day off: nothing.
    outbox = [];
    await bot.runDueJobs({ now: at(2026, 11, 14, 20, 30) });
    assert.equal(outbox.length, 0, 'no nudge on a second idle day');
    await TelegramSettings.updateOne({ userId }, { $set: { documents: true, salary: true } });
  });

  await t.test('paid: asks first; "no" puts the button back', async () => {
    const [ownerCopy] = girishCopies.filter((m) => m.chatId === OWNER);
    const askData = ownerCopy.extra.reply_markup.inline_keyboard[0][0].callback_data;

    outbox = [];
    await bot.handleUpdate(press(OWNER, ownerCopy.message_id, askData));
    const ask = sent('edit')[0];
    assert.match(ask.text, /Girish-ന് ₹1,500 കൊടുത്തോ\?/);
    const [yes, no] = ask.extra.reply_markup.inline_keyboard[0];

    outbox = [];
    await bot.handleUpdate(press(OWNER, ownerCopy.message_id, no.callback_data));
    assert.equal(sent('edit')[0].extra.reply_markup.inline_keyboard[0][0].callback_data, askData);
    assert.equal(await Trip.countDocuments({ driverName: 'Girish', driverSalaryPaid: true }), 0);

    // A trip added after the message is not part of it.
    await Trip.create({
      tripType: 'savari', vehicleId: vehicle._id, clientName: 'Late',
      driverId: (await SalaryNotice.findOne({ driverName: 'Girish' })).driverId,
      driverName: 'Girish', driverSalary: 300, tripRate: 900, ownerTakeHome: 600,
      startKm: 1, endKm: 11, distance: 10, tripDate: at(2026, 11, 12), userId
    });

    outbox = [];
    await bot.handleUpdate(press(OWNER, ownerCopy.message_id, yes.callback_data, 'Owner'));
    assert.equal(await Trip.countDocuments({ driverName: 'Girish', driverSalaryPaid: true }), 2);
    assert.equal(await Trip.countDocuments({ clientName: 'Late', driverSalaryPaid: false }), 1);
    const paid = await Trip.findOne({ driverName: 'Girish', driverSalaryPaid: true });
    assert.ok(paid.salaryPaidAt, 'payment time saved');

    const edits = sent('edit');
    assert.deepEqual(edits.map((e) => e.chatId).sort(), [OWNER, SON], 'both copies updated');
    // Stamped with the real time of the press: "12 ഡിസം, 3:20 PM".
    assert.match(edits[0].text, /✅ <b>₹1,500 കൊടുത്തു<\/b>, കണക്കിൽ ചേർത്തു 👍\n\d{1,2} \S+, \d{1,2}:\d\d [AP]M · Owner$/);
    assert.match(sent('answer')[0].text, /Girish-ന് ₹1,500 കൊടുത്തത് കണക്കിൽ ചേർത്തു/);
  });

  await t.test('the son pressing his old copy settles nothing again', async () => {
    const sonCopy = girishCopies.find((m) => m.chatId === SON);
    const yes = sonCopy.extra.reply_markup.inline_keyboard[0][0].callback_data.replace(':a:', ':y:');
    outbox = [];
    await bot.handleUpdate(press(SON, sonCopy.message_id, yes, 'Son'));
    assert.match(sent('answer')[0].text, /നേരത്തെ/);
    assert.equal(await Trip.countDocuments({ driverName: 'Girish', driverSalaryPaid: true }), 2);
  });

  await t.test('someone else\'s notice cannot be pressed', async () => {
    const other = await SalaryNotice.create({
      userId: 'someone-else', driverName: 'X', tripIds: [], amount: 1, text: 'x'
    });
    await TelegramLink.create({ userId: 'someone-else-2', chatId: STRANGER, name: 'S' });
    outbox = [];
    await bot.handleUpdate(press(STRANGER, 1, `pay:y:${other._id}`, 'Stranger'));
    assert.match(sent('answer')[0].text, /പഴയതാണ്/);
    assert.equal((await SalaryNotice.findById(other._id)).settledAt, null);
    await TelegramLink.deleteOne({ chatId: STRANGER });
  });

  await t.test('quick buttons answer only the one who asked', async () => {
    outbox = [];
    await bot.handleUpdate(message(SON, 'ശമ്പളം ബാക്കി', 'Son'));
    assert.ok(sent().every((m) => m.chatId === SON));
    assert.ok(sent().some((m) => /Girish-ന് ₹300<\/b> കൊടുക്കാനുണ്ട്/.test(m.text)), 'the late trip is still owed');

    outbox = [];
    await bot.handleUpdate(message(OWNER, 'രേഖകൾ'));
    // Run on the real date: both test documents expired in November 2026,
    // so they are listed as expired, and nothing as coming up.
    assert.match(sent()[0].text, /^🚗 <b>വാഹന രേഖകൾ<\/b>\n\n🔴 <b>തീർന്നുപോയവ<\/b> \(2\)/);
    assert.doesNotMatch(sent()[0].text, /അടുത്ത 30 ദിവസത്തിൽ തീരുന്നവ/);

    outbox = [];
    await bot.handleUpdate(message(OWNER, '📊 ഈ മാസം'));
    assert.match(sent()[0].text, /· ഇതുവരെ<\/b>/);
    assert.equal(sent().length, 1);
  });

  await t.test('four big buttons at the bottom; the rest is in the menu', async () => {
    const rows = fmt.QUICK_KEYBOARD.keyboard.map((row) => row.map((b) => b.text));
    assert.deepEqual(rows, [['➕ ട്രിപ്പ്', '➕ ചെലവ്'], ['📊 ഈ മാസം', '☰ മെനു']]);

    outbox = [];
    await bot.handleUpdate(message(OWNER, '☰ മെനു'));
    assert.equal(sent().length, 1, 'just the menu, no greeting');
    const items = sent()[0].extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    for (const item of ['salary', 'documents', 'bill', 'driver', 'search', 'recent', 'expenses']) {
      assert.ok(items.includes(`m:${item}`), item);
    }
  });

  await t.test('a button of the old keyboard still works, and brings the new keyboard', async () => {
    outbox = [];
    await bot.handleUpdate(message(OWNER, 'ശമ്പളം ബാക്കി'));
    const last = sent().at(-1);
    assert.ok(sent().length >= 2);
    assert.match(sent()[0].text, /കൊടുക്കാനുണ്ട്/, 'answered as before');
    assert.match(last.text, /ലളിതമാക്കി/);
    assert.deepEqual(last.extra.reply_markup, fmt.QUICK_KEYBOARD);
  });

  await t.test('the documents message: a button per vehicle, its actions in place', async () => {
    outbox = [];
    await bot.handleUpdate(message(OWNER, 'രേഖകൾ'));
    const docs = sent()[0];
    // One vehicle, two documents expired: one button, red, with the count.
    assert.deepEqual(docs.extra.reply_markup.inline_keyboard, [[{ text: '🔴 …1234 (2)', callback_data: `dv:${vehicle._id}` }]]);

    outbox = [];
    await bot.handleUpdate(press(OWNER, docs.message_id, `dv:${vehicle._id}`));
    const swapped = sent('markup')[0];
    assert.equal(swapped.messageId, docs.message_id, 'the same message: nothing new in the chat');
    assert.equal(sent().length, 0);
    const actions = swapped.markup.inline_keyboard.flat().map((b) => b.text);
    assert.deepEqual(actions, ['🔄 ടാക്സ് പുതുക്കി', '🔄 ഇൻഷുറൻസ് പുതുക്കി', '⬅️ എല്ലാ വാഹനങ്ങളും']);
    assert.equal(sent('answer')[0].text, 'KL-07-AB-1234', 'the vehicle named at the top');

    outbox = [];
    await bot.handleUpdate(press(OWNER, docs.message_id, 'dva'));
    assert.deepEqual(sent('markup')[0].markup, docs.extra.reply_markup, 'back to the vehicles');

    // Another account's vehicle: nothing.
    outbox = [];
    await bot.handleUpdate(press(OWNER, docs.message_id, `dv:${new mongoose.Types.ObjectId()}`));
    assert.equal(sent('markup').length, 0);
    assert.match(sent('answer')[0].text, /കാണുന്നില്ല/);
  });

  /** The documents message's renew button for [label], through its vehicle. */
  async function renewButton(label) {
    outbox = [];
    await bot.handleUpdate(message(OWNER, 'രേഖകൾ'));
    const docs = sent()[0];
    const vehicleButton = docs.extra.reply_markup.inline_keyboard.flat()[0];
    outbox = [];
    await bot.handleUpdate(press(OWNER, docs.message_id, vehicleButton.callback_data));
    return sent('markup')[0].markup.inline_keyboard.flat().find((b) => b.text.includes(label));
  }

  await t.test('renewing a document from its reminder', async () => {
    // The vehicle's buttons carry one per due document.
    const insurance = await renewButton('ഇൻഷുറൻസ്');
    assert.ok(insurance, 'insurance has a renew button');

    // Press it: asked for the date.
    outbox = [];
    await bot.handleUpdate(press(OWNER, 50, insurance.callback_data));
    assert.match(sent()[0].text, /KL-07-AB-1234-ന്റെ ഇൻഷുറൻസ്/);
    assert.equal(sent()[0].extra.reply_markup.force_reply, true);

    // A wrong date is explained, and it keeps waiting.
    outbox = [];
    await bot.handleUpdate(message(OWNER, '31/02/2027'));
    assert.match(sent()[0].text, /തീയതി ഇല്ലല്ലോ/);

    // A right one is repeated back, spelt out.
    outbox = [];
    await bot.handleUpdate(message(OWNER, '17/11/2027'));
    assert.ok(sent()[0].text.includes('17 നവംബർ 2027'));
    let [[yes, change], [cancel]] = sent()[0].extra.reply_markup.inline_keyboard;
    assert.ok(cancel);

    // "Change": asked again; then the corrected date.
    outbox = [];
    await bot.handleUpdate(press(OWNER, 51, change.callback_data));
    assert.equal(sent()[0].extra.reply_markup.force_reply, true);
    outbox = [];
    await bot.handleUpdate(message(OWNER, '18/11/2027'));
    [[yes]] = sent()[0].extra.reply_markup.inline_keyboard;

    // Yes: saved, and the son is told.
    outbox = [];
    await bot.handleUpdate(press(OWNER, 52, yes.callback_data, 'Owner'));
    const saved = await Vehicle.findById(vehicle._id).setOptions({ excludeClassification: true }).lean();
    assert.equal(fmtDate(saved.insuranceExpiry), '18/11/2027');
    assert.match(sent('edit')[0].text, /18 നവംബർ 2027 വരെ പുതുക്കി · Owner/);
    assert.ok(sent().some((m) => m.chatId === SON && /പുതുക്കി/.test(m.text)));
    assert.equal(sent('answer')[0].text, 'പുതുക്കി 👍');
    assert.equal((await TelegramLink.findOne({ chatId: OWNER })).pending, null);

    // The same button again: stale, nothing changes.
    outbox = [];
    await bot.handleUpdate(press(OWNER, 52, yes.callback_data));
    assert.match(sent('answer')[0].text, /പഴയതാണ്/);

    // Renewed: no longer in the reminder list, nor among the vehicle's buttons.
    outbox = [];
    await bot.handleUpdate(message(OWNER, 'രേഖകൾ'));
    assert.ok(!sent()[0].text.includes('ഇൻഷുറൻസ്'));
    assert.equal(await renewButton('ഇൻഷുറൻസ്'), undefined);
  });

  await t.test('a renewal waiting for its date: cancel word, or a quick button, drops it', async () => {
    const tax = await renewButton('ടാക്സ്');

    await bot.handleUpdate(press(OWNER, 60, tax.callback_data));
    outbox = [];
    await bot.handleUpdate(message(OWNER, 'വേണ്ട'));
    assert.match(sent()[0].text, /ഒന്നും മാറ്റിയില്ല/);
    assert.equal((await TelegramLink.findOne({ chatId: OWNER })).pending, null);

    await bot.handleUpdate(press(OWNER, 61, tax.callback_data));
    outbox = [];
    await bot.handleUpdate(message(OWNER, 'ഈ മാസം'));
    assert.match(sent()[0].text, /· ഇതുവരെ<\/b>/);
    assert.equal((await TelegramLink.findOne({ chatId: OWNER })).pending, null);

    const unchanged = await Vehicle.findById(vehicle._id).setOptions({ excludeClassification: true }).lean();
    assert.equal(fmtDate(unchanged.taxDate), '10/11/2026');
  });

  await t.test('1st of the month: the report, with bills and statements behind buttons', async () => {
    await TelegramSettings.updateOne({ userId }, { $set: { documents: false } });
    outbox = [];
    await bot.runDueJobs({ now: at(2026, 11, 1, 9, 0) });
    const toOwner = sent().filter((m) => m.chatId === OWNER);
    assert.equal(toOwner.length, 2, 'the report and the vehicles: nothing more at once');
    assert.equal(sent('document').length, 0, 'no bill until asked');
    assert.match(toOwner[0].text, /ഒക്ടോബർ 2026/);
    const buttons = toOwner[0].extra.reply_markup.inline_keyboard.flat();
    const billButton = buttons.find((b) => b.callback_data === 'mb:202610');
    const statementButton = buttons.find((b) => b.callback_data === 'ms:202610');
    assert.equal(billButton.text, '📄 കരാർ ബില്ലുകൾ (1)');
    assert.equal(statementButton.text, '🧑‍✈️ ഡ്രൈവർ കണക്ക് (1)');

    // Then the month vehicle by vehicle, with a button for each.
    assert.match(toOwner[1].text, /^🚙 <b>വാഹനങ്ങൾ · ഒക്ടോബർ 2026<\/b>/);
    assert.match(toOwner[1].text, /<b>KL-07-AB-1234<\/b> · 👍 ലാഭം ₹600\n1 ട്രിപ്പ്/);
    assert.match(toOwner[1].extra.reply_markup.inline_keyboard[0][0].callback_data, /^vv:[a-f0-9]{24}:202610$/);

    // The bills: to the one who tapped, only.
    outbox = [];
    await bot.handleUpdate(press(OWNER, toOwner[0].message_id, billButton.callback_data));
    const bills = sent('document');
    assert.deepEqual(bills.map((b) => b.chatId), [OWNER]);
    assert.match(bills[0].filename, /^ABC School - ബിൽ - ഒക്ടോബർ 2026\.pdf$/);
    assert.ok(bills[0].size > 1000, 'a real PDF');

    // The statements. October had one trip, Raju's, already paid.
    outbox = [];
    await bot.handleUpdate(press(OWNER, toOwner[0].message_id, statementButton.callback_data));
    const statements = sent();
    assert.ok(statements.every((m) => m.chatId === OWNER));
    assert.match(statements[0].text, /ഡ്രൈവർമാരുടെ ഒക്ടോബർ 2026-ലെ കണക്ക്<\/b> \(1 പേർ\)/);
    const statement = statements[1];
    assert.ok(statement.text.startsWith('🧑‍✈️ <b>Raju</b> · ഒക്ടോബർ 2026-ലെ കണക്ക്'));
    assert.ok(statement.text.includes('ബാക്കി ഒന്നുമില്ല ✅'));
    const whatsApp = statement.extra.reply_markup.inline_keyboard[0][0];
    assert.match(whatsApp.url, /^https:\/\/wa\.me\/919876500000\?text=/);

    // And the same month as a PDF statement to hand him.
    const pdfButton = statement.extra.reply_markup.inline_keyboard[1][0];
    assert.equal(pdfButton.text, '📄 PDF ആയി');
    assert.match(pdfButton.callback_data, /^dp:[a-f0-9]{24}:202610$/);
    outbox = [];
    await bot.handleUpdate(press(OWNER, statement.message_id, pdfButton.callback_data));
    const pdf = sent('document')[0];
    assert.match(pdf.filename, /^Raju - ശമ്പള കണക്ക് - ഒക്ടോബർ 2026\.pdf$/);
    assert.ok(pdf.size > 1000, 'a real PDF');

    // A month with none: said so, nothing sent.
    outbox = [];
    await bot.handleUpdate(press(OWNER, toOwner[0].message_id, 'mb:202601'));
    assert.equal(sent('document').length, 0);
    assert.match(sent('answer')[0].text, /ബില്ലുകൾ ഇല്ല/);
  });

  await t.test('a chat that blocked the bot is unlinked', async () => {
    blockedChats.add(SON);
    outbox = [];
    assert.equal(await bot.sendTest(userId), 1);
    assert.equal(await TelegramLink.countDocuments({ chatId: SON }), 0);
    blockedChats.delete(SON);
  });

  await t.test('the app: status, switches, removing a chat', async () => {
    let status = await bot.status(userId);
    assert.equal(status.available, true);
    assert.equal(status.links.length, 1);
    assert.deepEqual(status.settings, { documents: false, salary: true, monthly: true, evening: true });

    status = await bot.updateSettings(userId, { documents: true, salary: 'yes', evening: false });
    assert.deepEqual(status.settings, { documents: true, salary: true, monthly: true, evening: false });

    outbox = [];
    assert.equal(await bot.removeLink(userId, status.links[0].id), true);
    assert.match(sent()[0].text, /ഇനി സന്ദേശങ്ങൾ അയക്കില്ല/);
    assert.equal((await bot.status(userId)).links.length, 0);
  });

  await t.test('deleting the account removes its Telegram data', async () => {
    await linkWithCode(OWNER, 'Owner');
    await bot.deleteAccountData(userId);
    assert.equal(await TelegramLink.countDocuments({ userId }), 0);
    assert.equal(await SalaryNotice.countDocuments({ userId }), 0);
    assert.equal(await TelegramSettings.countDocuments({ userId }), 0);
  });

  await t.test('every message is HTML Telegram accepts', () => {
    assert.deepEqual(htmlErrors, []);
  });

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
