// RC lookup end to end against a real MongoDB, API Sathi faked: the app's
// two endpoints (add-vehicle form, refresh a saved vehicle) and Telegram's
// button. Checks: dates only move forward, the sandbox never saves, every
// lookup is logged with its call id and no owner details, the daily cap,
// and each failure's message.
//
// Runs only when TEST_MONGODB_URI is set; uses its own database (the name
// plus "-rc"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-rc$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-rc-tests-only';
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_BOT_USERNAME = 'yathrarekha_test_bot';

const telegramApi = require('../services/telegram/api');
const { checkTelegramHtml } = require('./telegramHtml');

let outbox = [];
let nextMessageId = 1;
const htmlErrors = [];
const checkHtml = (text) => {
  try { checkTelegramHtml(text); } catch (error) { htmlErrors.push(error.message); }
};
telegramApi.sendMessage = async (chatId, text, extra = {}) => {
  checkHtml(text);
  const message = { kind: 'send', chatId, text, extra, message_id: nextMessageId++ };
  outbox.push(message);
  return message;
};
telegramApi.editMessageText = async (chatId, messageId, text, extra = {}) => {
  checkHtml(text);
  outbox.push({ kind: 'edit', chatId, messageId, text, extra });
};
telegramApi.answerCallbackQuery = async (id, text) => outbox.push({ kind: 'answer', id, text });

// ------------------------------------------------------------ fake API Sathi

/** What API Sathi answers next: { status, body }. */
let rcAnswer = { status: 200, body: {} };
const rcCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://apisathi.in/')) {
    rcCalls.push(JSON.parse(init.body));
    return new Response(JSON.stringify(rcAnswer.body), {
      status: rcAnswer.status,
      headers: { 'content-type': 'application/json', 'x-call-id': `call-${rcCalls.length}` }
    });
  }
  return realFetch(url, init);
};

const live = (body) => ({ status: 200, body: { verified: true, result_code: 101, ...body } });

