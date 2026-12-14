const PDFDocument = require('pdfkit');
const Driver = require('../models/Driver');
const Trip = require('../models/Trip');
const User = require('../models/User');
const { pdfKit, pdfBuffer, formatDate } = require('./pdf/kit');

const MONTHS = {
  ml: ['ജനുവരി', 'ഫെബ്രുവരി', 'മാർച്ച്', 'ഏപ്രിൽ', 'മെയ്', 'ജൂൺ',
    'ജൂലൈ', 'ഓഗസ്റ്റ്', 'സെപ്റ്റംബർ', 'ഒക്ടോബർ', 'നവംബർ', 'ഡിസംബർ'],
  en: ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'],
};

/// The statement's labels. It goes to the driver, so it is in the language
/// the driver reads, chosen when it is made.
const LABELS = {
  ml: {
    title: 'ശമ്പള കണക്ക്',
    driver: 'ഡ്രൈവർ',
    period: 'മാസം',
    phone: 'ഫോൺ',
    no: 'നം.',
    date: 'തീയതി',
    trip: 'ട്രിപ്പ്',
    vehicle: 'വാഹനം',
    distance: 'ദൂരം',
    salary: 'ശമ്പളം',
    status: 'സ്ഥിതി',
    contract: 'കരാർ',
    savari: 'സവാരി',
    paid: 'കൊടുത്തു',
    due: 'ബാക്കി',
    trips: 'ആകെ ട്രിപ്പ്',
    totalDistance: 'ആകെ ദൂരം',
    totalSalary: 'ആകെ ശമ്പളം',
    paidTotal: 'കൊടുത്തത്',
    balance: 'ബാക്കി',
    km: 'കി.മീ',
    noTrips: 'ഈ മാസം ട്രിപ്പുകൾ ഇല്ല',
    generated: 'തയ്യാറാക്കിയത്',
  },
  en: {
    title: 'SALARY STATEMENT',
    driver: 'Driver',
    period: 'Month',
    phone: 'Phone',
    no: 'No.',
    date: 'Date',
    trip: 'Trip',
    vehicle: 'Vehicle',
    distance: 'Distance',
    salary: 'Salary',
    status: 'Status',
    contract: 'Contract',
    savari: 'Savari',
    paid: 'Paid',
    due: 'Due',
    trips: 'Total trips',
    totalDistance: 'Total distance',
    totalSalary: 'Total salary',
    paidTotal: 'Paid',
    balance: 'Balance due',
    km: 'km',
    noTrips: 'No trips this month',
    generated: 'Generated on',
  },
};

const monthName = (year, month, lang) => `${(MONTHS[lang] || MONTHS.en)[month - 1]} ${year}`;

/** A month's first and last instant, in the stored dates' wall clock. */
const monthSpan = (year, month) => ({
  start: new Date(year, month - 1, 1, 0, 0, 0, 0),
  end: new Date(year, month, 0, 23, 59, 59, 999),
});

/** The month's totals for [trips]: what the statement's last box shows. */
function statementTotals(trips) {
  const salary = trips.reduce((sum, t) => sum + (t.driverSalary || 0), 0);
  const paid = trips.filter((t) => t.driverSalaryPaid).reduce((sum, t) => sum + (t.driverSalary || 0), 0);
  const distance = trips.reduce((sum, t) => sum + (t.distance || 0), 0);
  return { tripCount: trips.length, salary, paid, balance: salary - paid, distance };
}

/**
 * Lays out one driver's month on [doc] (a PDFKit document): every trip with
 * the driver's pay for it and whether it was paid, then the month's totals.
 *
 * The driver's copy: it shows the driver's salary only. What the customer
 * paid, and so what the owner earned, stays out.
 *
 * @param {object} data
 *   driver  {name, phone}
 *   trips   [{tripDate, tripType, clientName, distance, driverSalary,
 *             driverSalaryPaid, vehicleId?: {vehicleNumber}}], oldest first
 *   owner   {name, phone}
 *   year, month (1–12), lang 'ml' | 'en'
 */
function buildDriverStatement(doc, { driver, trips, owner, year, month, lang = 'ml' }) {
  const L = LABELS[lang] || LABELS.en;
  const kit = pdfKit(doc, { lang, kmLabel: L.km });
  const { money, km } = kit;

  let y = kit.header(L.title, owner, L.phone);
  y = kit.pairs(
    [{
      label: L.driver,
      value: driver.name,
      size: 14,
      note: driver.phone ? `${L.phone}: ${driver.phone}` : null,
    }],
    [{ label: L.period, value: monthName(year, month, lang) }],
    y
  ) + 24;

  y = kit.table(
    [
      { key: 'no', title: L.no, width: 32 },
      { key: 'date', title: L.date, width: 76 },
      { key: 'trip', title: L.trip, width: 118 },
      { key: 'vehicle', title: L.vehicle, width: 94 },
      { key: 'distance', title: L.distance, width: 56, align: 'right' },
      { key: 'salary', title: L.salary, width: 54, align: 'right' },
      { key: 'status', title: L.status, width: null },
    ],
    trips.map((trip, index) => ({
      no: String(index + 1),
      date: formatDate(trip.tripDate),
      trip: `${trip.clientName || '—'}\n${trip.tripType === 'contract' ? L.contract : L.savari}`,
      vehicle: trip.vehicleId?.vehicleNumber || '—',
      distance: trip.distance ? km(trip.distance) : '—',
      salary: money(trip.driverSalary),
      status: trip.driverSalaryPaid ? L.paid : L.due,
    })),
    y,
    { empty: L.noTrips }
  );

  const totals = statementTotals(trips);
  y = kit.totals([
    { label: L.trips, value: String(totals.tripCount) },
    { label: L.totalDistance, value: km(totals.distance) },
    { label: L.totalSalary, value: money(totals.salary) },
    { label: L.paidTotal, value: money(totals.paid) },
    { label: L.balance, value: money(totals.balance), strong: true },
  ], y);
  kit.footer(null, L.generated, y);

  return totals;
}

/**
 * One driver's statement for [year]-[month] as a PDF in memory, for the app
 * route and Telegram alike. Null when the driver is not this user's.
 */
async function driverStatementPdf({ userId, driverId, year, month, lang = 'ml' }) {
  const driver = await Driver.findOne({ _id: driverId, userId }).lean();
  if (!driver) return null;
  const { start, end } = monthSpan(year, month);
  const [trips, owner] = await Promise.all([
    Trip.find({ userId, driverId: driver._id, tripDate: { $gte: start, $lte: end } })
      .select('tripDate tripType clientName distance driverSalary driverSalaryPaid vehicleId')
      .populate('vehicleId', 'vehicleNumber')
      .sort({ tripDate: 1 })
      .lean(),
    User.findById(userId).select('name phone').lean(),
  ]);
  const { buffer, result } = await pdfBuffer(PDFDocument, (doc) =>
    buildDriverStatement(doc, { driver, trips, owner, year, month, lang }));
  return { driver, buffer, totals: result };
}

module.exports = { buildDriverStatement, driverStatementPdf, statementTotals, monthName, LABELS };
