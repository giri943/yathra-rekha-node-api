const PDFDocument = require('pdfkit');
const Driver = require('../models/Driver');
const Trip = require('../models/Trip');
const User = require('../models/User');
const { pdfKit, pdfBuffer, formatDate, monthName } = require('./pdf/kit');

const pad = (n) => String(n).padStart(2, '0');
/** "15/11": the day a salary was paid, short enough for its chip. */
const dayMonth = (date) => `${pad(new Date(date).getDate())}/${pad(new Date(date).getMonth() + 1)}`;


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
    balanceDue: 'ബാക്കി കൊടുക്കാനുള്ളത്',
    tripsTitle: 'ട്രിപ്പുകൾ',
    distanceKm: 'ദൂരം (കി.മീ)',
    tripCount: (n) => `ആകെ ${n} ട്രിപ്പ്`,
  },
  en: {
    title: 'Salary statement',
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
    balanceDue: 'Balance due',
    tripsTitle: 'Trips',
    distanceKm: 'Distance (km)',
    tripCount: (n) => `${n} trips`,
  },
};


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
  const kit = pdfKit(doc, { lang, kmLabel: L.km, owner });
  const { money } = kit;
  const when = monthName(year, month, lang);
  // One vehicle is said once, beside the driver; a column only for several.
  const vehicles = [...new Set(trips.map((t) => t.vehicleId?.vehicleNumber).filter(Boolean))];
  const manyVehicles = vehicles.length > 1;

  let y = kit.band(L.title, when, [driver.name, when].filter(Boolean).join(' • '));
  y = kit.lead({
    label: L.driver,
    value: driver.name,
    note: driver.phone ? `${L.phone} ${driver.phone}` : null,
    aside: vehicles.length === 1 ? { label: L.vehicle, value: vehicles[0] } : null,
  }, null, y) + 16;

  const totals = statementTotals(trips);
  y = kit.tiles([
    { label: L.totalSalary, value: money(totals.salary) },
    { label: L.paidTotal, value: money(totals.paid), color: '#067647' },
    { label: L.balanceDue, value: money(totals.balance), navy: true },
  ], y);
  y = kit.section(L.tripsTitle, y + 20);

  kit.table(
    [
      { key: 'no', title: L.no, width: 28, mixed: true },
      { key: 'date', title: L.date, width: 76, mixed: true },
      { key: 'trip', title: L.trip, width: null },
      manyVehicles ? { key: 'vehicle', title: L.vehicle, width: 84 } : null,
      { key: 'distance', title: L.distanceKm, width: 58, align: 'right', mixed: true },
      { key: 'salary', title: L.salary, width: 66, align: 'right', mixed: true },
      { key: 'status', title: L.status, width: 104 },
    ].filter(Boolean),
    trips.map((trip, index) => ({
      no: String(index + 1),
      date: formatDate(trip.tripDate),
      trip: { text: trip.clientName || '—', tag: trip.tripType === 'contract' ? L.contract : L.savari },
      vehicle: trip.vehicleId?.vehicleNumber || '—',
      distance: trip.distance ? kit.number(trip.distance) : '—',
      salary: money(trip.driverSalary),
      status: trip.driverSalaryPaid
        ? { text: trip.salaryPaidAt ? `${L.paid} ${dayMonth(trip.salaryPaidAt)}` : L.paid, pill: 'paid' }
        : { text: L.due, pill: 'due' },
    })),
    y,
    {
      empty: L.noTrips,
      total: trips.length
        ? { trip: L.tripCount(totals.tripCount), distance: kit.number(totals.distance), salary: money(totals.salary) }
        : null,
    }
  );
  kit.finish();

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
      .select('tripDate tripType clientName distance driverSalary driverSalaryPaid salaryPaidAt vehicleId')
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
