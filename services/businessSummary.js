const Trip = require('../models/Trip');
const Vehicle = require('../models/Vehicle');
const Driver = require('../models/Driver');
const Expense = require('../models/Expense');
const { businessNow, asOfCovering } = require('../utils/clock');
const { normaliseName } = require('../utils/names');

// Trip totals for the trips matching [match] (userId and a date range, and
// a vehicle for the vehicle page), split by trip type.
async function tripTotals(match) {
  const rows = await Trip.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$tripType',
        tripCount: { $sum: 1 },
        revenue: { $sum: '$tripRate' },
        driverSalary: { $sum: '$driverSalary' },
        distance: { $sum: { $ifNull: ['$distance', 0] } }
      }
    }
  ]);

  const totals = {
    tripCount: 0,
    revenue: 0,
    driverSalary: 0,
    distance: 0,
    contractTripCount: 0,
    contractRevenue: 0,
    savariTripCount: 0,
    savariRevenue: 0
  };

  for (const row of rows) {
    totals.tripCount += row.tripCount;
    totals.revenue += row.revenue;
    totals.driverSalary += row.driverSalary;
    totals.distance += row.distance;

    if (row._id === 'contract') {
      totals.contractTripCount = row.tripCount;
      totals.contractRevenue = row.revenue;
    } else if (row._id === 'savari') {
      totals.savariTripCount = row.tripCount;
      totals.savariRevenue = row.revenue;
    }
  }

  totals.profit = totals.revenue - totals.driverSalary;
  return totals;
}

// Standalone costs matching [match], totalled and split by category.
async function expenseTotals(match) {
  const rows = await Expense.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$category',
        amount: { $sum: '$amount' },
        count: { $sum: 1 }
      }
    },
    { $sort: { amount: -1 } }
  ]);

  return {
    total: rows.reduce((sum, row) => sum + row.amount, 0),
    count: rows.reduce((sum, row) => sum + row.count, 0),
    byCategory: rows.map((row) => ({
      category: row._id,
      amount: row.amount,
      count: row.count
    }))
  };
}

// The Indian financial year (1 April to 31 March) that [date] falls in, as
// the calendar year it starts in: 2026 for 2026-27.
const financialYearOf = (date) =>
  date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1;

// A financial year's twelve months, April first, each with the same totals as
// a month on its own (revenue, driver salary, other costs, profit). Bucketed
// on local month starts, the convention stored dates use, so the server's
// timezone never moves a trip into the wrong month.
async function monthsOfFinancialYear(userId, fy) {
  const starts = Array.from({ length: 13 }, (_, i) => new Date(fy, 3 + i, 1, 0, 0, 0, 0));
  const bucket = (field, output) => ({
    $bucket: { groupBy: field, boundaries: starts, default: 'outside', output }
  });
  const [tripRows, expenseRows] = await Promise.all([
    Trip.aggregate([
      { $match: { userId, tripDate: { $gte: starts[0], $lt: starts[12] } } },
      bucket('$tripDate', {
        tripCount: { $sum: 1 },
        revenue: { $sum: '$tripRate' },
        driverSalary: { $sum: '$driverSalary' },
        distance: { $sum: { $ifNull: ['$distance', 0] } }
      })
    ]),
    Expense.aggregate([
      { $match: { userId, expenseDate: { $gte: starts[0], $lt: starts[12] } } },
      bucket('$expenseDate', { amount: { $sum: '$amount' } })
    ])
  ]);
  const key = (date) => (date instanceof Date ? date.getTime() : null);
  const trips = new Map(tripRows.map((row) => [key(row._id), row]));
  const expenses = new Map(expenseRows.map((row) => [key(row._id), row.amount]));

  return starts.slice(0, 12).map((start) => {
    const t = trips.get(start.getTime());
    const revenue = t?.revenue || 0;
    const driverSalary = t?.driverSalary || 0;
    const otherExpense = expenses.get(start.getTime()) || 0;
    return {
      year: start.getFullYear(),
      month: start.getMonth() + 1,
      tripCount: t?.tripCount || 0,
      distance: t?.distance || 0,
      revenue,
      driverSalary,
      otherExpense,
      totalExpense: driverSalary + otherExpense,
      profit: revenue - driverSalary - otherExpense
    };
  });
}