test('RC lookup', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const bot = require('../services/telegram/bot');
  const User = require('../models/User');
  const Vehicle = require('../models/Vehicle');
  const RcLookup = require('../models/RcLookup');
  const TelegramLink = require('../models/TelegramLink');
  const rc = require('../services/rcLookup');

  const server = createApp({ log: false }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const savedKey = process.env.API_SATHI_KEY;
  t.after(async () => {
    process.env.API_SATHI_KEY = savedKey;
    globalThis.fetch = realFetch;
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    assert.deepEqual(htmlErrors, [], 'every message is valid Telegram HTML');
  });
  process.env.API_SATHI_KEY = 'live_test_key_for_tests';

  async function call(method, path, { token, body } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: response.status, json, text };
  }

  await User.create({ name: 'A', email: 'a@rc.local', phone: '9200000001', password: 'secret-a1' });
  await User.create({ name: 'B', email: 'b@rc.local', phone: '9200000002', password: 'secret-b1' });
  const A = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@rc.local', password: 'secret-a1' } })).json;
  const B = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'b@rc.local', password: 'secret-b1' } })).json;

  const jeep = await Vehicle.create({
    vehicleNumber: 'KL 03 Q 5708', model: 'Jeep', manufacturer: 'Mahindra',
    insuranceExpiry: new Date(2026, 7, 20), taxDate: new Date(2027, 2, 31),
    testDate: new Date(2027, 0, 1), pollutionDate: new Date(2026, 5, 1),
    classificationId: new mongoose.Types.ObjectId(), userId: A.user.id
  });

  await t.test('the form: the RC\'s details, nothing saved, no owner details', async () => {
    rcAnswer = live({
      rc_number: 'KL07AB1234', maker_model: 'MAHINDRA BOLERO', owner_name: 'SOME OWNER',
      insurance_upto: '2027-01-15', fitness_upto: '2028-03-01', vehicle_class: 'LMV', fuel_type: 'DIESEL',
      registration_date: '2015-06-01'
    });
    const r = await call('POST', '/api/vehicles/rc-lookup', { token: A.token, body: { rcNumber: 'kl 07 ab-1234' } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(rcCalls.at(-1), { rc_number: 'KL07AB1234' });
    assert.equal(r.json.model, 'MAHINDRA BOLERO');
    assert.deepEqual(r.json.dates, {
      insuranceExpiry: '2027-01-15', taxDate: null, testDate: '2028-03-01', pollutionDate: null
    });
    assert.equal(r.json.sandbox, false);
    assert.equal(r.json.callId, 'call-1');
    assert.ok(!r.text.includes('SOME OWNER'), 'the owner\'s name is not passed on');

    const log = await RcLookup.findOne({ callId: 'call-1' }).lean();
    assert.equal(log.outcome, 'found');
    assert.equal(log.source, 'form');
    assert.deepEqual(log.datesFound.sort(), ['insuranceExpiry', 'testDate']);
    assert.ok(!JSON.stringify(log).includes('SOME OWNER'));
  });

  await t.test('a number that can\'t be an RC: refused before paying', async () => {
    const before = rcCalls.length;
    const r = await call('POST', '/api/vehicles/rc-lookup', { token: A.token, body: { rcNumber: 'hello' } });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'INVALID_NUMBER');
    assert.equal(rcCalls.length, before);
  });

  await t.test('no record (charged, verified:false): said so, logged', async () => {
    rcAnswer = { status: 200, body: { verified: false, result_code: 103, message: 'No record found' } };
    const r = await call('POST', '/api/vehicles/rc-lookup', { token: A.token, body: { rcNumber: 'KL07ZZ9999' } });
    assert.equal(r.status, 422);
    assert.equal(r.json.code, 'NOT_FOUND');
    assert.match(r.json.message, /RC രേഖ കണ്ടെത്തിയില്ല/);
    assert.ok(r.json.callId);
    assert.equal((await RcLookup.findOne({ callId: r.json.callId }).lean()).outcome, 'notFound');
  });

  await t.test('wallet empty: a recharge message, the call id kept', async () => {
    rcAnswer = { status: 402, body: { error: { code: 'INSUFFICIENT_BALANCE', message: 'Recharge', call_id: 'c-402' } } };
    const r = await call('POST', '/api/vehicles/rc-lookup', { token: A.token, body: { rcNumber: 'KL07AB1234' } });
    assert.equal(r.status, 422, 'a 4xx, so the app shows the message');
    assert.equal(r.json.code, 'WALLET_EMPTY');
    assert.match(r.json.message, /റീചാർജ്/);
    assert.equal(r.json.callId, 'c-402');
    assert.equal((await RcLookup.findOne({ callId: 'c-402' }).lean()).outcome, 'INSUFFICIENT_BALANCE');
  });

  await t.test('rejected input (422): told to check the number', async () => {
    rcAnswer = { status: 422, body: { error: { code: 'INVALID_INPUT', message: 'bad' } } };
    const r = await call('POST', '/api/vehicles/rc-lookup', { token: A.token, body: { rcNumber: 'KL07AB1234' } });
    assert.equal(r.status, 422);
    assert.equal(r.json.code, 'INVALID');
  });

  await t.test('refresh: newer dates saved, older ones kept, missing ones said', async () => {
    rcAnswer = live({
      insurance_upto: '20-08-2027', // renewed
      tax_upto: '2027-03-31', // same
      fitness_upto: '2026-01-01' // VAHAN behind
    });
    const r = await call('POST', `/api/vehicles/${jeep._id}/rc-refresh`, { token: A.token });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(rcCalls.at(-1), { rc_number: 'KL03Q5708' });
    assert.equal(r.json.applied, true);
    assert.deepEqual(r.json.changes, [{ field: 'insuranceExpiry', from: '2026-08-20', to: '2027-08-20' }]);
    assert.deepEqual(r.json.same, ['taxDate']);
    assert.deepEqual(r.json.older, [{ field: 'testDate', saved: '2027-01-01', fetched: '2026-01-01' }]);
    assert.deepEqual(r.json.missing, ['pollutionDate']);

    const saved = await Vehicle.findById(jeep._id).setOptions({ excludeClassification: true }).lean();
    assert.equal(saved.insuranceExpiry.getTime(), new Date(2027, 7, 20).getTime());
    assert.equal(saved.testDate.getTime(), new Date(2027, 0, 1).getTime(), 'never moved back');
    assert.equal(saved.pollutionDate.getTime(), new Date(2026, 5, 1).getTime());
  });

  await t.test('another owner\'s vehicle: not found, nothing looked up', async () => {
    const before = rcCalls.length;
    const r = await call('POST', `/api/vehicles/${jeep._id}/rc-refresh`, { token: B.token });
    assert.equal(r.status, 422);
    assert.equal(r.json.code, 'NO_VEHICLE');
    assert.equal(rcCalls.length, before);
  });

  await t.test('a test_ key: the sandbox\'s fake record is shown, never saved', async () => {
    process.env.API_SATHI_KEY = 'test_sandbox_key';
    rcAnswer = { status: 200, body: { result_code: 0, insurance_upto: '2030-01-01', model: 'SAMPLE MODEL' } };
    const r = await call('POST', `/api/vehicles/${jeep._id}/rc-refresh`, { token: A.token });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.sandbox, true);
    assert.equal(r.json.applied, false);
    assert.equal(r.json.changes.length, 1, 'shown');
    const saved = await Vehicle.findById(jeep._id).setOptions({ excludeClassification: true }).lean();
    assert.equal(saved.insuranceExpiry.getTime(), new Date(2027, 7, 20).getTime(), 'not saved');
    process.env.API_SATHI_KEY = 'live_test_key_for_tests';
  });

  await t.test('Telegram: the morning list offers it; asks first; then saves and says what changed', async () => {
    await TelegramLink.create({ userId: A.user.id, chatId: 111, name: 'Owner' });
    const keyboard = require('../services/telegram/format').renewKeyboard(
      [{ vehicleId: String(jeep._id), vehicleNumber: 'KL 03 Q 5708', field: 'pollutionDate', label: 'പൊള്യൂഷൻ' }],
      { rcLookup: true }
    );
    const rcButton = keyboard.inline_keyboard.flat().find((b) => b.callback_data.startsWith('rc:'));
    assert.equal(rcButton.callback_data, `rc:${jeep._id}`);

    const press = (data, messageId) => bot.handleUpdate({
      callback_query: { id: `q${Math.random()}`, data, from: { first_name: 'Owner' }, message: { chat: { id: 111 }, message_id: messageId } }
    });
    outbox = [];
    await press(`rc:${jeep._id}`, 1);
    const ask = outbox.find((m) => m.kind === 'send');
    assert.match(ask.text, /RC-ൽ \(VAHAN\) നിന്ന് തീയതികൾ എടുക്കട്ടെ/);
    assert.match(ask.text, /₹4/);
    const yes = ask.extra.reply_markup.inline_keyboard[0][0].callback_data;
    assert.equal(yes, `rcy:${jeep._id}`);

    rcAnswer = live({ insurance_upto: '2027-08-20', pucc_upto: '2027-06-01' });
    outbox = [];
    await press(yes, ask.message_id);
    const result = outbox.filter((m) => m.kind === 'edit').at(-1).text;
    assert.match(result, /✅ പൊള്യൂഷൻ: 01\/06\/2026 → <b>01\/06\/2027<\/b>/);
    assert.match(result, /➖ ഇൻഷുറൻസ്: മാറ്റമില്ല/);
    assert.match(result, /❔ ടാക്സ്: RC-ൽ ഇല്ല/);
    assert.equal(outbox.find((m) => m.kind === 'answer').text, 'പുതുക്കി 👍');
    const saved = await Vehicle.findById(jeep._id).setOptions({ excludeClassification: true }).lean();
    assert.equal(saved.pollutionDate.getTime(), new Date(2027, 5, 1).getTime());

    // A second tap on the same "yes": not paid for twice.
    const before = rcCalls.length;
    outbox = [];
    await press(yes, ask.message_id);
    assert.equal(rcCalls.length, before);
    assert.match(outbox.find((m) => m.kind === 'answer').text, /ഇപ്പോൾ നോക്കിയതേയുള്ളൂ/);
  });

  await t.test(`at most ${rc.DAILY_LIMIT} lookups a day per user`, async () => {
    const used = await RcLookup.countDocuments({ userId: A.user.id });
    await RcLookup.insertMany(Array.from({ length: rc.DAILY_LIMIT - used }, () => ({
      userId: A.user.id, rcNumber: 'KL07AB1234', source: 'form', outcome: 'found'
    })));
    const before = rcCalls.length;
    const r = await call('POST', '/api/vehicles/rc-lookup', { token: A.token, body: { rcNumber: 'KL07AB1234' } });
    assert.equal(r.status, 429);
    assert.equal(r.json.code, 'DAILY_LIMIT');
    assert.equal(rcCalls.length, before);
    // Another user is not affected.
    rcAnswer = live({ insurance_upto: '2027-01-15' });
    assert.equal((await call('POST', '/api/vehicles/rc-lookup', { token: B.token, body: { rcNumber: 'KL07AB1234' } })).status, 200);
  });

  await t.test('not set up: says so, no call', async () => {
    delete process.env.API_SATHI_KEY;
    const r = await call('POST', '/api/vehicles/rc-lookup', { token: B.token, body: { rcNumber: 'KL07AB1234' } });
    assert.equal(r.status, 422);
    assert.equal(r.json.code, 'NOT_CONFIGURED');
    process.env.API_SATHI_KEY = 'live_test_key_for_tests';
  });

  await t.test('signed out: refused', async () => {
    assert.equal((await call('POST', '/api/vehicles/rc-lookup', { body: { rcNumber: 'KL07AB1234' } })).status, 401);
  });
});
