const Trip = require('../models/Trip');

/// Where a trip started and where it went, which the trip sheet handed in
/// with a contract bill must show. Typed in either language: Malayalam and
/// English names are kept exactly as written, only spacing is tidied.

const PLACE_MAX = 60;

const PLACE_REQUIRED = 'എവിടെ നിന്ന്, എവിടേക്ക് എന്ന് ചേർക്കുക. ട്രിപ്പ് ഷീറ്റിൽ ഇത് വേണം.';
const PLACE_TOO_LONG = `സ്ഥലപ്പേര് ${PLACE_MAX} അക്ഷരത്തിൽ കൂടരുത്.`;

/** [value] trimmed with inner runs of spaces made one, or '' if not text. */
function cleanPlace(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * What is wrong with a trip's from and to, or null. [trip] is the trip as it
 * will be saved: for an edit, the stored trip with the changes applied.
 */
function placeProblem(trip) {
  const from = cleanPlace(trip.fromPlace);
  const to = cleanPlace(trip.toPlace);
  if (!from || !to) return PLACE_REQUIRED;
  if (from.length > PLACE_MAX || to.length > PLACE_MAX) return PLACE_TOO_LONG;
  return null;
}

/** Tidies the fromPlace/toPlace that [tripData] has, in place. */
function tidyPlaces(tripData) {
  for (const key of ['fromPlace', 'toPlace']) {
    if (key in tripData) tripData[key] = cleanPlace(tripData[key]);
  }
}

/**
 * From and to of the contract's last trip that has them, as
 * { fromPlace, toPlace, tripDate }, or null. Contract trips mostly run the
 * same route, so the next one starts filled in with it. With [before], only
 * trips dated before it count, as for the start km; when none of those has
 * a route, the latest one does.
 */
async function lastPlaces(userId, contractId, before) {
  const filter = {
    userId,
    contractId,
    fromPlace: { $nin: [null, ''] },
    toPlace: { $nin: [null, ''] },
  };
  const find = (f) => Trip.findOne(f)
    .sort({ tripDate: -1, createdAt: -1 })
    .select('fromPlace toPlace tripDate')
    .lean();
  let trip = await find(before ? { ...filter, tripDate: { $lt: before } } : filter);
  // A trip entered for a day before any trip had a route (from and to are
  // new): the contract's latest route is still the best guess.
  if (!trip && before) trip = await find(filter);
  if (!trip) return null;
  return { fromPlace: trip.fromPlace, toPlace: trip.toPlace, tripDate: trip.tripDate };
}

/**
 * The driver of the contract's last trip (with a driver) before [before], as
 * { driverId, driverName, driverSalary, isDriverSalaryManual }, or null. A
 * contract run usually has the same driver, so the trip form picks him when
 * the contract is chosen. Any trip counts, not only those with a route:
 * trips from before routes were recorded still name their driver.
 */
async function lastDriver(userId, contractId, before) {
  const filter = { userId, contractId, driverName: { $nin: [null, ''] } };
  const find = (f) => Trip.findOne(f)
    .sort({ tripDate: -1, createdAt: -1 })
    .select('driverId driverName driverSalary isDriverSalaryManual')
    .lean();
  let trip = await find(before ? { ...filter, tripDate: { $lt: before } } : filter);
  if (!trip && before) trip = await find(filter);
  if (!trip) return null;
  return {
    driverId: trip.driverId ? String(trip.driverId) : null,
    driverName: trip.driverName,
    driverSalary: typeof trip.driverSalary === 'number' ? trip.driverSalary : null,
    isDriverSalaryManual: trip.isDriverSalaryManual === true,
  };
}

module.exports = {
  PLACE_MAX, PLACE_REQUIRED, PLACE_TOO_LONG, cleanPlace, placeProblem, tidyPlaces, lastPlaces,
  lastDriver,
};
