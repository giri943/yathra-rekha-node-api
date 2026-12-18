// A trip's money, worked out exactly as the app's trip form does
// (yathra-rekha-app lib/pages/trip_form_page.dart and
// lib/services/trip_service.dart), for trips entered from Telegram.
//
// Keep the two in step: a change to a formula in the app needs the same
// change here, and test/trip-math.test.js pins the shared examples.

/** The driver's share of what was charged (TripService.driverSalaryShare). */
const DRIVER_SHARE = 0.25;

/**
 * A savari base fare covers this many km unless the vehicle says otherwise
 * (its own base fare with its own baseKm); past it, every km is charged.
 */
const BASE_KM = 5;

/** An owner-set rate counts only when above 0 (Vehicle._own in the app). */
const own = (value) => (typeof value === 'number' && value > 0 ? value : null);

/**
 * The rates a vehicle is priced at: the owner's own, else its type's
 * (classificationId, populated), else 0, as Vehicle in the app.
 */
function vehicleRates(vehicle) {
  const type = vehicle && typeof vehicle.classificationId === 'object'
    ? vehicle.classificationId
    : null;
  return {
    fixedRateFor5Km: own(vehicle?.fixedRateFor5Km) ?? type?.savariPricing?.fixedRateFor5Km ?? 0,
    perKmRate: own(vehicle?.perKmRate) ?? type?.savariPricing?.perKmRate ?? 0,
    // His own base distance goes with his own base fare only: a type's
    // default fare is a 5 km price, and stretching it to 10 km would
    // undercharge (Vehicle.baseKm in the app).
    baseKm: own(vehicle?.fixedRateFor5Km) !== null && own(vehicle?.baseKm) !== null
      ? vehicle.baseKm
      : BASE_KM,
    operationalCostPerKm: own(vehicle?.operationalCostPerKm) ?? type?.operationalCostPerKm ?? 0
  };
}

/**
 * TripService.calculateSavariRate, rounded to whole rupees as the form shows
 * it: the base fare up to [baseKm], then every km past it at the km rate.
 */
function savariFare(distance, fixedRateFor5Km, perKmRate, baseKm = BASE_KM) {
  const fare = distance <= baseKm
    ? fixedRateFor5Km
    : fixedRateFor5Km + (distance - baseKm) * perKmRate;
  return Math.round(fare);
}

const driverShare = (chargedFare) => Math.round(chargedFare * DRIVER_SHARE);

/**
 * Everything a trip stores about its money and distance, from what was
 * entered. [draft]:
 *   type 'contract' | 'savari', startKm, endKm (numbers or null),
 *   fare (before discount), discountPercent (savari only),
 *   salary + salaryManual (a typed driver's pay; else 25% of the charge).
 * [rates] from vehicleRates(); [contract] for contract trips.
 */
function tripMoney(draft, { rates, contract = null }) {
  const isContract = draft.type === 'contract';
  const start = typeof draft.startKm === 'number' ? draft.startKm : null;
  const end = typeof draft.endKm === 'number' ? draft.endKm : null;
  const distance = start !== null && end !== null && end > start ? end - start : null;

  const fullFare = Math.max(0, Number(draft.fare) || 0);
  const percent = isContract ? 0 : Math.min(100, Math.max(0, Number(draft.discountPercent) || 0));
  const discountAmount = Math.round(fullFare * percent / 100);
  const chargedFare = fullFare - discountAmount;

  const salary = draft.salaryManual
    ? Math.max(0, Number(draft.salary) || 0)
    : driverShare(chargedFare);

  // Contract trips past the contract's average: fuel and wear the owner
  // absorbs, since the pay is fixed. A shorter trip earns no credit.
  const average = isContract ? contract?.averageDistance ?? null : null;
  const excessKm = isContract && distance !== null && average > 0 && distance > average
    ? distance - average
    : 0;
  const excessCost = Math.round(excessKm * rates.operationalCostPerKm);
  const measured = isContract && distance !== null;

  return {
    fullFare,
    discountPercent: percent,
    discountAmount,
    chargedFare,
    salary,
    distance,
    excessKm,
    excessCost,
    ownerTakeHome: chargedFare - salary - excessCost,
    // The fields saved on the trip, as the app's form saves them.
    fields: {
      tripRate: chargedFare,
      discountPercent: discountAmount > 0 ? percent : null,
      fareBeforeDiscount: discountAmount > 0 ? fullFare : null,
      driverSalary: salary,
      isDriverSalaryManual: Boolean(draft.salaryManual),
      startKm: start,
      endKm: end,
      distance,
      fixedRateUsed: isContract ? null : rates.fixedRateFor5Km,
      perKmRateUsed: isContract ? null : rates.perKmRate,
      baseKmUsed: isContract ? null : rates.baseKm ?? BASE_KM,
      additionalKm: !isContract && distance !== null && distance > (rates.baseKm ?? BASE_KM)
        ? distance - (rates.baseKm ?? BASE_KM)
        : null,
      averageDistanceUsed: measured ? average : null,
      operationalCostUsed: measured ? rates.operationalCostPerKm : null,
      excessKm: measured ? excessKm : null,
      excessCost: measured ? excessCost : null,
      ownerTakeHome: chargedFare - salary - excessCost
    }
  };
}

module.exports = { DRIVER_SHARE, BASE_KM, vehicleRates, savariFare, driverShare, tripMoney };
