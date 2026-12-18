// GET /api/vehicles/:id/month: one vehicle's month for its page in the app,
// the dashboard's figures for that vehicle alone plus its km and fuel.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-vehiclemonth$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-security-tests-only';

test('HTTP: a vehicle\'s month', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const User = require('../models/User');
  const Vehicle = require('../models/Vehicle');
  const Trip = require('../models/Trip');
  const Expense = require('../models/Expense');
  const VehicleClassification = require('../models/VehicleClassification');
  const { buildDashboard } = require('../services/businessSummary');
  const { vehicleMonth } = require('../services/vehicleReport');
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

  const ownerA = await User.create({ name: 'Owner A', email: 'a@test.local', phone: '9000000001', password: 'secret-a1' });
  await User.create({ name: 'Owner B', email: 'b@test.local', phone: '9000000002', password: 'secret-b1' });
  const A = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@test.local', password: 'secret-a1' } })).json.token;
  const B = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'b@test.local', password: 'secret-b1' } })).json.token;
  const userId = String(ownerA._id);

  const cls = await VehicleClassification.create({
    category: 'Passenger Carriers', type: 'Taxi', operationalCostPerKm: 5,
    savariPricing: { fixedRateFor5Km: 200, perKmRate: 20 },
  });
  const vehicleBody = (no) => ({
    vehicleNumber: no, model: 'Etios', manufacturer: 'Toyota',
    insuranceExpiry: '2027-01-10T00:00:00.000', taxDate: '2027-02-10T00:00:00.000',
    testDate: '2027-03-10T00:00:00.000', pollutionDate: '2027-04-10T00:00:00.000',
    classificationId: String(cls._id),
  });
  const p1 = (await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB1234') })).json;
  const p2 = (await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB2000') })).json;
  const id1 = new mongoose.Types.ObjectId(p1._id);
  const id2 = new mongoose.Types.ObjectId(p2._id);

  // November 2026: P1 has a contract trip, a savari trip, fuel and a repair;
  // P2 has a trip and fuel; the business has an accountant's fee.
  const day = (d) => new Date(2026, 10, d, 9, 0, 0);
  const trip = (vehicleId, d, tripType, tripRate, driverSalary, startKm, endKm) => ({
    userId, vehicleId, tripType, tripDate: day(d), tripRate, driverSalary,
    startKm, endKm, distance: endKm - startKm, createdAt: day(d), updatedAt: day(d),
  });
  await Trip.collection.insertMany([
    trip(id1, 3, 'contract', 3000, 500, 10000, 10200),
    trip(id1, 12, 'savari', 1500, 300, 10250, 10400),
    trip(id2, 5, 'savari', 900, 200, 5000, 5080),
    // October and December: not November's.
    trip(id1, 31 + 1, 'savari', 700, 100, 10400, 10450),
    { ...trip(id1, 1, 'savari', 400, 50, 9900, 9950), tripDate: new Date(2026, 9, 31, 9) },
  ]);
  const expense = (vehicleId, d, category, amount, extra = {}) => ({
    userId, vehicleId, category, amount, expenseDate: day(d), createdAt: day(d), updatedAt: day(d), ...extra,
  });
  await Expense.collection.insertMany([
    expense(id1, 4, 'fuel', 2000, { quantity: 20 }),
    expense(id1, 15, 'maintenance', 800),
    expense(id2, 6, 'fuel', 600, { quantity: 6 }),
    expense(undefined, 10, 'other', 1000),
  ]);

  await t.test('takings, driver pay and costs are the vehicle\'s alone', async () => {
    const r = await call('GET', `/api/vehicles/${p1._id}/month?year=2026&month=11`, { token: A });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.year, 2026);
    assert.equal(r.json.month, 11);
    assert.equal(r.json.isCurrent, false);
    const s = r.json.totals;
    assert.equal(s.tripCount, 2);
    assert.equal(s.contractTripCount, 1);
    assert.equal(s.contractRevenue, 3000);
    assert.equal(s.savariTripCount, 1);
    assert.equal(s.savariRevenue, 1500);
    assert.equal(s.revenue, 4500);
    assert.equal(s.driverSalary, 800);
    assert.equal(s.distance, 350);
    assert.equal(s.otherExpense, 2800);
    assert.equal(s.otherExpenseCount, 2);
    assert.deepEqual(s.expenseByCategory, [
      { category: 'fuel', amount: 2000, count: 1 },
      { category: 'maintenance', amount: 800, count: 1 },
    ]);
    assert.equal(s.totalExpense, 3600);
    assert.equal(s.profit, 900);
  });

  await t.test('the same figures as the dashboard and the Telegram report', async () => {
    const [one, two, dashboard, report] = await Promise.all([
      call('GET', `/api/vehicles/${p1._id}/month?year=2026&month=11`, { token: A }),
      call('GET', `/api/vehicles/${p2._id}/month?year=2026&month=11`, { token: A }),
      buildDashboard(userId, { year: 2026, month: 11 }),
      vehicleMonth(userId, 2026, 11, { now: new Date(2026, 11, 18) }),
    ]);
    const both = [one.json.totals, two.json.totals];
    const sum = (key) => both.reduce((s, v) => s + v[key], 0);
    // The business's own fee belongs to no vehicle.
    assert.equal(sum('revenue'), dashboard.summary.revenue);
    assert.equal(sum('driverSalary'), dashboard.summary.driverSalary);
    assert.equal(sum('otherExpense') + 1000, dashboard.summary.otherExpense);

    const fromReport = report.vehicles.find((v) => v.vehicleId === p1._id);
    assert.equal(one.json.totals.profit, fromReport.profit);
    for (const key of ['km', 'tripKm', 'litres', 'fuelPerKm', 'kmPerLitre', 'usualFuelPerKm', 'fuelWarning']) {
      assert.deepEqual(one.json.fuel[key], fromReport[key], key);
    }
    // The meter: November's last reading less October's last.
    assert.equal(one.json.fuel.km, 450, 'meter: 10400 - 9950');
    assert.equal(one.json.fuel.litres, 20);
    assert.equal(one.json.fuel.kmPerLitre, 22.5);
    assert.equal(one.json.fuel.fuelPerKm, 2000 / 450);
  });

  await t.test('one day: only that day, and no fuel per km', async () => {
    const r = await call('GET', `/api/vehicles/${p1._id}/month?year=2026&month=11&day=12`, { token: A });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.day, 12);
    const s = r.json.totals;
    assert.equal(s.tripCount, 1);
    assert.equal(s.savariTripCount, 1);
    assert.equal(s.revenue, 1500);
    assert.equal(s.driverSalary, 300);
    assert.equal(s.distance, 150);
    assert.equal(s.otherExpense, 0, 'the fuel was on the 4th, the repair on the 15th');
    assert.equal(s.profit, 1200);
    assert.equal(r.json.fuel, null);

    const fuelDay = await call('GET', `/api/vehicles/${p1._id}/month?year=2026&month=11&day=4`, { token: A });
    assert.equal(fuelDay.json.totals.tripCount, 0);
    assert.deepEqual(fuelDay.json.totals.expenseByCategory, [{ category: 'fuel', amount: 2000, count: 1 }]);
    assert.equal(fuelDay.json.totals.profit, -2000);

    // The same day as the dashboard gives it, for this vehicle's share.
    const dashboard = await buildDashboard(userId, { year: 2026, month: 11, day: 12 });
    assert.equal(dashboard.summary.revenue, 1500, 'P2 had nothing on the 12th');
  });

  await t.test('a day the month does not have is the whole month', async () => {
    for (const day of ['31', '0', 'x', '']) {
      const r = await call('GET', `/api/vehicles/${p1._id}/month?year=2026&month=11&day=${day}`, { token: A });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.day, null, `day=${day}`);
      assert.equal(r.json.totals.tripCount, 2);
      assert.notEqual(r.json.fuel, null);
    }
  });

  await t.test('no month asked: the month running now', async () => {
    const r = await call('GET', `/api/vehicles/${p1._id}/month`, { token: A });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.isCurrent, true);
    const bad = await call('GET', `/api/vehicles/${p1._id}/month?year=2026&month=13`, { token: A });
    assert.equal(bad.json.isCurrent, true, 'not a month: the month running now');
  });

  await t.test('an idle month is all zeroes', async () => {
    const r = await call('GET', `/api/vehicles/${p1._id}/month?year=2025&month=1`, { token: A });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.totals.tripCount, 0);
    assert.equal(r.json.totals.profit, 0);
    assert.deepEqual(r.json.totals.expenseByCategory, []);
    assert.equal(r.json.fuel.km, 0);
    assert.equal(r.json.fuel.fuelPerKm, null);
  });

  await t.test('another owner\'s vehicle, or no such vehicle, is not found', async () => {
    const theirs = await call('GET', `/api/vehicles/${p1._id}/month?year=2026&month=11`, { token: B });
    assert.equal(theirs.status, 404, theirs.text);
    const junk = await call('GET', '/api/vehicles/not-an-id/month', { token: A });
    assert.equal(junk.status, 404, junk.text);
    const gone = await call('GET', `/api/vehicles/${new mongoose.Types.ObjectId()}/month`, { token: A });
    assert.equal(gone.status, 404, gone.text);
    const none = await call('GET', `/api/vehicles/${p1._id}/month`);
    assert.equal(none.status, 401, none.text);
  });
});
