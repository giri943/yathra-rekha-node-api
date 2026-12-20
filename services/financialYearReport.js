// A financial year (1 April to 31 March) as one PDF, for the owner and an
// accountant at tax time: the year's earnings, costs and profit, every month
// of it, each vehicle, and the costs by kind. The figures are the dashboard's
// own (buildDashboard with fy), so the report, the app and Telegram agree.

const PDFDocument = require('pdfkit');
const User = require('../models/User');
const { buildDashboard, financialYearOf } = require('./businessSummary');
const { pdfKit, pdfBuffer, formatDate, monthName } = require('./pdf/kit');
const { businessNow } = require('../utils/clock');
const { vehicleLabel } = require('../utils/vehicleName');

const LABELS = {
  ml: {
    title: 'സാമ്പത്തിക വർഷ റിപ്പോർട്ട്',
    year: 'സാമ്പത്തിക വർഷം',
    period: 'കാലയളവ്',
    toDate: 'ഇന്നുവരെ',
    revenue: 'വരുമാനം',
    expense: 'ചെലവ്',
    profit: 'ലാഭം',
    loss: 'നഷ്ടം',
    trips: 'ട്രിപ്പ്',
    distance: 'ദൂരം',
    compared: 'താരതമ്യം: കഴിഞ്ഞ വർഷം',
    sameDays: 'ഇതേ ദിവസം വരെ',
    byMonth: 'മാസം തിരിച്ച്',
    byVehicle: 'വാഹനം തിരിച്ച്',
    byCategory: 'ചെലവ് തരം തിരിച്ച്',
    month: 'മാസം',
    vehicle: 'വാഹനം',
    kind: 'തരം',
    amount: 'തുക',
    salary: 'ഡ്രൈവർ ശമ്പളം',
    otherCosts: 'മറ്റ് ചെലവ്',
    total: 'ആകെ',
    km: 'കി.മീ',
    noVehicles: 'ഈ വർഷം വാഹനങ്ങളുടെ കണക്കില്ല',
    noCosts: 'ഈ വർഷം ചെലവുകളില്ല',
    categories: {
      fuel: 'ഇന്ധനം', maintenance: 'അറ്റകുറ്റപ്പണി', spareParts: 'സ്പെയർ പാർട്സ്',
      insurance: 'ഇൻഷുറൻസ്', tax: 'ടാക്സ്', other: 'മറ്റുള്ളവ'
    }
  },
  en: {
    title: 'Financial year report',
    year: 'Financial year',
    period: 'Period',
    toDate: 'to date',
    revenue: 'Revenue',
    expense: 'Expenses',
    profit: 'Profit',
    loss: 'Loss',
    trips: 'Trips',
    distance: 'Distance',
    compared: 'Compared with',
    sameDays: 'same days',
    byMonth: 'By month',
    byVehicle: 'By vehicle',
    byCategory: 'Costs by kind',
    month: 'Month',
    vehicle: 'Vehicle',
    kind: 'Kind',
    amount: 'Amount',
    salary: 'Driver salary',
    otherCosts: 'Other costs',
    total: 'Total',
    km: 'km',
    noVehicles: 'No vehicle figures this year',
    noCosts: 'No costs this year',
    categories: {
      fuel: 'Fuel', maintenance: 'Maintenance', spareParts: 'Spare parts',
      insurance: 'Insurance', tax: 'Tax', other: 'Other'
    }
  }
};

/** "2026-27": a financial year by the year it starts in. */
const yearName = (fy) => `${fy}-${String((fy + 1) % 100).padStart(2, '0')}`;

/**
 * Lays out [dashboard] (buildDashboard with fy) on [doc]. [now] decides
 * whether the year is still running ("to date"). Returns the year's summary.
 */
