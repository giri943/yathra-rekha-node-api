// A trip typed as one message, or spoken as a voice note, and read by AI, end to end against a real
// MongoDB: Telegram is a fake that remembers every message and its buttons,
// and the model is a fake that gives a set answer. Checks that what the
// model found fills in the usual entry, that only what is missing is asked,
// that nothing saves without the Save tap, and that every failure falls back
// to the menu.
//
// Runs only when TEST_MONGODB_URI is set; uses its own database (the name
// plus "-ai"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-ai$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_BOT_USERNAME = 'yathrarekha_test_bot';

const api = require('../services/telegram/api');
const gemini = require('../services/ai/gemini');
const { checkTelegramHtml } = require('./telegramHtml');
const bot = require('../services/telegram/bot');
const Trip = require('../models/Trip');
const Vehicle = require('../models/Vehicle');
const VehicleClassification = require('../models/VehicleClassification');
const Contract = require('../models/Contract');
const Driver = require('../models/Driver');
const User = require('../models/User');
const TelegramLink = require('../models/TelegramLink');
const { startOfBusinessToday } = require('../utils/clock');

// ------------------------------------------------------------ fake Telegram

const htmlErrors = [];
const checkHtml = (text) => {
  try { checkTelegramHtml(text); } catch (error) { htmlErrors.push(error.message); }
};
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
api.deleteMessages = async (chatId, messageIds) => {
  for (const id of messageIds) screen.delete(id);
  return true;
};
api.answerCallbackQuery = async (id, text) => {
  outbox.push({ kind: 'answer', id, text });
};
/** What downloading a voice note gives: its bytes, or an error. */
let download = Buffer.from('OggS fake voice note');
let downloads = [];
api.downloadFile = async (fileId, options) => {
  downloads.push({ fileId, options });
  if (download instanceof Error) throw download;
  return download;
};

// ------------------------------------------------------------ fake model

/** The next answer the model gives, or an error it throws. */
let answer = null;
let asked = [];
gemini.generateJson = async (request) => {
  asked.push(request);
  if (answer instanceof Error) throw answer;
  return { data: answer, usage: {}, ms: 1, model: 'fake' };
};

const OWNER = 111;

/** He sends a voice note of [duration] seconds. */
const speak = async (duration = 12) => {
  const messageId = nextMessageId++;
  await bot.handleUpdate({
    message: {
      chat: { id: OWNER, type: 'private' }, message_id: messageId, from: { first_name: 'Owner' },
      voice: { file_id: `voice-${messageId}`, duration, mime_type: 'audio/ogg', file_size: 20000 }
    }
  });
  return messageId;
};

const say = async (text) => {
  const messageId = nextMessageId++;
  await bot.handleUpdate({
    message: { chat: { id: OWNER, type: 'private' }, message_id: messageId, from: { first_name: 'Owner' }, text }
  });
  return messageId;
};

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
  await bot.handleUpdate({
    callback_query: {
      id: `q${Math.random()}`,
      data: button.callback_data,
      from: { first_name: 'Owner' },
      message: { chat: { id: OWNER }, message_id: messageId }
    }
  });
  return messageId;
}

const sent = () => outbox.filter((m) => m.kind === 'send');
const lastSent = () => sent().at(-1);
const hasButton = (label) => { try { findButton(label); return true; } catch { return false; } };

// ------------------------------------------------------------------- tests

