// Each vehicle's month: what it earned, what it cost, its profit, and how
// much fuel it burned for the km it ran. Also a vehicle's latest meter
// reading, for service reminders.
//
// Profit is the app's (businessSummary.perVehicle): trip rates, minus the
// driver pay on those trips, minus the expenses saved against the vehicle.
// Costs saved for no vehicle are the business's, shown apart; with them the
// month's total is the dashboard's profit to the rupee.
//
// Km: a trip's start and end km are meter readings (the next trip starts
// where the last ended), and so is a fuel bill's meter. The km a vehicle ran
// in a month is its last reading of the month minus its last reading before
// the month; that counts the contract runs and the empty runs between trips,
// which burn fuel too. Readings that don't add up (a typo, a new meter) fall
// back to the trips' own km.

const mongoose = require('mongoose');
const Trip = require('../models/Trip');
const Expense = require('../models/Expense');
const Vehicle = require('../models/Vehicle');

/** Fuel per km is only worth saying over this many km. */
const MIN_KM = 100;
/** A completed month this much dearer per km than usual is worth a look. */
const FUEL_WARNING = 0.3;
/** Fewer km than this in a month: too little to judge. */
const WARN_MIN_KM = 300;
/** More km a day than this between two readings is a typo, not a drive. */
const MAX_KM_A_DAY = 1500;
/** The reading before the month counts only if this recent. */
const BASE_READING_DAYS = 62;

const DAY = 24 * 60 * 60 * 1000;

const monthRange = (year, month) => ({
  start: new Date(year, month - 1, 1, 0, 0, 0, 0),
  end: new Date(year, month, 0, 23, 59, 59, 999)
});

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Every meter reading of [vehicleIds] between [from] and [to], oldest first:
 * [{ vehicleId, at, km }]. A trip gives its start and its end.
 */
async function readings(userId, vehicleIds, from, to) {
  const [trips, bills] = await Promise.all([
    Trip.find({ userId, vehicleId: { $in: vehicleIds }, tripDate: { $gte: from, $lte: to } })
      .select('vehicleId tripDate createdAt startKm endKm')
      .lean(),
    Expense.find({
      userId, vehicleId: { $in: vehicleIds }, expenseDate: { $gte: from, $lte: to }, odometer: { $gt: 0 }
    })
      .select('vehicleId expenseDate createdAt odometer')
      .lean()
  ]);
  const out = [];
  for (const t of trips) {
    // Same day: in the order saved; the end after the start.
    const order = new Date(t.createdAt || 0).getTime();
    if (isNumber(t.startKm) && t.startKm > 0) out.push({ vehicleId: String(t.vehicleId), at: t.tripDate, order, km: t.startKm });
    if (isNumber(t.endKm) && t.endKm > 0) out.push({ vehicleId: String(t.vehicleId), at: t.tripDate, order: order + 1, km: t.endKm });
  }
  for (const e of bills) {
    out.push({ vehicleId: String(e.vehicleId), at: e.expenseDate, order: new Date(e.createdAt || 0).getTime(), km: e.odometer });
  }
  return out.sort((a, b) => (a.at - b.at) || (a.order - b.order));
}

const highest = (list) => list.reduce((top, r) => (r.km > top.km ? r : top));
const lowest = (list) => list.reduce((low, r) => (r.km < low.km ? r : low));

/**
 * The km [list] (one vehicle's readings, oldest first) shows for the month
 * from [start]: the month's highest reading minus the highest before it (or
 * the lowest on the month's first day with one). A meter only goes up, so
 * the highest is the latest, whatever order same-day trips were saved in.
 * Null when the readings don't add up (a typo, a new meter).
 */
function kmFromReadings(list, start, end) {
  const inMonth = list.filter((r) => r.at >= start && r.at <= end);
  if (inMonth.length === 0) return null;
  const before = list.filter((r) => r.at < start && r.at >= new Date(start.getTime() - BASE_READING_DAYS * DAY));
  const firstDay = inMonth[0].at.getTime();
  const base = before.length ? highest(before) : lowest(inMonth.filter((r) => r.at.getTime() === firstDay));
  const last = highest(inMonth);
  const km = last.km - base.km;
  const days = Math.max(1, Math.ceil((last.at - base.at) / DAY) + 1);
  if (km <= 0 || km > MAX_KM_A_DAY * days) return null;
  return km;
}

/**
 * Km and fuel for each vehicle in one month: Map(vehicleId → { km,
 * tripKm, fuel, litres, litresComplete }).
 */