function buildFinancialYearReport(doc, { dashboard, owner, lang = 'ml', now = businessNow() }) {
  const L = LABELS[lang] || LABELS.en;
  const kit = pdfKit(doc, { lang, kmLabel: L.km, owner });
  const { money } = kit;
  const { fy, summary, previous, months, vehicles } = dashboard;
  const running = fy === financialYearOf(now);
  const name = yearName(fy);
  const start = new Date(fy, 3, 1);
  const end = running ? now : new Date(fy + 1, 2, 31);
  const period = `${formatDate(start)} – ${formatDate(end)}${running ? ` (${L.toDate})` : ''}`;

  let y = kit.band(L.title, name, `${L.year} ${name}`);
  y = kit.strip([
    { label: L.year, value: name },
    { label: L.period, value: period, flex: 2 },
    { label: L.trips, value: kit.number(summary.tripCount) },
    { label: L.distance, value: kit.km(summary.distance) }
  ], y) + 16;

  y = kit.tiles([
    { label: L.revenue, value: money(summary.revenue) },
    { label: L.expense, value: money(summary.totalExpense) },
    { label: summary.profit < 0 ? L.loss : L.profit, value: money(Math.abs(summary.profit)), navy: true }
  ], y) + 10;
  // The year before, as the app compares it: up to the same day while this
  // one is still running.
  y = kit.strip([
    {
      label: L.compared,
      value: `${yearName(fy - 1)}${dashboard.previousIsToDate ? ` (${L.sameDays})` : ''}`,
      flex: 1.6
    },
    { label: L.revenue, value: money(previous.revenue) },
    { label: L.expense, value: money(previous.totalExpense) },
    { label: previous.profit < 0 ? L.loss : L.profit, value: money(Math.abs(previous.profit)) }
  ], y);

  y = kit.section(L.byMonth, y + 22);
  y = kit.table(
    [
      { key: 'month', title: L.month, width: null },
      { key: 'trips', title: L.trips, width: 52, align: 'right', mixed: true },
      { key: 'revenue', title: L.revenue, width: 84, align: 'right', mixed: true },
      { key: 'salary', title: L.salary, width: 84, align: 'right', mixed: true },
      { key: 'other', title: L.otherCosts, width: 84, align: 'right', mixed: true },
      { key: 'profit', title: L.profit, width: 88, align: 'right', mixed: true }
    ],
    months.map((m) => ({
      month: monthName(m.year, m.month, lang),
      trips: kit.number(m.tripCount),
      revenue: money(m.revenue),
      salary: money(m.driverSalary),
      other: money(m.otherExpense),
      profit: money(m.profit),
      // A month with nothing in it reads quieter.
      _muted: !m.tripCount && !m.otherExpense
    })),
    y,
    {
      total: {
        month: L.total,
        trips: kit.number(summary.tripCount),
        revenue: money(summary.revenue),
        salary: money(summary.driverSalary),
        other: money(summary.otherExpense),
        profit: money(summary.profit)
      }
    }
  );

  y = kit.section(L.byVehicle, y + 22);
  y = kit.table(
    [
      { key: 'vehicle', title: L.vehicle, width: null },
      { key: 'trips', title: L.trips, width: 52, align: 'right', mixed: true },
      { key: 'revenue', title: L.revenue, width: 92, align: 'right', mixed: true },
      { key: 'expense', title: L.expense, width: 92, align: 'right', mixed: true },
      { key: 'profit', title: L.profit, width: 92, align: 'right', mixed: true }
    ],
    vehicles.map((v) => ({
      vehicle: vehicleLabel(v) || v.vehicleNumber,
      trips: kit.number(v.tripCount),
      revenue: money(v.revenue),
      expense: money(v.expense),
      profit: money(v.profit)
    })),
    y,
    { empty: L.noVehicles }
  );

  // Driver salary first: on the trip, not an expense entry, but a cost all the same.
  const costs = [
    summary.driverSalary ? { kind: L.salary, amount: summary.driverSalary } : null,
    ...(summary.expenseByCategory || []).map((c) => ({ kind: L.categories[c.category] || c.category, amount: c.amount }))
  ].filter(Boolean);
  y = kit.section(L.byCategory, y + 22);
  kit.table(
    [
      { key: 'kind', title: L.kind, width: null },
      { key: 'amount', title: L.amount, width: 120, align: 'right', mixed: true }
    ],
    costs.map((c) => ({ kind: c.kind, amount: money(c.amount) })),
    y,
    { empty: L.noCosts, total: costs.length ? { kind: L.total, amount: money(summary.totalExpense) } : null }
  );

  kit.finish();
  return summary;
}

/** The year [fy] for [userId] as a PDF in memory. Null for a year outside 2020 to now. */
async function financialYearReportPdf({ userId, fy, lang = 'ml', now = businessNow() }) {
  const [dashboard, owner] = await Promise.all([
    buildDashboard(userId, { fy }, { now }),
    User.findById(userId).select('name phone').lean()
  ]);
  if (!dashboard.fy) return null;
  const { buffer, result } = await pdfBuffer(PDFDocument, (doc) =>
    buildFinancialYearReport(doc, { dashboard, owner, lang, now }));
  return { buffer, summary: result, fy: dashboard.fy, name: yearName(dashboard.fy) };
}

module.exports = { buildFinancialYearReport, financialYearReportPdf, yearName, LABELS };