test('Telegram: a trip typed as one message, read by AI', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  process.env.GEMINI_API_KEY = 'test-key';

  const user = await User.create({ name: 'Owner', email: 'ai@example.com', phone: '9999999999', password: 'secret1' });
  const userId = String(user._id);
  const type = await VehicleClassification.create({
    category: 'Passenger Carriers', type: 'Taxi', operationalCostPerKm: 8,
    savariPricing: { fixedRateFor5Km: 300, perKmRate: 25 }
  });
  const docs = {
    insuranceExpiry: new Date(2027, 5, 1), taxDate: new Date(2027, 5, 1),
    testDate: new Date(2027, 5, 1), pollutionDate: new Date(2027, 5, 1)
  };
  const taxi = await Vehicle.create({
    vehicleNumber: 'KL-07-AB-1234', shortName: 'P1', model: 'Etios', manufacturer: 'Toyota',
    classificationId: type._id, userId, ...docs
  });
  await Vehicle.create({
    vehicleNumber: 'KL-07-CD-5678', model: 'Jeep', manufacturer: 'Mahindra',
    classificationId: type._id, userId, ...docs
  });
  const raju = await Driver.create({ name: 'Raju', phone: '98765 43210', userId });
  const contract = await Contract.create({
    contractName: 'ABC School', rate: 1000, vehicleId: taxi._id, averageDistance: 20,
    contractEndDate: new Date(2027, 2, 31), contactPhone: '9447000000', userId
  });
  // Where the taxi's meter stood after its last trip.
  await Trip.create({
    tripType: 'savari', vehicleId: taxi._id, clientName: 'Earlier', driverId: raju._id,
    driverName: 'Raju', driverSalary: 100, tripRate: 400, ownerTakeHome: 300,
    startKm: 11900, endKm: 12000, distance: 100, tripDate: new Date(2026, 9, 1), userId
  });
  await TelegramLink.create({ userId, chatId: OWNER, name: 'Owner' });

  const today = startOfBusinessToday();
  const day = (offset) => {
    const d = new Date(today);
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  /** The candidates the model was shown on the last read, as the prompt lists them. */
  const shown = () => {
    const text = asked.at(-1).parts[0].text;
    const read = (heading) => text.split(`${heading}`)[1].split('\n\n')[0].trim().split('\n')
      .filter((l) => /^[vdc]\d+:/.test(l)).map((l) => ({ key: l.split(':')[0], text: l }));
    return { vehicles: read('VEHICLES'), drivers: read('DRIVERS:'), contracts: read('CONTRACTS:') };
  };
  const flowOf = async () => (await TelegramLink.findOne({ chatId: OWNER }).lean()).flow;
  const reset = async () => {
    await TelegramLink.updateOne({ chatId: OWNER }, { $set: { flow: null } });
    outbox = [];
    asked = [];
    downloads = [];
    download = Buffer.from('OggS fake voice note');
  };

  t.after(async () => {
    delete process.env.GEMINI_API_KEY;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  await t.test('everything in the message: straight to the summary, saved only on Save', async () => {
    await reset();
    // The model sees keys; find the taxi's and Raju's the way it would.
    answer = { isTrip: true };
    await say('probe 12345 67890');
    const lists = shown();
    const taxiKey = lists.vehicles.find((v) => v.text.includes('P1')).key;
    const rajuKey = lists.drivers.find((d) => d.text.includes('Raju')).key;
    assert.equal(lists.contracts.length, 1);
    assert.ok(!asked.at(-1).parts[0].text.includes('98765'), 'no driver phone sent');
    assert.ok(!asked.at(-1).parts[0].text.includes('9447000000'), 'no contract phone sent');

    await reset();
    answer = {
      isTrip: true, tripType: 'savari', vehicleKey: taxiKey, driverKey: rajuKey, date: day(-1),
      startKm: 12000, endKm: 12018, fromPlace: 'ആലുവ', toPlace: 'Airport', clientName: 'Suresh'
    };
    const typed = await say('ഇന്നലെ P1 ആലുവ to airport 12000 12018 Suresh രാജു');
    assert.equal(asked.length, 1);
    assert.match(sent()[0].text, /വായിക്കുന്നു/);
    assert.ok(hasButton('സേവ് ചെയ്യുക'), 'the summary, with Save');
    assert.equal(await Trip.countDocuments({ clientName: 'Suresh' }), 0, 'not saved before Save');
    const flow = await flowOf();
    assert.equal(flow.step, 'summary');
    assert.equal(flow.prefilled, undefined, 'back to a normal entry at the summary');
    assert.ok(flow.tidy.includes(typed), 'his message goes with the steps');

    await tap('സേവ് ചെയ്യുക');
    const trip = await Trip.findOne({ clientName: 'Suresh' }).lean();
    assert.equal(trip.tripType, 'savari');
    assert.equal(String(trip.vehicleId), String(taxi._id));
    assert.equal(String(trip.driverId), String(raju._id));
    assert.equal(trip.startKm, 12000);
    assert.equal(trip.endKm, 12018);
    assert.equal(trip.fromPlace, 'ആലുവ');
    assert.equal(trip.toPlace, 'Airport');
    assert.equal(trip.clientMobile, null);
    // 18 km on a 5 km / ₹300 base at ₹25 a km: the app's formula, not the model's.
    assert.equal(trip.tripRate, 625);
    assert.equal(trip.driverSalary, Math.round(625 * 0.25));
    assert.equal(trip.tripDate.getDate(), new Date(day(-1)).getDate());
    assert.equal(await flowOf(), null);
  });

  await t.test('only what is missing is asked: the driver, then the km', async () => {
    await reset();
    answer = { isTrip: true };
    await say('probe 12345 67890');
    const lists = shown();
    await reset();
    answer = {
      isTrip: true, tripType: 'savari', vehicleKey: lists.vehicles.find((v) => v.text.includes('P1')).key,
      date: day(0), fromPlace: 'Kochi', toPlace: 'Thrissur', clientName: 'Anu', clientMobile: '9447012345', fare: 2500
    };
    await say('innu P1 Kochi Thrissur Anu 9447012345 2500');
    assert.equal((await flowOf()).step, 'driver');
    await tap('Raju');
    // Date given, so the next question is the start km (last reading offered).
    assert.equal((await flowOf()).step, 'startKm');
    await tap('12,018');
    assert.equal((await flowOf()).step, 'endKm');
    await say('12100');
    assert.equal((await flowOf()).step, 'summary', 'places, passenger, phone and fare were given');
    await tap('സേവ് ചെയ്യുക');
    const trip = await Trip.findOne({ clientName: 'Anu' }).lean();
    assert.equal(trip.tripRate, 2500, 'the fare he said is kept');
    assert.equal(trip.clientMobile, '9447012345');
    assert.equal(trip.startKm, 12018);
    assert.equal(trip.endKm, 12100);
  });

  await t.test('a contract named without a vehicle: its own vehicle and rate', async () => {
    await reset();
    answer = { isTrip: true };
    await say('probe 12345 67890');
    const lists = shown();
    await reset();
    answer = {
      isTrip: true, contractKey: lists.contracts[0].key,
      driverKey: lists.drivers.find((d) => d.text.includes('Raju')).key,
      date: day(0), distanceKm: 20, fromPlace: 'School', toPlace: 'Home'
    };
    await say('ABC school 20 km raju');
    assert.equal((await flowOf()).step, 'summary');
    await tap('സേവ് ചെയ്യുക');
    const trip = await Trip.findOne({ contractId: contract._id }).lean();
    assert.equal(trip.tripType, 'contract');
    assert.equal(String(trip.vehicleId), String(taxi._id));
    assert.equal(trip.tripRate, 1000);
    assert.equal(trip.clientName, 'ABC School');
    // The distance from where the meter last stood (12,100).
    assert.equal(trip.startKm, 12100);
    assert.equal(trip.endKm, 12120);
  });

  await t.test('a made-up key is ignored and the vehicle is asked', async () => {
    await reset();
    answer = { isTrip: true, tripType: 'savari', vehicleKey: 'v99', driverKey: 'nope' };
    await say('savari 45 km somewhere');
    assert.equal((await flowOf()).step, 'vehicle');
    assert.equal((await flowOf()).data.vehicleId, undefined);
  });

  await t.test('not a trip: the greeting and menu, as before', async () => {
    await reset();
    answer = { isTrip: false };
    await say('nale varamo ennu chodichu');
    assert.equal(asked.length, 1);
    assert.match(lastSent().text, /\S/);
    assert.ok(hasButton('ട്രിപ്പ് ചേർക്കുക'), 'the menu');
    assert.equal(await flowOf(), null);
  });

  await t.test('the model failing: told so, and the menu', async () => {
    await reset();
    answer = new gemini.AiError('quota', 'Gemini 429', 429);
    await say('P1 45230 45410 airport');
    assert.ok(outbox.some((m) => m.kind === 'edit' && /വായിക്കാൻ പറ്റിയില്ല/.test(m.text)));
    assert.ok(hasButton('ട്രിപ്പ് ചേർക്കുക'));
    assert.equal(await flowOf(), null);
  });

  await t.test('short words, "hi" and commands never reach the model', async () => {
    await reset();
    answer = { isTrip: true };
    await say('ok');
    await say('hi');
    await say('/whatever 12345');
    assert.equal(asked.length, 0);
  });

  await t.test('switched off without a key: never asked', async () => {
    await reset();
    delete process.env.GEMINI_API_KEY;
    await say('P1 45230 45410 airport Raju');
    assert.equal(asked.length, 0);
    assert.ok(hasButton('ട്രിപ്പ് ചേർക്കുക'));
    process.env.GEMINI_API_KEY = 'test-key';
  });

  await t.test('a fare and paid salary he stated survive the questions asked after them', async () => {
    await reset();
    answer = { isTrip: true };
    await say('probe 12345 67890');
    const lists = shown();
    await reset();
    // No customer name read, so the name and phone are asked: the fare he
    // gave must not be replaced by the one worked out from the km.
    answer = {
      isTrip: true, tripType: 'savari', vehicleKey: lists.vehicles.find((v) => v.text.includes('P1')).key,
      driverKey: lists.drivers.find((d) => d.text.includes('Raju')).key, date: day(0),
      startKm: 13000, endKm: 13025, fromPlace: 'Garage', toPlace: 'Pathanamthitta',
      fare: 1800, driverSalary: 400, driverSalaryPaid: true
    };
    await say('ഇന്നു പത്തനംതിട്ട വരെ ... ₹1800 ഓട്ടക്കൂലി വാങ്ങി, ₹400 ശമ്പളം കൊടുത്തു');
    assert.equal((await flowOf()).step, 'clientName');
    await say('Pradeep');
    assert.equal((await flowOf()).step, 'clientPhone');
    await say('ഇല്ല');
    const flow = await flowOf();
    assert.equal(flow.step, 'summary');
    assert.equal(flow.data.fare, 1800);
    await tap('സേവ് ചെയ്യുക');
    const trip = await Trip.findOne({ clientName: 'Pradeep' }).lean();
    assert.equal(trip.tripRate, 1800, 'his fare, not the km fare (25 km would be ₹800)');
    assert.equal(trip.driverSalary, 400);
    assert.equal(trip.isDriverSalaryManual, true);
    assert.equal(trip.driverSalaryPaid, true, 'paid, so the 7 PM salary message leaves it out');
  });

  // ------------------------------------------------------------ voice notes

  await t.test('a voice note: heard, shown, and on to the summary; saved only on Save', async () => {
    await reset();
    answer = { isTrip: true };
    await say('probe 12345 67890');
    const lists = shown();
    await reset();
    answer = {
      transcript: 'ഇന്ന് പി വൺ കലൂർ മുതൽ വൈറ്റില വരെ 13100 13120 രാജു ഓടിച്ചു മീര 500 രൂപ',
      isTrip: true, tripType: 'savari', vehicleKey: lists.vehicles.find((v) => v.text.includes('P1')).key,
      driverKey: lists.drivers.find((d) => d.text.includes('Raju')).key, date: day(0),
      startKm: 13100, endKm: 13120, fromPlace: 'കലൂർ', toPlace: 'വൈറ്റില', clientName: 'മീര', fare: 500
    };
    const spoken = await speak();
    assert.deepEqual(downloads.map((d) => d.fileId), [`voice-${spoken}`]);
    assert.ok(downloads[0].options.maxBytes <= 2 * 1024 * 1024, 'a size cap on the download');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].feature, 'trip-voice');
    assert.deepEqual(asked[0].parts[1], {
      inlineData: { mimeType: 'audio/ogg', data: Buffer.from('OggS fake voice note').toString('base64') }
    });
    assert.match(sent()[0].text, /കേൾക്കുന്നു/);
    const shownHeard = outbox.find((m) => m.kind === 'edit' && m.messageId === sent()[0].message_id);
    assert.match(shownHeard.text, /^🎤 കേട്ടത്: “ഇന്ന് പി വൺ കലൂർ .* 500 രൂപ”/, 'what was heard, first');
    const flow = await flowOf();
    assert.equal(flow.step, 'summary');
    assert.ok(flow.tidy.includes(spoken), 'his voice note goes with the steps');
    assert.equal(await Trip.countDocuments({ clientName: 'മീര' }), 0, 'not saved before Save');
    await tap('സേവ് ചെയ്യുക');
    const trip = await Trip.findOne({ clientName: 'മീര' }).lean();
    assert.equal(trip.tripRate, 500);
    assert.equal(trip.startKm, 13100);
    assert.equal(trip.toPlace, 'വൈറ്റില');
  });

  await t.test('a voice note over 2 minutes: told to shorten it, never downloaded', async () => {
    await reset();
    answer = { isTrip: true };
    await speak(121);
    assert.equal(downloads.length, 0);
    assert.equal(asked.length, 0);
    assert.match(lastSent().text, /2 മിനിറ്റിൽ കൂടരുത്/);
    assert.equal(await flowOf(), null);
  });

  await t.test('a voice note while a step waits for an answer: told to type, the entry kept', async () => {
    await reset();
    answer = { isTrip: true, tripType: 'savari', date: day(0), clientName: 'Biju', fare: 900 };
    await say('innu Biju 900 rupees savari');
    assert.equal((await flowOf()).step, 'vehicle');
    asked = [];
    await speak();
    assert.equal(downloads.length, 0, 'not read');
    assert.equal(asked.length, 0);
    assert.match(lastSent().text, /ടൈപ്പ് ചെയ്ത് മറുപടി/);
    const flow = await flowOf();
    assert.equal(flow.step, 'vehicle', 'the entry goes on');
    assert.equal(flow.data.clientName, 'Biju');
  });

  await t.test('a voice note with no trip in it: what was heard, then the menu', async () => {
    await reset();
    // Escaped: what he says is shown back inside Telegram HTML.
    answer = { transcript: 'നാളെ <രാവിലെ> വരാമോ & പറയണേ', isTrip: false };
    await speak();
    const edit = outbox.find((m) => m.kind === 'edit');
    assert.match(edit.text, /കേട്ടത്: “നാളെ &lt;രാവിലെ&gt; വരാമോ &amp; പറയണേ”/);
    assert.match(edit.text, /ട്രിപ്പ് കണ്ടില്ല/);
    assert.ok(hasButton('ട്രിപ്പ് ചേർക്കുക'), 'the menu');
    assert.equal(await flowOf(), null);
  });

  await t.test('a voice note that cannot be downloaded or read: told so, and the menu', async () => {
    await reset();
    download = new api.TelegramError('getFile', 502, 'Bad Gateway');
    answer = { isTrip: true };
    await speak();
    assert.equal(asked.length, 0, 'nothing to read');
    assert.ok(outbox.some((m) => m.kind === 'edit' && /കേൾക്കാൻ പറ്റിയില്ല/.test(m.text)));
    assert.ok(hasButton('ട്രിപ്പ് ചേർക്കുക'));

    await reset();
    answer = new gemini.AiError('overloaded', 'Gemini 503', 503);
    await speak();
    assert.ok(outbox.some((m) => m.kind === 'edit' && /കേൾക്കാൻ പറ്റിയില്ല/.test(m.text)));
    assert.ok(hasButton('ട്രിപ്പ് ചേർക്കുക'));
    assert.equal(await flowOf(), null);
  });

  await t.test('a voice note with AI switched off: as before, never downloaded', async () => {
    await reset();
    delete process.env.GEMINI_API_KEY;
    answer = { isTrip: true };
    await speak();
    assert.equal(downloads.length, 0);
    assert.equal(asked.length, 0);
    assert.ok(hasButton('ട്രിപ്പ് ചേർക്കുക'));
    process.env.GEMINI_API_KEY = 'test-key';
  });

  await t.test('every message was valid Telegram HTML', () => {
    assert.deepEqual(htmlErrors, []);
  });
});
