// A vehicle's short name ("P1"): the owner's own name for it, shown before
// the number in the app and the bot, never on a client's bill.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { toShortKey, tidyShortName, vehicleLabel } = require('../utils/vehicleName');
const fmt = require('../services/telegram/format');
const ef = require('../services/telegram/entryFormat');

test('short names are tidied and compared loosely', () => {
  assert.equal(tidyShortName('  p1 '), 'P1');
  assert.equal(tidyShortName('p   1'), 'P 1');
  assert.equal(tidyShortName('   '), null);
  assert.equal(tidyShortName(null), null);
  assert.equal(toShortKey('P 1'), toShortKey('p-1'));
  assert.notEqual(toShortKey('P1'), toShortKey('P10'));
  assert.equal(tidyShortName('വെള്ള'), 'വെള്ള', 'Malayalam names are kept');
});

test('labels lead with the short name; without one nothing changes', () => {
  assert.equal(vehicleLabel({ vehicleNumber: 'KL 07 B 1003', shortName: 'P1' }), 'P1 · KL 07 B 1003');
  assert.equal(vehicleLabel({ vehicleNumber: 'KL 07 B 1003', shortName: null }), 'KL 07 B 1003');
  assert.equal(vehicleLabel({ vehicleNumber: 'KL 07 B 1003' }), 'KL 07 B 1003');

  // Bot choice buttons: the short name replaces the model.
  assert.equal(ef.vehicleLabel({ vehicleNumber: 'KL 07 B 1003', shortName: 'P1', model: 'Etios' }), 'P1 · KL 07 B 1003');
  assert.equal(ef.vehicleLabel({ vehicleNumber: 'KL 07 B 1003', model: 'Etios' }), 'KL 07 B 1003 · Etios');
});

test('documents message and buttons use the short name', () => {
  const today = new Date(2026, 11, 18);
  const soon = new Date(2026, 11, 25);
  const due = fmt.documentsDue([
    { _id: 'a'.repeat(24), vehicleNumber: 'KL 07 B 1003', shortName: 'P1', insuranceExpiry: soon },
    { _id: 'b'.repeat(24), vehicleNumber: 'KL 07 C 2004', insuranceExpiry: soon },
  ], today);
  const buttons = fmt.documentsKeyboard(due).inline_keyboard.flat().map((b) => b.text);
  assert.ok(buttons.some((t) => t.includes('P1 (1)')), buttons.join(' | '));
  assert.ok(buttons.some((t) => t.includes('…2004 (1)')), 'no short name: the plate tail, as before');
  const text = fmt.documentsMessage(due);
  assert.match(text, /P1 · KL 07 B 1003<\/b>-ന്റെ/);
  assert.match(text, /<b>KL 07 C 2004<\/b>-ന്റെ/);
});

// ------------------------------------------------------------- over HTTP

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-shortname$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-security-tests-only';