async function fuelMonth(userId, vehicleIds, year, month) {
  const { start, end } = monthRange(year, month);
  const ids = vehicleIds.map(String);
  vehicleIds = ids.map((id) => new mongoose.Types.ObjectId(id));
  const [list, trips, fuel] = await Promise.all([
    readings(userId, vehicleIds, new Date(start.getTime() - BASE_READING_DAYS * DAY), end),
    Trip.aggregate([
      { $match: { userId, vehicleId: { $in: vehicleIds }, tripDate: { $gte: start, $lte: end } } },
      { $group: { _id: '$vehicleId', km: { $sum: { $ifNull: ['$distance', 0] } } } }
    ]),
    Expense.aggregate([
      { $match: { userId, category: 'fuel', vehicleId: { $in: vehicleIds }, expenseDate: { $gte: start, $lte: end } } },
      {
        $group: {
          _id: '$vehicleId',
          amount: { $sum: '$amount' },
          litres: { $sum: { $ifNull: ['$quantity', 0] } },
          // km per litre only when every bill has its litres.
          withoutLitres: { $sum: { $cond: [{ $gt: ['$quantity', 0] }, 0, 1] } }
        }
      }
    ])
  ]);
  const tripKm = new Map(trips.map((r) => [String(r._id), r.km]));
  const fuelBy = new Map(fuel.map((r) => [String(r._id), r]));
  const out = new Map();
  for (const id of ids) {
    const own = list.filter((r) => r.vehicleId === id);
    const fromReadings = kmFromReadings(own, start, end);
    const fromTrips = tripKm.get(id) || 0;
    // Readings can only add km that trips don't record; fewer means they
    // don't add up.
    const km = fromReadings !== null && fromReadings >= fromTrips ? fromReadings : fromTrips;
    const f = fuelBy.get(id);
    out.set(id, {
      km,
      tripKm: fromTrips,
      fuel: f?.amount || 0,
      litres: f?.litres || 0,
      litresComplete: Boolean(f) && f.withoutLitres === 0 && f.litres > 0
    });
  }
  return out;
}

/** ₹ of fuel per km, or null when there is too little to say. */
function fuelPerKm({ km, fuel }) {
  return km >= MIN_KM && fuel > 0 ? fuel / km : null;
}

/** km per litre, only when every fuel bill had its litres. */
function kmPerLitre({ km, litres, litresComplete }) {
  return km >= MIN_KM && litresComplete ? km / litres : null;
}

/**
 * The month's usual fuel per km for each vehicle: the average over the
 * three months before, counting months with enough km. Needs two such
 * months. Map(vehicleId → number).
 */
async function usualFuelPerKm(userId, vehicleIds, year, month) {
  const months = [1, 2, 3].map((back) => {
    const d = new Date(year, month - 1 - back, 1);
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
  });
  const figures = await Promise.all(months.map((m) => fuelMonth(userId, vehicleIds, m.year, m.month)));
  const out = new Map();
  for (const id of vehicleIds.map(String)) {
    const values = figures
      .map((f) => f.get(id))
      .filter((f) => f && f.km >= WARN_MIN_KM)
      .map(fuelPerKm)
      .filter((v) => v !== null);
    if (values.length >= 2) out.set(id, values.reduce((s, v) => s + v, 0) / values.length);
  }
  return out;
}

const COST_GROUPS = {
  fuel: 'fuel',
  maintenance: 'repairs',
  spareParts: 'repairs',
  insurance: 'papers',
  tax: 'papers',
  other: 'other'
};

/**
 * Every vehicle's month. [now]: Kerala wall clock, for "is this month
 * still running". Returns { year, month, isCurrent, vehicles: [...], business,
 * totals }, vehicles best profit first.
 */