// Fold standalone costs into a period so "profit" means revenue minus
// everything the business actually spent, not just driver salary.
const withExpenses = (totals, expenses) => ({
  ...totals,
  otherExpense: expenses.total,
  otherExpenseCount: expenses.count,
  expenseByCategory: expenses.byCategory,
  totalExpense: totals.driverSalary + expenses.total,
  profit: totals.revenue - totals.driverSalary - expenses.total
});

// Business dashboard: revenue, expense and profit for a given month, plus
// today's figures and anything needing attention.
//
// Everything is computed here rather than in the app so the phone makes one
// request instead of downloading every trip and summing them client-side.
//
// Revenue = total of trip rates (what clients pay)
// Expense = driver salaries (recorded on each trip)
//         + standalone costs from the Expense collection (fuel, repairs,
//           parts, tax, insurance)
// Profit  = revenue - expense
//
// Shared by GET /reports/dashboard and the Telegram bot, so both always show
// the same figures. [query] takes year and month (1-12), as the route does,
// or fy: a whole financial year, by the year it starts in (2026 = 1 April
// 2026 to 31 March 2027), with its months listed. [now] is for tests (Kerala
// wall clock, as businessNow() gives it).
async function buildDashboard(userId, query = {}, { now = businessNow() } = {}) {

  // A financial year: from 2020 to the one running now. Anything else for fy
  // is ignored, and the month is shown as before.
  const fyAsked = parseInt(query.fy);
  const fy =
    fyAsked >= 2020 && fyAsked <= financialYearOf(now) ? fyAsked : null;

  // Month is 1-12 in the query; JS Date months are 0-11.
  const year = parseInt(query.year) || now.getFullYear();
  const month = parseInt(query.month) || now.getMonth() + 1;

  const monthStart = fy ? new Date(fy, 3, 1, 0, 0, 0, 0) : new Date(year, month - 1, 1, 0, 0, 0, 0);
  const monthEnd = fy ? new Date(fy + 1, 2, 31, 23, 59, 59, 999) : new Date(year, month, 0, 23, 59, 59, 999);

  // One day of the month instead of all of it, when [query.day] (1-31) is
  // given: the app's details page picked from its calendar. Totals, clients
  // and vehicles then cover that day; what is owed and what is expiring do
  // not depend on the day shown. Anything else for day is ignored.
  const dayOfMonth = parseInt(query.day);
  const day =
    !fy && dayOfMonth >= 1 && dayOfMonth <= monthEnd.getDate() ? dayOfMonth : null;
  const rangeStart = day ? new Date(year, month - 1, day, 0, 0, 0, 0) : monthStart;
  const rangeEnd = day ? new Date(year, month - 1, day, 23, 59, 59, 999) : monthEnd;

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

  // Sums revenue/expense/profit over a date range, split by trip type.
  const summarise = (from, to) => tripTotals({ userId, tripDate: { $gte: from, $lte: to } });

  // Driver salary recorded but not yet handed over — money still owed.
  //
  // Broken down per driver as well as in total: "you owe Rs 1,125" is not
  // actionable on its own, because the owner still has to work out who to
  // pay and for which trips.
  const unpaidSalary = async (from, to) => {
    const match = {
      userId,
      driverSalaryPaid: false,
      tripDate: { $gte: from, $lte: to }
    };

    const [byDriver, [totals]] = await Promise.all([
      Trip.aggregate([
        { $match: match },
        // Newest first, so $first below is the driver's current name.
        { $sort: { tripDate: -1 } },
        {
          $group: {
            // One row per driver. Trips saved before driver ids have none
            // and group by name instead, as all trips used to.
            _id: { $ifNull: ['$driverId', '$driverName'] },
            driverId: { $first: '$driverId' },
            driverName: { $first: '$driverName' },
            amount: { $sum: '$driverSalary' },
            tripCount: { $sum: 1 },
            oldestTripDate: { $min: '$tripDate' },
            latestTripDate: { $max: '$tripDate' }
          }
        },
        // Largest debt first: that is the one to settle.
        { $sort: { amount: -1 } }
      ]),
      Trip.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            amount: { $sum: '$driverSalary' },
            tripCount: { $sum: 1 },
            newestCreatedAt: { $max: '$createdAt' }
          }
        }
      ])
    ]);

    return {
      amount: totals?.amount || 0,
      tripCount: totals?.tripCount || 0,
      newestCreatedAt: totals?.newestCreatedAt || null,
      drivers: byDriver.map((row) => ({
        driverId: row.driverId ? String(row.driverId) : null,
        driverName: row.driverName || '—',
        amount: row.amount,
        tripCount: row.tripCount,
        oldestTripDate: row.oldestTripDate,
        latestTripDate: row.latestTripDate
      }))
    };
  };

  // Standalone costs — fuel, repairs, parts, tax — totalled and split by
  // category. Driver salary lives on the trip, so it is counted separately
  // and added in when computing true profit.
  const otherExpenses = (from, to) => expenseTotals({ userId, expenseDate: { $gte: from, $lte: to } });

  // Revenue per client, so the owner can see which customers are actually
  // worth keeping — a question the app previously could not answer at all.
  const perClient = async (from, to) => {
    const rows = await Trip.aggregate([
      { $match: { userId, tripDate: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: {
            // Contract work groups by contract; casual savari work groups by
            // the client's name, which is all that gets recorded for it.
            $cond: [
              { $eq: ['$tripType', 'contract'] },
              { $concat: ['contract:', { $toString: '$contractId' }] },
              { $concat: ['client:', { $toLower: '$clientName' }] }
            ]
          },
          clientName: { $first: '$clientName' },
          tripType: { $first: '$tripType' },
          contractId: { $first: '$contractId' },
          tripCount: { $sum: 1 },
          revenue: { $sum: '$tripRate' },
          driverSalary: { $sum: '$driverSalary' },
          distance: { $sum: { $ifNull: ['$distance', 0] } },
          excessKm: { $sum: { $ifNull: ['$excessKm', 0] } },
          excessCost: { $sum: { $ifNull: ['$excessCost', 0] } },
          lastTripDate: { $max: '$tripDate' }
        }
      },
      { $sort: { revenue: -1 } },
      { $limit: 20 }
    ]);

    return rows.map((row) => ({
      clientName: row.clientName || '—',
      tripType: row.tripType,
      tripCount: row.tripCount,
      revenue: row.revenue,
      driverSalary: row.driverSalary,
      distance: row.distance,
      excessKm: row.excessKm,
      excessCost: row.excessCost,
      lastTripDate: row.lastTripDate
    }));
  };

  // Per-vehicle breakdown so the owner can see which vehicle earns most.
  const perVehicle = async (from, to) => {
    const [tripRows, expenseRows, vehicles] = await Promise.all([
      Trip.aggregate([
        { $match: { userId, tripDate: { $gte: from, $lte: to } } },
        {
          $group: {
            _id: '$vehicleId',
            tripCount: { $sum: 1 },
            revenue: { $sum: '$tripRate' },
            driverSalary: { $sum: '$driverSalary' }
          }
        }
      ]),
      // Fuel and repairs are attributed to the vehicle they were spent on,
      // so per-vehicle profit reflects what that vehicle actually costs to
      // run rather than just what its driver was paid.
      Expense.aggregate([
        {
          $match: {
            userId,
            vehicleId: { $ne: null },
            expenseDate: { $gte: from, $lte: to }
          }
        },
        { $group: { _id: '$vehicleId', amount: { $sum: '$amount' } } }
      ]),
      // Names only: no vehicle-type lookup after this one.
      Vehicle.find({ userId })
        .select('vehicleNumber shortName model')
        .setOptions({ excludeClassification: true })
    ]);

    const byId = new Map(vehicles.map((v) => [v._id.toString(), v]));
    const expenseById = new Map(
      expenseRows.map((row) => [row._id?.toString(), row.amount])
    );

    // Union of vehicles that earned and vehicles that cost: a vehicle in the
    // workshop all month has expenses and no trips, and hiding it would make
    // the month look more profitable than it was.
    const ids = new Set([
      ...tripRows.map((r) => r._id?.toString()),
      ...expenseRows.map((r) => r._id?.toString())
    ]);

    const tripById = new Map(tripRows.map((r) => [r._id?.toString(), r]));

    return [...ids]
      .map((id) => {
        const vehicle = byId.get(id);
        const trips = tripById.get(id);
        const revenue = trips?.revenue || 0;
        const driverSalary = trips?.driverSalary || 0;
        const otherExpense = expenseById.get(id) || 0;

        return {
          vehicleId: id,
          vehicleNumber: vehicle?.vehicleNumber || '—',
          shortName: vehicle?.shortName || null,
          model: vehicle?.model || '',
          tripCount: trips?.tripCount || 0,
          revenue,
          driverSalary,
          otherExpense,
          expense: driverSalary + otherExpense,
          profit: revenue - driverSalary - otherExpense
        };
      })
      .sort((a, b) => b.revenue - a.revenue);
  };

  // Previous month, so the summary can say whether things are up or down.
  //
  // While the month on screen is still running, compare like with like: the
  // first N days of last month against the first N of this one. Measured
  // against the whole of last month, every month looked like a collapse
  // until its final week — "70% down" in red on the 7th, for an owner who
  // reads that as bad news, not as arithmetic.
  const isCurrentMonth =
    year === now.getFullYear() && month === now.getMonth() + 1;
  const previousMonthDays = new Date(year, month - 1, 0).getDate();
  // For one day, the day before it.
  let previousStart = day
    ? new Date(year, month - 1, day - 1, 0, 0, 0, 0)
    : new Date(year, month - 2, 1, 0, 0, 0, 0);
  let previousEnd = day
    ? new Date(year, month - 1, day - 1, 23, 59, 59, 999)
    : isCurrentMonth
      ? new Date(year, month - 2, Math.min(now.getDate(), previousMonthDays), 23, 59, 59, 999)
      : new Date(year, month - 1, 0, 23, 59, 59, 999);

  // A financial year: the one before it. While it is still running, like
  // with like again: 1 April to today, against the same days a year earlier
  // (29 February falls back to the 28th).
  const isCurrentFy = Boolean(fy) && fy === financialYearOf(now);
  if (fy) {
    previousStart = new Date(fy - 1, 3, 1, 0, 0, 0, 0);
    const lastYearMonthDays = new Date(now.getFullYear() - 1, now.getMonth() + 1, 0).getDate();
    previousEnd = isCurrentFy
      ? new Date(now.getFullYear() - 1, now.getMonth(), Math.min(now.getDate(), lastYearMonthDays), 23, 59, 59, 999)
      : new Date(fy, 2, 31, 23, 59, 59, 999);
  }

  // Started now, so it runs alongside the rest.
  const monthsPromise = fy ? monthsOfFinancialYear(userId, fy) : null;

  const [
    today,
    monthTotals,
    previousTotals,
    todayExpenses,
    monthExpenses,
    previousExpenses,
    unpaid,
    clients,
    vehicles,
    allVehicles,
    drivers,
    anyTrip
  ] = await Promise.all([
    summarise(todayStart, todayEnd),
    summarise(rangeStart, rangeEnd),
    summarise(previousStart, previousEnd),
    otherExpenses(todayStart, todayEnd),
    otherExpenses(rangeStart, rangeEnd),
    otherExpenses(previousStart, previousEnd),
    unpaidSalary(new Date(0), monthEnd),
    perClient(rangeStart, rangeEnd),
    perVehicle(rangeStart, rangeEnd),
    Vehicle.find({ userId })
      .select('vehicleNumber shortName insuranceExpiry taxDate testDate pollutionDate')
      .setOptions({ excludeClassification: true }),
    Driver.find({ userId }).select('name phone otherPhones'),
    Trip.exists({ userId })
  ]);
  const months = monthsPromise ? await monthsPromise : null;

  // Attach phone numbers so the owner can ring a driver straight from the
  // amount owed: by id, or by name for trips saved before driver ids. No
  // number when the driver has since been deleted.
  // Kerala's wall clock, as the trips' createdAt is (the app and Telegram
  // both send it that way): a real instant is 5 h 30 m behind on Render, and
  // a trip added in the last 5 h 30 m was skipped when settled. Never older
  // than the newest trip counted, for trips another server saved.
  const { newestCreatedAt, ...unpaidFields } = unpaid;
  const asOf = asOfCovering(newestCreatedAt);

  const driverById = new Map(drivers.map((d) => [String(d._id), d]));
  const driverByName = new Map(drivers.map((d) => [normaliseName(d.name), d]));
  unpaid.drivers = unpaid.drivers.map((entry) => {
    const driver = entry.driverId
      ? driverById.get(String(entry.driverId))
      : driverByName.get(normaliseName(entry.driverName));
    return { ...entry, phone: driver?.phone || null, otherPhones: driver?.otherPhones || [] };
  });

  // Documents already expired, or expiring within 30 days.
  // Expired entries come first — they are the urgent ones.
  const documentLabels = {
    insuranceExpiry: 'ഇൻഷുറൻസ്',
    taxDate: 'ടാക്സ്',
    testDate: 'ടെസ്റ്റ്',
    pollutionDate: 'പൊള്യൂഷൻ'
  };

  const expiringDocuments = [];
  for (const vehicle of allVehicles) {
    for (const [field, label] of Object.entries(documentLabels)) {
      const date = vehicle[field];
      if (!date) continue;

      const daysLeft = Math.floor((new Date(date) - todayStart) / 86400000);
      if (daysLeft <= 30) {
        expiringDocuments.push({
          vehicleId: vehicle._id,
          vehicleNumber: vehicle.vehicleNumber,
          shortName: vehicle.shortName || null,
          documentType: label,
          date,
          daysLeft,
          expired: daysLeft < 0
        });
      }
    }
  }
  expiringDocuments.sort((a, b) => a.daysLeft - b.daysLeft);

  return {
    // For a financial year: the year it starts in, and no month.
    year: fy || year,
    month: fy ? null : month,
    // The day shown, or null for the whole month.
    day,
    // The financial year shown (2026 = 2026-27), or null for a month; then
    // its twelve months, April first.
    fy,
    months,
    today: withExpenses(today, todayExpenses),
    summary: withExpenses(monthTotals, monthExpenses),
    previous: withExpenses(previousTotals, previousExpenses),
    // Tells the app which comparison it is showing, so it can say so.
    previousIsToDate: fy ? isCurrentFy : !day && isCurrentMonth,
    // When the owed amounts were worked out: settling from this card marks
    // only trips saved before it, so a trip added meanwhile stays owed.
    unpaidDriverSalary: { ...unpaidFields, asOf },
    clients,
    vehicles,
    expiringDocuments,
    // How far a new account has got: the app shows "getting started" steps
    // until there is a vehicle, a driver and a trip.
    setup: {
      vehicleCount: allVehicles.length,
      driverCount: drivers.length,
      hasTrips: Boolean(anyTrip)
    }
  };
}

module.exports = {
  buildDashboard,
  tripTotals,
  expenseTotals,
  withExpenses,
  financialYearOf,
  monthsOfFinancialYear
};
