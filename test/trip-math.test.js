// The server's copy of the app's trip formulas (services/tripMath.js) on the
// same examples worked through the app's trip form:
// fare = 5 km rate + km past 5 × per-km rate; driver 25% of what was
// charged; discount rounded to rupees; contract trips lose (km past the
// average) × running cost per km.

const test = require('node:test');
const assert = require('node:assert/strict');
const math = require('../services/tripMath');

const rates = { fixedRateFor5Km: 300, perKmRate: 25, baseKm: 5, operationalCostPerKm: 8 };

test('savari fare: the 5 km rate, then per km', () => {
  assert.equal(math.savariFare(3, 300, 25), 300);
  assert.equal(math.savariFare(5, 300, 25), 300);
  assert.equal(math.savariFare(12, 300, 25), 475);
  assert.equal(math.savariFare(12.5, 300, 25), 488); // 487.5 rounds up, as the form shows it
});

test('savari fare: a vehicle\'s own base distance', () => {
  // 18 km on ₹800 for the first 10 km and ₹35 a km after: 800 + 8 × 35.
  assert.equal(math.savariFare(18, 800, 35, 10), 1080);
  assert.equal(math.savariFare(10, 800, 35, 10), 800);
  assert.equal(math.savariFare(4, 800, 35, 10), 800);
  assert.equal(math.savariFare(18, 600, 35), 1055, 'without one, 5 km as before');
});

test('savari trip: fare, driver share and profit', () => {
  const m = math.tripMoney({ type: 'savari', startKm: 12000, endKm: 12012, fare: 475 }, { rates });
  assert.equal(m.distance, 12);
  assert.equal(m.chargedFare, 475);
  assert.equal(m.salary, 119); // 118.75
  assert.equal(m.ownerTakeHome, 356);
  assert.deepEqual(
    { ...m.fields },
    {
      tripRate: 475,
      discountPercent: null,
      fareBeforeDiscount: null,
      driverSalary: 119,
      isDriverSalaryManual: false,
      startKm: 12000,
      endKm: 12012,
      distance: 12,
      fixedRateUsed: 300,
      perKmRateUsed: 25,
      baseKmUsed: 5,
      additionalKm: 7,
      averageDistanceUsed: null,
      operationalCostUsed: null,
      excessKm: null,
      excessCost: null,
      ownerTakeHome: 356
    }
  );
});

test('savari discount: rupees off rounded; the driver gets 25% of what was charged', () => {
  const m = math.tripMoney(
    { type: 'savari', startKm: 0, endKm: 12, fare: 475, discountPercent: 10 },
    { rates }
  );
  assert.equal(m.discountAmount, 48); // 47.5
  assert.equal(m.chargedFare, 427);
  assert.equal(m.salary, 107); // 106.75
  assert.equal(m.ownerTakeHome, 320);
  assert.equal(m.fields.discountPercent, 10);
  assert.equal(m.fields.fareBeforeDiscount, 475);
});

test('a typed driver pay is kept, and can make a loss', () => {
  const m = math.tripMoney(
    { type: 'savari', startKm: 0, endKm: 4, fare: 300, salary: 400, salaryManual: true },
    { rates }
  );
  assert.equal(m.salary, 400);
  assert.equal(m.ownerTakeHome, -100);
  assert.equal(m.fields.isDriverSalaryManual, true);
  assert.equal(m.fields.additionalKm, null, 'within the first 5 km');
});

test('contract trip past its average: the extra km are a cost', () => {
  const contract = { averageDistance: 20 };
  const m = math.tripMoney({ type: 'contract', startKm: 500, endKm: 526, fare: 1000, discountPercent: 10 }, { rates, contract });
  assert.equal(m.discountAmount, 0, 'no discounts on contract fares');
  assert.equal(m.salary, 250);
  assert.equal(m.excessKm, 6);
  assert.equal(m.excessCost, 48);
  assert.equal(m.ownerTakeHome, 702);
  assert.equal(m.fields.averageDistanceUsed, 20);
  assert.equal(m.fields.operationalCostUsed, 8);
  assert.equal(m.fields.fixedRateUsed, null);
  assert.equal(m.fields.baseKmUsed, null);
  assert.equal(m.fields.additionalKm, null);
});

test('savari trip on a 10 km base fare: km past 10 are extra, and the 10 is kept', () => {
  const tenKm = { fixedRateFor5Km: 800, perKmRate: 35, baseKm: 10, operationalCostPerKm: 8 };
  const long = math.tripMoney({ type: 'savari', startKm: 12000, endKm: 12018, fare: 1080 }, { rates: tenKm });
  assert.equal(long.fields.baseKmUsed, 10);
  assert.equal(long.fields.additionalKm, 8);
  const short = math.tripMoney({ type: 'savari', startKm: 12000, endKm: 12006, fare: 800 }, { rates: tenKm });
  assert.equal(short.fields.baseKmUsed, 10);
  assert.equal(short.fields.additionalKm, null);
});

test('contract trip under its average, or without km: no cost, nothing measured', () => {
  const contract = { averageDistance: 20 };
  const short = math.tripMoney({ type: 'contract', startKm: 0, endKm: 15, fare: 1000 }, { rates, contract });
  assert.equal(short.excessCost, 0);
  assert.equal(short.fields.excessKm, 0, 'measured, and none over');

  const noKm = math.tripMoney({ type: 'contract', startKm: null, endKm: null, fare: 1000 }, { rates, contract });
  assert.equal(noKm.distance, null);
  assert.equal(noKm.fields.averageDistanceUsed, null);
  assert.equal(noKm.fields.excessKm, null);
  assert.equal(noKm.ownerTakeHome, 750);
});

test('vehicle rates: his own above 0, else the type\'s, else 0', () => {
  const type = { operationalCostPerKm: 8, savariPricing: { fixedRateFor5Km: 300, perKmRate: 25 } };
  assert.deepEqual(math.vehicleRates({ classificationId: type }), rates);
  assert.deepEqual(
    math.vehicleRates({ classificationId: type, fixedRateFor5Km: 350, perKmRate: 0, operationalCostPerKm: null }),
    { fixedRateFor5Km: 350, perKmRate: 25, baseKm: 5, operationalCostPerKm: 8 }
  );
  assert.deepEqual(math.vehicleRates({ classificationId: null }), {
    fixedRateFor5Km: 0, perKmRate: 0, baseKm: 5, operationalCostPerKm: 0
  });
});

test('vehicle rates: his own base km goes only with his own base fare', () => {
  const type = { operationalCostPerKm: 8, savariPricing: { fixedRateFor5Km: 300, perKmRate: 25 } };
  const of = (own) => math.vehicleRates({ classificationId: type, ...own }).baseKm;
  assert.equal(of({ fixedRateFor5Km: 800, baseKm: 10 }), 10);
  assert.equal(of({ baseKm: 10 }), 5, 'the type\'s fare is a 5 km price');
  assert.equal(of({ fixedRateFor5Km: 800, baseKm: null }), 5, 'vehicles from before: 5 km');
  assert.equal(of({ fixedRateFor5Km: 800, baseKm: 0 }), 5);
  assert.equal(of({ fixedRateFor5Km: 800 }), 5);
});