async function vehicleMonth(userId, year, month, { now = new Date() } = {}) {
  const { start, end } = monthRange(year, month);
  const [owned, tripRows, expenseRows] = await Promise.all([
    Vehicle.find({ userId }).select('vehicleNumber model').setOptions({ excludeClassification: true }).lean(),
    Trip.aggregate([
      { $match: { userId, tripDate: { $gte: start, $lte: end } } },
      {
        $group: {
          _id: '$vehicleId',
          tripCount: { $sum: 1 },
          revenue: { $sum: '$tripRate' },
          driverSalary: { $sum: '$driverSalary' }
        }
      }
    ]),
    Expense.aggregate([
      { $match: { userId, expenseDate: { $gte: start, $lte: end } } },
      { $group: { _id: { vehicle: '$vehicleId', category: '$category' }, amount: { $sum: '$amount' } } }
    ])
  ]);

  // Owned vehicles, idle ones too; and a deleted vehicle whose trips or
  // costs still count.
  const byId = new Map(owned.map((v) => [String(v._id), v]));
  const ids = new Set(owned.map((v) => String(v._id)));
  for (const r of tripRows) if (r._id) ids.add(String(r._id));
  for (const r of expenseRows) if (r._id.vehicle) ids.add(String(r._id.vehicle));

  let business = 0;
  const costs = new Map();
  for (const r of expenseRows) {
    if (!r._id.vehicle) {
      business += r.amount;
      continue;
    }
    const id = String(r._id.vehicle);
    const c = costs.get(id) || { fuel: 0, repairs: 0, papers: 0, other: 0 };
    c[COST_GROUPS[r._id.category] || 'other'] += r.amount;
    costs.set(id, c);
  }

  const idList = [...ids];
  // Aggregations don't cast: ids as ObjectIds.
  const objectIds = idList.map((id) => new mongoose.Types.ObjectId(id));
  const [fuel, usual] = await Promise.all([
    fuelMonth(userId, objectIds, year, month),
    usualFuelPerKm(userId, objectIds, year, month)
  ]);
  const isCurrent = year === now.getFullYear() && month === now.getMonth() + 1;
  const trips = new Map(tripRows.map((r) => [String(r._id), r]));

  const vehicles = idList.map((id) => {
    const v = byId.get(id);
    const t = trips.get(id);
    const c = costs.get(id) || { fuel: 0, repairs: 0, papers: 0, other: 0 };
    const f = fuel.get(id);
    const revenue = t?.revenue || 0;
    const driverSalary = t?.driverSalary || 0;
    const expense = c.fuel + c.repairs + c.papers + c.other;
    const perKm = fuelPerKm(f);
    const usualPerKm = usual.get(id) ?? null;
    return {
      vehicleId: id,
      vehicleNumber: v?.vehicleNumber || null, // null: deleted since
      model: v?.model || '',
      tripCount: t?.tripCount || 0,
      revenue,
      driverSalary,
      costs: c,
      expense,
      profit: revenue - driverSalary - expense,
      km: f.km,
      tripKm: f.tripKm,
      litres: f.litres,
      fuelPerKm: perKm,
      kmPerLitre: kmPerLitre(f),
      usualFuelPerKm: usualPerKm,
      // Only for a finished month: fuel bought on the 1st for the whole
      // month makes a running month look dear.
      fuelWarning: !isCurrent && perKm !== null && usualPerKm !== null &&
        f.km >= WARN_MIN_KM && perKm > usualPerKm * (1 + FUEL_WARNING)
    };
  }).sort((a, b) => (b.profit - a.profit) || String(a.vehicleNumber).localeCompare(String(b.vehicleNumber)));

  const revenue = vehicles.reduce((s, v) => s + v.revenue, 0);
  const driverSalary = vehicles.reduce((s, v) => s + v.driverSalary, 0);
  const vehicleCosts = vehicles.reduce((s, v) => s + v.expense, 0);
  return {
    year,
    month,
    isCurrent,
    vehicles,
    business,
    totals: {
      revenue,
      driverSalary,
      expense: vehicleCosts + business,
      profit: revenue - driverSalary - vehicleCosts - business
    }
  };
}

/**
 * A vehicle's latest meter reading: the highest on the newest day that has
 * one (trips and bills of a day carry the same date; the meter only goes
 * up). { km, at } or null.
 */
async function latestReading(userId, vehicleId) {
  const [trip, bill] = await Promise.all([
    Trip.findOne({ userId, vehicleId, $or: [{ endKm: { $gt: 0 } }, { startKm: { $gt: 0 } }] })
      .sort({ tripDate: -1 }).select('tripDate').lean(),
    Expense.findOne({ userId, vehicleId, odometer: { $gt: 0 } })
      .sort({ expenseDate: -1 }).select('expenseDate').lean()
  ]);
  const days = [trip?.tripDate, bill?.expenseDate].filter(Boolean);
  if (days.length === 0) return null;
  const at = new Date(Math.max(...days.map((d) => d.getTime())));
  const list = await readings(userId, [new mongoose.Types.ObjectId(String(vehicleId))], at, at);
  return list.length ? { km: highest(list).km, at } : null;
}

module.exports = {
  vehicleMonth,
  fuelMonth,
  latestReading,
  kmFromReadings,
  MIN_KM,
  WARN_MIN_KM,
  FUEL_WARNING
};
