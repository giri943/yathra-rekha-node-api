const { pdfKit, formatDate } = require('./pdf/kit');

/// Every label on the bill, in both languages. A bill goes to the customer,
/// so it is in the language the customer reads, chosen when it is made.
const LABELS = {
  ml: {
    title: 'ബിൽ',
    billedTo: 'ബിൽ ചെയ്യുന്നത്',
    period: 'കാലയളവ്',
    vehicle: 'വാഹനം',
    ratePerTrip: 'ഒരു യാത്രയ്ക്ക്',
    no: 'നം.',
    date: 'തീയതി',
    distance: 'ദൂരം',
    amount: 'തുക',
    trips: 'ആകെ യാത്രകൾ',
    totalDistance: 'ആകെ ദൂരം',
    total: 'ആകെ തുക',
    km: 'കി.മീ',
    noTrips: 'ഈ കാലയളവിൽ യാത്രകൾ ഇല്ല',
    thanks: 'നന്ദി',
    generated: 'തയ്യാറാക്കിയത്',
    phone: 'ഫോൺ',
    page: 'പേജ്',
    tripSheet: 'ട്രിപ്പ് ഷീറ്റ്',
    startKm: 'തുടങ്ങിയ കി.മീ',
    endKm: 'തീർന്ന കി.മീ',
    driver: 'ഡ്രൈവർ',
    from: 'എവിടെ നിന്ന്',
    to: 'എവിടേക്ക്',
  },
  en: {
    title: 'BILL',
    billedTo: 'Billed to',
    period: 'Period',
    vehicle: 'Vehicle',
    ratePerTrip: 'Rate per trip',
    no: 'No.',
    date: 'Date',
    distance: 'Distance',
    amount: 'Amount',
    trips: 'Total trips',
    totalDistance: 'Total distance',
    total: 'Total amount',
    km: 'km',
    noTrips: 'No trips in this period',
    thanks: 'Thank you for your business',
    generated: 'Generated on',
    phone: 'Phone',
    page: 'Page',
    tripSheet: 'TRIP SHEET',
    startKm: 'Start km',
    endKm: 'End km',
    driver: 'Driver',
    from: 'From',
    to: 'To',
  },
};

const hasReading = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Lays out a contract bill on [doc] (a PDFKit document): the bill (dates and
 * amounts), then the month's trip sheet on its own page, turned sideways to
 * fit: driver, from and to, start and end meter reading and distance of every
 * trip, which customers ask for to check the distances. Distance is on the sheet only, next to the readings that
 * prove it.
 *
 * Leaves out the owner's trip notes: this is the customer's copy, and those
 * were internal ("രാവിലത്തെ ട്രിപ്പ്" printed on a client's bill).
 *
 * @param {object} data
 *   contract  {contractName, rate, contactPhone, vehicleId?: {vehicleNumber, model}}
 *   trips     [{tripDate, startKm, endKm, distance, tripRate, driverName,
 *              fromPlace, toPlace, vehicleId?: {vehicleNumber}}], oldest first
 *   owner     {name, phone} — who the bill is from
 *   lang      'ml' | 'en'
 *   startDate, endDate  optional billing period
 */
function buildContractBill(doc, { contract, trips, owner, lang = 'en', startDate, endDate }) {
  const L = LABELS[lang] || LABELS.en;
  const kit = pdfKit(doc, { lang, kmLabel: L.km });
  const { money, km } = kit;
  const vehicle = contract.vehicleId;
  const vehicleOf = (trip) => trip.vehicleId?.vehicleNumber || vehicle?.vehicleNumber || '—';

  const billedTo = {
    label: L.billedTo,
    value: contract.contractName,
    size: 14,
    note: contract.contactPhone ? `${L.phone}: ${contract.contactPhone}` : null,
  };
  const period = startDate && endDate
    ? { label: L.period, value: `${formatDate(startDate)} – ${formatDate(endDate)}` }
    : null;
  const vehicleItem = vehicle?.vehicleNumber ? { label: L.vehicle, value: vehicle.vehicleNumber } : null;

  // --------------------------------------------------------------- bill
  let y = kit.header(L.title, owner, L.phone);
  y = kit.pairs(
    [billedTo],
    [period, vehicleItem, { label: L.ratePerTrip, value: money(contract.rate) }],
    y
  ) + 24;

  y = kit.table(
    [
      { key: 'no', title: L.no, width: 50 },
      { key: 'date', title: L.date, width: 130 },
      { key: 'vehicle', title: L.vehicle, width: 170 },
      { key: 'amount', title: L.amount, width: null, align: 'right' },
    ],
    trips.map((trip, index) => ({
      no: String(index + 1),
      date: formatDate(trip.tripDate),
      vehicle: vehicleOf(trip),
      amount: money(trip.tripRate),
    })),
    y,
    { empty: L.noTrips }
  );

  const totalAmount = trips.reduce((sum, t) => sum + (t.tripRate || 0), 0);
  const totalDistance = trips.reduce((sum, t) => sum + (t.distance || 0), 0);
  y = kit.totals([
    { label: L.trips, value: String(trips.length) },
    { label: L.total, value: money(totalAmount), strong: true },
  ], y);
  kit.footer(L.thanks, L.generated, y);

  // --------------------------------------------------------- trip sheet
  // Only with trips: an empty sheet says nothing the bill didn't.
  if (trips.length) {
    doc.y = kit.newPage('landscape');
    y = kit.header(L.tripSheet, owner, L.phone);
    y = kit.pairs([billedTo], [period, vehicleItem], y) + 24;
    y = kit.table(
      [
        // Sized so a registration number and a date stay on one line; long
        // place names wrap within their column.
        { key: 'no', title: L.no, width: 34 },
        { key: 'date', title: L.date, width: 76 },
        { key: 'vehicle', title: L.vehicle, width: 100 },
        { key: 'driver', title: L.driver, width: 96 },
        { key: 'from', title: L.from, width: 118 },
        { key: 'to', title: L.to, width: 118 },
        { key: 'start', title: L.startKm, width: 66, align: 'right' },
        { key: 'end', title: L.endKm, width: 66, align: 'right' },
        { key: 'distance', title: L.distance, width: null, align: 'right' },
      ],
      trips.map((trip, index) => ({
        no: String(index + 1),
        date: formatDate(trip.tripDate),
        vehicle: vehicleOf(trip),
        driver: trip.driverName || '—',
        from: trip.fromPlace || '—',
        to: trip.toPlace || '—',
        start: hasReading(trip.startKm) ? kit.number(trip.startKm) : '—',
        end: hasReading(trip.endKm) ? kit.number(trip.endKm) : '—',
        distance: trip.distance ? km(trip.distance) : '—',
      })),
      y
    );
    y = kit.totals([
      { label: L.trips, value: String(trips.length) },
      { label: L.totalDistance, value: km(totalDistance), strong: true },
    ], y);
    kit.footer(null, L.generated, y);
  }

  return { totalAmount, totalDistance, tripCount: trips.length };
}

module.exports = { buildContractBill, LABELS };
