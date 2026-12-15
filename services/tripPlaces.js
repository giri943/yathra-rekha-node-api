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
 * trips dated before it count, as for the start km.
 */
async function lastPlaces(userId, contractId, before) {
  const filter = {
    userId,
    contractId,
    fromPlace: { $nin: [null, ''] },
    toPlace: { $nin: [null, ''] },
  };
  if (before) filter.tripDate = { $lt: before };
  const trip = await Trip.findOne(filter)
    .sort({ tripDate: -1, createdAt: -1 })
    .select('fromPlace toPlace tripDate')
    .lean();
  if (!trip) return null;
  return { fromPlace: trip.fromPlace, toPlace: trip.toPlace, tripDate: trip.tripDate };
}

module.exports = {
  PLACE_MAX, PLACE_REQUIRED, PLACE_TOO_LONG, cleanPlace, placeProblem, tidyPlaces, lastPlaces,
};
