// Each vehicle's month (profit, km run, fuel per km and its warning) and a
// vehicle's latest meter reading, against a real MongoDB.
//
// Runs only when TEST_MONGODB_URI is set; uses its own database (the name
// plus "-vehicles"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-vehicles$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

const Trip = require('../models/Trip');
const Expense = require('../models/Expense');
const Vehicle = require('../models/Vehicle');
const report = require('../services/vehicleReport');
const { buildDashboard } = require('../services/businessSummary');

const userId = 'owner-vehicles';
const docs = {
  insuranceExpiry: new Date(2027, 0, 1), taxDate: new Date(2027, 0, 1),
  testDate: new Date(2027, 0, 1), pollutionDate: new Date(2027, 0, 1),
  model: 'Jeep', manufacturer: 'Mahindra', userId
};

function savari(vehicle, day, startKm, endKm, { rate = 10000, salary = 2500 } = {}) {
  return {
    tripType: 'savari', vehicleId: vehicle._id, clientName: 'Client', driverName: 'Girish',
    driverSalary: salary, tripRate: rate, ownerTakeHome: rate - salary,
    startKm, endKm, distance: endKm - startKm, tripDate: day, userId
  };
}

test('vehicle report', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const classificationId = new mongoose.Types.ObjectId();
  const [a, b] = await Vehicle.create([
    { vehicleNumber: 'KL-07-AA-1111', classificationId, ...docs },
    { vehicleNumber: 'KL-07-BB-2222', classificationId, ...docs }
  ]);
  await Vehicle.create({ vehicleNumber: 'KL-07-CC-3333', classificationId, ...docs }); // idle

  // Vehicle A, July to October: 1,000 km a month by its meter (700 on
  // trips, 300 between them). ₹6,000 of fuel (60 L) a month, then ₹9,000
  // (90 L) in October.
  const months = [[6, 17000, 6000], [7, 18000, 6000], [8, 19000, 6000], [9, 20000, 9000]];
  for (const [m, start, fuel] of months) {
    await Trip.create([
      savari(a, new Date(2026, m, 5), start, start + 300),
      savari(a, new Date(2026, m, 20), start + 600, start + 1000)
    ]);
    await Expense.create({
      category: 'fuel', amount: fuel, quantity: fuel / 100, vehicleId: a._id,
      expenseDate: new Date(2026, m, 12), userId
    });
  }
  // Vehicle B, October: a contract run without km, fuel and a repair.
  await Trip.create({
    tripType: 'contract', contractId: new mongoose.Types.ObjectId(), vehicleId: b._id,
    clientName: 'ABC School', driverName: 'Raju', driverSalary: 500, tripRate: 2000,
    ownerTakeHome: 1500, tripDate: new Date(2026, 9, 7), userId
  });
  await Expense.create([
    { category: 'fuel', amount: 3000, vehicleId: b._id, expenseDate: new Date(2026, 9, 8), userId },
    { category: 'maintenance', amount: 500, vehicleId: b._id, expenseDate: new Date(2026, 9, 9), userId },
    { category: 'insurance', amount: 7000, vehicleId: b._id, expenseDate: new Date(2026, 9, 10), userId },
    // The business's own: no vehicle.
    { category: 'other', amount: 1000, expenseDate: new Date(2026, 9, 11), userId }
  ]);

  const november = new Date(2026, 10, 30, 10);
  const october = await report.vehicleMonth(userId, 2026, 10, { now: november });
  const byNumber = (n) => october.vehicles.find((v) => v.vehicleNumber === n);

  await t.test('profit per vehicle, and the total, are the dashboard\'s to the rupee', async () => {
    const dashboard = await buildDashboard(userId, { year: 2026, month: 10 }, { now: november });
    assert.equal(october.totals.profit, dashboard.summary.profit);
    for (const v of dashboard.vehicles) {
      assert.equal(october.vehicles.find((x) => x.vehicleId === v.vehicleId).profit, v.profit, v.vehicleNumber);
    }
    assert.equal(october.business, 1000);
  });

  await t.test('one day of a month: only that day, the rest as for the month', async () => {
    const month = await buildDashboard(userId, { year: 2026, month: 10 }, { now: november });
    const seventh = await buildDashboard(userId, { year: 2026, month: 10, day: 7 }, { now: november });
    assert.equal(seventh.day, 7);
    assert.equal(seventh.summary.tripCount, 1);
    assert.equal(seventh.summary.revenue, 2000);
    assert.equal(seventh.summary.otherExpense, 0);
    assert.deepEqual(seventh.clients.map((c) => c.clientName), ['ABC School']);
    assert.equal(seventh.previousIsToDate, false);
    // Owed salary and expiring documents do not depend on the day shown.
    assert.deepEqual(seventh.unpaidDriverSalary.drivers, month.unpaidDriverSalary.drivers);
    assert.deepEqual(seventh.expiringDocuments, month.expiringDocuments);

    const eighth = await buildDashboard(userId, { year: 2026, month: 10, day: 8 }, { now: november });
    assert.equal(eighth.summary.tripCount, 0);
    assert.equal(eighth.summary.otherExpense, 3000);
    // The day before is the comparison.
    assert.equal(eighth.previous.revenue, 2000);

    // Not a day of that month: the whole month, as before.
    for (const day of ['32', 'x', '0']) {
      const whole = await buildDashboard(userId, { year: 2026, month: 10, day }, { now: november });
      assert.equal(whole.day, null);
      assert.equal(whole.summary.revenue, month.summary.revenue);
    }
    assert.equal(month.day, null);
  });

  await t.test('costs grouped the way he thinks of them', () => {
    const vb = byNumber('KL-07-BB-2222');
    assert.deepEqual(vb.costs, { fuel: 3000, repairs: 500, papers: 7000, other: 0 });
    assert.equal(vb.profit, 2000 - 500 - 3000 - 500 - 7000);
  });

  await t.test('every vehicle is listed, the idle one too, best profit first', () => {
    assert.deepEqual(october.vehicles.map((v) => v.vehicleNumber), ['KL-07-AA-1111', 'KL-07-CC-3333', 'KL-07-BB-2222']);
    const idle = byNumber('KL-07-CC-3333');
    assert.equal(idle.tripCount, 0);
    assert.equal(idle.profit, 0);
    assert.equal(idle.fuelPerKm, null);
  });

  await t.test('km by the meter: counts the km between trips', () => {
    const va = byNumber('KL-07-AA-1111');
    assert.equal(va.tripKm, 700);
    assert.equal(va.km, 1000);
    assert.equal(va.fuelPerKm, 9);
    assert.equal(va.kmPerLitre, 1000 / 90);
  });

  await t.test('a finished month dearer than usual is flagged; a running one isn\'t', async () => {
    const va = byNumber('KL-07-AA-1111');
    assert.equal(va.usualFuelPerKm, 6);
    assert.equal(va.fuelWarning, true);
    assert.equal(byNumber('KL-07-BB-2222').fuelWarning, false, 'no km, nothing to judge');

    const september = await report.vehicleMonth(userId, 2026, 9, { now: november });
    assert.equal(september.vehicles.find((v) => v.vehicleNumber === 'KL-07-AA-1111').fuelWarning, false);

    const running = await report.vehicleMonth(userId, 2026, 10, { now: new Date(2026, 9, 25) });
    assert.equal(running.isCurrent, true);
    assert.equal(running.vehicles.find((v) => v.vehicleNumber === 'KL-07-AA-1111').fuelWarning, false);
  });

  await t.test('without km, fuel per km is not guessed', () => {
    const vb = byNumber('KL-07-BB-2222');
    assert.equal(vb.km, 0);
    assert.equal(vb.fuelPerKm, null);
    assert.equal(vb.kmPerLitre, null);
  });

  await t.test('km per litre only when every bill had its litres', async () => {
    await Expense.create({ category: 'fuel', amount: 500, vehicleId: a._id, expenseDate: new Date(2026, 9, 28), userId });
    const again = await report.vehicleMonth(userId, 2026, 10, { now: november });
    const va = again.vehicles.find((v) => v.vehicleNumber === 'KL-07-AA-1111');
    assert.equal(va.kmPerLitre, null);
    assert.equal(va.fuelPerKm, 9.5);
    await Expense.deleteOne({ amount: 500, category: 'fuel' });
  });

  await t.test('readings that don\'t add up fall back to the trips\' km', () => {
    const start = new Date(2026, 9, 1);
    const end = new Date(2026, 9, 31, 23, 59);
    const at = (d) => new Date(2026, 9, d);
    assert.equal(report.kmFromReadings([{ at: at(2), km: 20000 }, { at: at(20), km: 21000 }], start, end), 1000);
    // A typo: an extra zero.
    assert.equal(report.kmFromReadings([{ at: at(2), km: 20000 }, { at: at(20), km: 210000 }], start, end), null);
    // Going backwards (a new meter).
    assert.equal(report.kmFromReadings([{ at: at(2), km: 20000 }, { at: at(20), km: 500 }], start, end), null);
    assert.equal(report.kmFromReadings([], start, end), null);
  });
});