test('HTTP: vehicle short names', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const User = require('../models/User');
  const Vehicle = require('../models/Vehicle');
  const VehicleClassification = require('../models/VehicleClassification');
  await Vehicle.init();

  const server = createApp({ log: false }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  async function call(method, path, { token, body } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: response.status, json, text };
  }

  await User.create({ name: 'Owner A', email: 'a@test.local', phone: '9000000001', password: 'secret-a1' });
  await User.create({ name: 'Owner B', email: 'b@test.local', phone: '9000000002', password: 'secret-b1' });
  const A = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@test.local', password: 'secret-a1' } })).json.token;
  const B = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'b@test.local', password: 'secret-b1' } })).json.token;

  const cls = await VehicleClassification.create({
    category: 'Passenger Carriers', type: 'Taxi', operationalCostPerKm: 5,
    savariPricing: { fixedRateFor5Km: 200, perKmRate: 20 },
  });
  const vehicleBody = (no, extra = {}) => ({
    vehicleNumber: no, model: 'Etios', manufacturer: 'Toyota',
    insuranceExpiry: '2027-01-10T00:00:00.000', taxDate: '2027-02-10T00:00:00.000',
    testDate: '2027-03-10T00:00:00.000', pollutionDate: '2027-04-10T00:00:00.000',
    classificationId: String(cls._id), ...extra,
  });

  const p1 = await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB1234', { shortName: ' p1 ' }) });
  assert.equal(p1.status, 201, p1.text);
  assert.equal(p1.json.shortName, 'P1', 'stored in capitals, trimmed');

  // Vehicles without one never clash with each other (old data has none).
  const plain1 = await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB2000') });
  const plain2 = await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB3000', { shortName: '' }) });
  assert.equal(plain1.status, 201, plain1.text);
  assert.equal(plain2.status, 201, plain2.text);
  assert.equal(plain1.json.shortName, null);
  assert.equal(plain2.json.shortName, null);

  await t.test('the same short name twice for one owner is refused, in Malayalam', async () => {
    const again = await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB4000', { shortName: 'P 1' }) });
    assert.equal(again.status, 409, again.text);
    assert.equal(again.json.field, 'shortName');
    assert.match(again.json.message, /ചുരുക്കപ്പേര്/);
    const onEdit = await call('PUT', `/api/vehicles/${plain1.json._id}`, { token: A, body: vehicleBody('KL07AB2000', { shortName: 'p1' }) });
    assert.equal(onEdit.status, 409, onEdit.text);
    assert.equal(onEdit.json.field, 'shortName');
  });

  await t.test('another owner may use the same short name', async () => {
    const other = await call('POST', '/api/vehicles', { token: B, body: vehicleBody('KL07CD5678', { shortName: 'P1' }) });
    assert.equal(other.status, 201, other.text);
  });

  await t.test('base km: kept with the base fare, cleared by 0, refused outside 1 to 100', async () => {
    const made = await call('POST', '/api/vehicles', { token: A,
      body: vehicleBody('KL07AB7000', { fixedRateFor5Km: 800, perKmRate: 35, baseKm: 10 }) });
    assert.equal(made.status, 201, made.text);
    assert.equal(made.json.baseKm, 10);
    const id = made.json._id;
    for (const bad of [0.5, 101, -3, 'ten']) {
      const refused = await call('PUT', `/api/vehicles/${id}`, { token: A, body: vehicleBody('KL07AB7000', { baseKm: bad }) });
      assert.equal(refused.status, 400, `baseKm ${bad}`);
    }
    assert.equal((await Vehicle.findById(id).lean()).baseKm, 10, 'a refused save changes nothing');
    const cleared = await call('PUT', `/api/vehicles/${id}`, { token: A, body: vehicleBody('KL07AB7000', { baseKm: 0 }) });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal((await Vehicle.findById(id).lean()).baseKm, null);
    const older = await call('PUT', `/api/vehicles/${id}`, { token: A, body: vehicleBody('KL07AB7000', { baseKm: 12 }) });
    assert.equal(older.status, 200);
    const noKey = await call('PUT', `/api/vehicles/${id}`, { token: A, body: vehicleBody('KL07AB7000') });
    assert.equal(noKey.status, 200);
    assert.equal((await Vehicle.findById(id).lean()).baseKm, 12, 'an app build without base km keeps it');
  });

  await t.test('too long is refused', async () => {
    const long = await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB5000', { shortName: 'P'.repeat(11) }) });
    assert.equal(long.status, 400, long.text);
    assert.equal(long.json.field, 'shortName');
  });

  await t.test('an app build without short names cannot wipe one by saving', async () => {
    const old = await call('PUT', `/api/vehicles/${p1.json._id}`, { token: A, body: vehicleBody('KL07AB1234', { model: 'Etios Liva' }) });
    assert.equal(old.status, 200, old.text);
    assert.equal(old.json.shortName, 'P1');
    assert.equal(old.json.model, 'Etios Liva');
  });

  await t.test('renaming and clearing work, and a cleared name is free again', async () => {
    const renamed = await call('PUT', `/api/vehicles/${plain1.json._id}`, { token: A, body: vehicleBody('KL07AB2000', { shortName: 'p2' }) });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(renamed.json.shortName, 'P2');
    const cleared = await call('PUT', `/api/vehicles/${plain1.json._id}`, { token: A, body: vehicleBody('KL07AB2000', { shortName: '' }) });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.json.shortName, null);
    const reused = await call('PUT', `/api/vehicles/${plain2.json._id}`, { token: A, body: vehicleBody('KL07AB3000', { shortName: 'P2' }) });
    assert.equal(reused.status, 200, reused.text);
    assert.equal(reused.json.shortName, 'P2');
  });

  await t.test('trip and expense lists carry it, and search finds "p1"', async () => {
    const trip = await call('POST', '/api/trips', { token: A, body: {
      id: '', tripType: 'savari', vehicleId: p1.json._id, clientName: 'Fathima', driverName: 'Raju',
      driverSalary: 300, driverSalaryPaid: false, isDriverSalaryManual: false,
      tripRate: 900, ownerTakeHome: 600, tripDate: '2026-12-10T00:00:00.000',
      userId: 'x', createdAt: new Date().toISOString(), startKm: 100, endKm: 140,
      fromPlace: 'Aluva', toPlace: 'Kaloor',
    } });
    assert.equal(trip.status, 201, trip.text);
    assert.equal(trip.json.vehicleId.shortName, 'P1', 'the saved trip comes back with it');

    const list = await call('GET', '/api/trips?month=12&year=2026', { token: A });
    assert.equal(list.status, 200, list.text);
    assert.equal(list.json.trips[0].vehicleId.shortName, 'P1');

    const search = await call('GET', '/api/trips?q=p1', { token: A });
    assert.equal(search.status, 200, search.text);
    assert.equal(search.json.trips.length, 1, 'found by its short name');

    const expense = await call('POST', '/api/expenses', { token: A, body: {
      category: 'maintenance', amount: 500, expenseDate: '2026-12-11T00:00:00.000', vehicleId: p1.json._id,
    } });
    assert.ok([200, 201].includes(expense.status), expense.text);
    const expenses = await call('GET', '/api/expenses?q=P1', { token: A });
    assert.equal(expenses.status, 200, expenses.text);
    assert.equal(expenses.json.expenses.length, 1);
    assert.equal(expenses.json.expenses[0].vehicleId.shortName, 'P1');
  });
});
