const Trip = require('../models/Trip');

/**
 * The vehicle's last trip with an end reading, as { endKm, tripDate }, or
 * null. The next trip usually starts where that one ended.
 *
 * With [before], only trips dated before it count, so a trip entered late
 * for an earlier day starts from the reading of that day, not today's.
 * Trips on the same date are ordered by when they were saved.
 */
async function lastReading(userId, vehicleId, before) {
  const filter = { userId, vehicleId, endKm: { $ne: null } };
  if (before) filter.tripDate = { $lt: before };
  const trip = await Trip.findOne(filter)
    .sort({ tripDate: -1, createdAt: -1 })
    .select('endKm tripDate')
    .lean();
  if (typeof trip?.endKm !== 'number') return null;
  return { endKm: trip.endKm, tripDate: trip.tripDate };
}

/** Just the reading, or null. */
async function lastEndKm(userId, vehicleId, before) {
  const last = await lastReading(userId, vehicleId, before);
  return last ? last.endKm : null;
}

module.exports = { lastReading, lastEndKm };
