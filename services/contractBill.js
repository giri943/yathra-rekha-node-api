const { pdfKit, formatDate, periodText } = require('./pdf/kit');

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
    amountDue: 'അടയ്ക്കേണ്ട തുക',
    totalDue: 'ആകെ അടയ്ക്കേണ്ട തുക',
    rate: 'നിരക്ക്',
    day: 'ദിവസം',
    tripsTitle: 'യാത്രകൾ',
    distanceKm: 'ദൂരം (കി.മീ)',
    tripCount: (n) => `ആകെ ${n} യാത്രകൾ`,
  },
  en: {
    title: 'Bill',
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
    tripSheet: 'Trip sheet',
    startKm: 'Start km',
    endKm: 'End km',
    driver: 'Driver',
    from: 'From',
    to: 'To',
    amountDue: 'Amount due',
    totalDue: 'Total amount due',
    rate: 'Rate',
    day: 'Day',
    tripsTitle: 'Trips',
    distanceKm: 'Distance (km)',
    tripCount: (n) => `${n} trips`,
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
 * The vehicle has a column only when the trips used more than one; one
 * vehicle is said once, in the strip at the top.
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
  const kit = pdfKit(doc, { lang, kmLabel: L.km, owner });
  const { money, km } = kit;
  const vehicle = contract.vehicleId;
  const vehicleOf = (trip) => trip.vehicleId?.vehicleNumber || vehicle?.vehicleNumber || '—';
  const vehicles = [...new Set(trips.map(vehicleOf).filter((v) => v !== '—'))];
  const manyVehicles = vehicles.length > 1;
  const oneVehicle = manyVehicles ? null : (vehicles[0] || vehicle?.vehicleNumber || null);

  const totalAmount = trips.reduce((sum, t) => sum + (t.tripRate || 0), 0);
  const totalDistance = trips.reduce((sum, t) => sum + (t.distance || 0), 0);

  const range = startDate && endDate ? `${formatDate(startDate)} – ${formatDate(endDate)}` : null;
  const when = periodText(startDate, endDate, lang);
  const mid = [contract.contractName, when].filter(Boolean).join(' • ');
  const billedTo = {
    label: L.billedTo,
    value: contract.contractName,
    note: contract.contactPhone ? `${L.phone} ${contract.contactPhone}` : null,
  };
  const vehicleCell = oneVehicle ? { label: L.vehicle, value: oneVehicle, figures: false, flex: 1.2 } : null;
  const periodCell = range ? { label: L.period, value: range, flex: 1.7 } : null;

  // --------------------------------------------------------------- bill
  let y = kit.band(L.title, when, mid);
  y = kit.lead(billedTo, { label: L.amountDue, value: money(totalAmount) }, y) + 16;
  y = kit.strip([
    periodCell,
    vehicleCell,
    { label: L.ratePerTrip, value: money(contract.rate) },
    { label: L.trips, value: String(trips.length) },
  ], y);
  y = kit.section(L.tripsTitle, y + 18);

  y = kit.table(
    [
      { key: 'no', title: L.no, width: 30, mixed: true },
      { key: 'date', title: L.date, width: 84, mixed: true },
      { key: 'day', title: L.day, width: manyVehicles ? 80 : 110 },
      manyVehicles ? { key: 'vehicle', title: L.vehicle, width: 120 } : null,
      { key: 'amount', title: L.amount, width: null, align: 'right', mixed: true },
    ].filter(Boolean),
    trips.map((trip, index) => ({
      no: String(index + 1),
      date: formatDate(trip.tripDate),
      day: kit.weekday(trip.tripDate),
      vehicle: vehicleOf(trip),
      amount: money(trip.tripRate),
    })),
    y,
    // The totals (two lines, the card) and the thanks below them.
    { empty: L.noTrips, tail: 12 + 2 * 19 + 8 + 46 + 44 }
  );

  // "12 × ₹1,800" only when every trip was charged the contract's rate.
  const sameRate = trips.length > 0 && trips.every((t) => t.tripRate === contract.rate);
  y = kit.totals([
    { label: L.trips, value: String(trips.length) },
    sameRate ? { label: L.rate, value: `${trips.length} × ${money(contract.rate)}` } : null,
  ].filter(Boolean), { label: L.totalDue, value: money(totalAmount) }, y);
  kit.thanks(L.thanks, y);

  // --------------------------------------------------------- trip sheet
  // Only with trips: an empty sheet says nothing the bill didn't.
  if (trips.length) {
    kit.newPage('landscape', { band: false });
    y = kit.band(L.tripSheet, when, mid);
    y = kit.strip([
      { label: L.billedTo, value: contract.contractName, flex: 1.6, figures: false },
      vehicleCell,
      periodCell && { ...periodCell, flex: 1.4 },
      { label: L.trips, value: String(trips.length) },
      { label: L.totalDistance, value: km(totalDistance) },
    ], y) + 14;

    // Sized so a date and the readings stay on one line; place names share
    // what is left and wrap within their column.
    const fixed = [
      { key: 'no', title: L.no, width: 28, mixed: true },
      { key: 'date', title: L.date, width: 72, mixed: true },
      manyVehicles ? { key: 'vehicle', title: L.vehicle, width: 92 } : null,
      { key: 'driver', title: L.driver, width: 104 },
    ].filter(Boolean);
    const readings = [
      { key: 'start', title: L.startKm, width: 70, align: 'right', mixed: true },
      { key: 'end', title: L.endKm, width: 70, align: 'right', mixed: true },
      { key: 'distance', title: L.distanceKm, width: 66, align: 'right', mixed: true },
    ];
    const used = [...fixed, ...readings].reduce((sum, c) => sum + c.width, 0);
    const place = (kit.width - used) / 2;
    y = kit.table(
      [
        ...fixed,
        { key: 'from', title: L.from, width: place },
        { key: 'to', title: L.to, width: place },
        ...readings,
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
        distance: trip.distance ? kit.number(trip.distance) : '—',
      })),
      y,
      { total: { from: L.tripCount(trips.length), distance: kit.number(totalDistance) } }
    );
  }

  kit.finish();
  return { totalAmount, totalDistance, tripCount: trips.length };
}

module.exports = { buildContractBill, LABELS };
