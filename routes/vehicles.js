const express = require('express');
const { serverError, pageAndLimit } = require('../utils/requestGuards');
const router = express.Router();
const Vehicle = require('../models/Vehicle');
const auth = require('../middleware/auth');
const { SHORT_NAME_MAX, tidyShortName } = require('../utils/vehicleName');
const mongoose = require('mongoose');
const { businessNow } = require('../utils/clock');
const { tripTotals, expenseTotals, withExpenses } = require('../services/businessSummary');
const { vehicleFuel } = require('../services/vehicleReport');

const DUPLICATE_NUMBER = 'ഈ നമ്പറിൽ ഒരു വാഹനം ഇതിനകം ഉണ്ട്';
const BAD_RATE = 'നിരക്ക് ശരിയായ സംഖ്യയായി നൽകുക';
const DUPLICATE_SHORT_NAME = 'ഈ ചുരുക്കപ്പേര് മറ്റൊരു വാഹനത്തിന് ഉണ്ട്. വേറൊന്ന് നൽകുക.';
const VEHICLE_NOT_FOUND = 'വാഹനം കണ്ടെത്തിയില്ല';
const LONG_SHORT_NAME = `ചുരുക്കപ്പേര് ${SHORT_NAME_MAX} അക്ഷരത്തിൽ കൂടരുത്`;

/**
 * The short name ("P1") in [body], as an update object: empty when the client
 * did not send one, so an app build that predates short names cannot wipe it
 * by saving the vehicle. Blank clears it. Null when it is too long.
 */
function shortNameFrom(body) {
  if (!('shortName' in body)) return {};
  const shortName = tidyShortName(body.shortName);
  if (shortName && shortName.length > SHORT_NAME_MAX) return null;
  return { shortName };
}

/**
 * The owner's own savari rates present in [body], as an update object.
 *
 * A key the client did not send is left out, so an app build that predates
 * own rates cannot wipe them by saving the vehicle. Blank or 0 means "use the
 * classification's rate" and is stored as null.
 *
 * Returns null when a value is not a usable number.
 */
function ownRatesFrom(body) {
  const rates = {};
  for (const key of ['fixedRateFor5Km', 'perKmRate', 'operationalCostPerKm', 'baseKm']) {
    if (!(key in body)) continue;
    const raw = body[key];
    if (raw === null || raw === '' || raw === undefined) {
      rates[key] = null;
      continue;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return null;
    // A base distance is 1 to 100 km (0 or blank clears it).
    if (key === 'baseKm' && value !== 0 && (value < 1 || value > 100)) return null;
    rates[key] = value === 0 ? null : value;
  }
  return rates;
}

/** Duplicate-key errors from the per-user vehicle number index. */
const isDuplicateNumber = (error) =>
  error?.code === 11000 && /numberKey|vehicleNumber/.test(error.message);

/** Duplicate-key errors from the per-user short name index. */
const isDuplicateShortName = (error) =>
  error?.code === 11000 && /shortNameKey/.test(error.message);

/** The 409 for a number or short name another vehicle has, or false. */
function duplicateResponse(res, error) {
  if (isDuplicateShortName(error)) {
    return res.status(409).json({ message: DUPLICATE_SHORT_NAME, field: 'shortName' });
  }
  if (isDuplicateNumber(error)) {
    return res.status(409).json({ message: DUPLICATE_NUMBER });
  }
  return false;
}

// Get all vehicles for authenticated user with pagination
router.get('/', auth, async (req, res) => {
  try {
    const { page, limit, offset } = pageAndLimit(req.query, 10);
    
    // Together, not one after the other.
    const [vehicles, total] = await Promise.all([
      Vehicle.find({ userId: req.user.id })
        .sort({ createdAt: -1 })
        .skip(offset)
        .limit(limit),
      Vehicle.countDocuments({ userId: req.user.id }),
    ]);
    
    res.json({
      vehicles,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
        hasNext: page < Math.ceil(total / limit),
        hasPrev: page > 1
      }
    });
  } catch (error) {
    serverError(res, error, req);
  }
});

// Add new vehicle
router.post('/', auth, async (req, res) => {
  try {
    const {
      vehicleNumber,
      model,
      manufacturer,
      insuranceExpiry,
      taxDate,
      testDate,
      pollutionDate,
      classificationId,
    } = req.body;

    if (!classificationId) {
      return res.status(400).json({ message: 'classificationId is required' });
    }

    const rates = ownRatesFrom(req.body);
    if (!rates) return res.status(400).json({ message: BAD_RATE });
    const shortName = shortNameFrom(req.body);
    if (!shortName) return res.status(400).json({ message: LONG_SHORT_NAME, field: 'shortName' });

    const vehicle = new Vehicle({
      vehicleNumber,
      model,
      manufacturer,
      insuranceExpiry,
      taxDate,
      testDate,
      pollutionDate,
      classificationId,
      ...rates,
      ...shortName,
      userId: req.user.id,
    });

    await vehicle.save();
    // Populate classification before responding
    await vehicle.populate('classificationId');
    res.status(201).json(vehicle);
  } catch (error) {
    if (duplicateResponse(res, error)) return;
    res.status(400).json({ message: 'Error creating vehicle' });
  }
});

// Update vehicle
router.put('/:id', auth, async (req, res) => {
  try {
    const {
      vehicleNumber,
      model,
      manufacturer,
      insuranceExpiry,
      taxDate,
      testDate,
      pollutionDate,
      classificationId,
    } = req.body;

    const rates = ownRatesFrom(req.body);
    if (!rates) return res.status(400).json({ message: BAD_RATE });
    const shortName = shortNameFrom(req.body);
    if (!shortName) return res.status(400).json({ message: LONG_SHORT_NAME, field: 'shortName' });

    const vehicle = await Vehicle.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      {
        vehicleNumber,
        model,
        manufacturer,
        insuranceExpiry,
        taxDate,
        testDate,
        pollutionDate,
        classificationId,
        ...rates,
        ...shortName,
      },
      { returnDocument: 'after', runValidators: true }
    ).populate('classificationId');

    if (!vehicle) {
      return res.status(404).json({ message: 'Vehicle not found' });
    }

    res.json(vehicle);
  } catch (error) {
    if (duplicateResponse(res, error)) return;
    res.status(400).json({ message: 'Error updating vehicle' });
  }
});

// ------------------------------------------------------------ RC lookup
//
// A vehicle's details from VAHAN (API Sathi), paid per lookup. The key stays
// on this server; see services/rcLookup.js.

const rc = require('../services/rcLookup');

const ymd = (d) => (d
  ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  : null);

/** A failed lookup, as the app shows it: message, code, and the call id. */
function rcFailed(res, error) {
  if (!(error instanceof rc.RcLookupError)) return serverError(res, error, 'RC lookup');
  return res.status(error.httpStatus).json({ message: error.message, code: error.code, callId: error.callId });
}

// For the add-vehicle form: what the RC says, nothing saved. Dates as
// "2027-08-20", the day itself, whatever the time zone.
router.post('/rc-lookup', auth, async (req, res) => {
  try {
    // force: "check VAHAN anyway" (paid), past a saved record still current.
    const found = await rc.lookup({
      userId: req.user.id, rcNumber: req.body?.rcNumber, source: 'form', force: req.body?.force === true
    });
    const { details } = found;
    const dates = {};
    for (const field of rc.DATE_NAMES) dates[field] = ymd(details.dates[field] || null);
    res.json({
      rcNumber: found.rcNumber,
      model: details.model,
      manufacturer: details.manufacturer,
      vehicleClass: details.vehicleClass,
      // One of the app's types ({ category, type }) or null: a suggestion.
      classification: details.classification,
      fuelType: details.fuelType,
      registrationDate: ymd(details.registrationDate),
      dates,
      owner: found.owner,
      info: found.info,
      sandbox: found.sandbox,
      // From the saved record (free), and when it was fetched.
      cached: found.cached,
      fetchedAt: found.fetchedAt,
      callId: found.callId
    });
  } catch (error) {
    rcFailed(res, error);
  }
});

// The refresh button on a saved vehicle: newer dates from the RC are saved
// (never older ones); says what changed, what stayed, what VAHAN lacks.
router.post('/:id/rc-refresh', auth, async (req, res) => {
  try {
    const result = await rc.refreshVehicle({
      userId: req.user.id, vehicleId: req.params.id, source: 'refresh', force: req.body?.force === true
    });
    res.json({
      vehicle: result.vehicle,
      applied: result.applied,
      sandbox: result.sandbox,
      cached: result.cached,
      fetchedAt: result.fetchedAt,
      owner: result.owner,
      callId: result.callId,
      changes: result.changes.map((c) => ({ field: c.field, from: ymd(c.from), to: ymd(c.to) })),
      same: result.same,
      older: result.older.map((o) => ({ field: o.field, saved: ymd(o.saved), fetched: ymd(o.fetched) })),
      missing: result.missing
    });
  } catch (error) {
    rcFailed(res, error);
  }
});

// One vehicle's month for its page in the app: the dashboard's figures
// (trips, takings, driver pay, costs by kind, profit) for this vehicle alone,
// and its km and fuel as the Telegram vehicle report gives them.
// ?year=&month= (1-12); the month running now when absent or not a month.
// ?day= (1-31): that one day of the month, as the dashboard takes it; fuel
// is then null, since fuel per km only means something over a month.
// Anything else for day is the whole month.
router.get('/:id/month', auth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: VEHICLE_NOT_FOUND });
    }
    const owned = await Vehicle.exists({ _id: req.params.id, userId: req.user.id });
    if (!owned) return res.status(404).json({ message: VEHICLE_NOT_FOUND });

    const now = businessNow();
    const askedYear = parseInt(req.query.year, 10);
    const askedMonth = parseInt(req.query.month, 10);
    const valid = askedYear >= 2000 && askedYear <= 2100 && askedMonth >= 1 && askedMonth <= 12;
    const year = valid ? askedYear : now.getFullYear();
    const month = valid ? askedMonth : now.getMonth() + 1;
    const lastDay = new Date(year, month, 0).getDate();
    const askedDay = parseInt(req.query.day, 10);
    const day = askedDay >= 1 && askedDay <= lastDay ? askedDay : null;
    const from = new Date(year, month - 1, day || 1, 0, 0, 0, 0);
    const to = new Date(year, month - 1, day || lastDay, 23, 59, 59, 999);
    const isCurrent = year === now.getFullYear() && month === now.getMonth() + 1;
    // Aggregations don't cast: the id as an ObjectId.
    const vehicleId = new mongoose.Types.ObjectId(req.params.id);
    const userId = req.user.id;

    const [trips, expenses, fuel] = await Promise.all([
      tripTotals({ userId, vehicleId, tripDate: { $gte: from, $lte: to } }),
      expenseTotals({ userId, vehicleId, expenseDate: { $gte: from, $lte: to } }),
      day ? null : vehicleFuel(userId, vehicleId, year, month, { now })
    ]);
    // isCurrent is said once, beside the month.
    const fuelFigures = fuel ? { ...fuel } : null;
    if (fuelFigures) delete fuelFigures.isCurrent;
    res.json({ year, month, day, isCurrent, totals: withExpenses(trips, expenses), fuel: fuelFigures });
  } catch (error) {
    serverError(res, error, req);
  }
});

// The vehicle's saved RC record (owner, RTO, insurer...): never a paid
// lookup. { record: null } until it has one.
router.get('/:id/rc', auth, async (req, res) => {
  try {
    const found = await rc.recordForVehicle({ userId: req.user.id, vehicleId: req.params.id });
    if (!found) return res.json({ record: null });
    const dates = {};
    for (const field of rc.DATE_NAMES) dates[field] = ymd(found.details.dates[field] || null);
    res.json({
      record: {
        rcNumber: found.rcNumber,
        model: found.details.model,
        manufacturer: found.details.manufacturer,
        vehicleClass: found.details.vehicleClass,
        fuelType: found.details.fuelType,
        registrationDate: ymd(found.details.registrationDate),
        dates,
        owner: found.owner,
        info: found.info,
        fetchedAt: found.fetchedAt
      }
    });
  } catch (error) {
    rcFailed(res, error);
  }
});

// Delete vehicle
router.delete('/:id', auth, async (req, res) => {
  try {
    const vehicle = await Vehicle.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    
    if (!vehicle) {
      return res.status(404).json({ message: 'Vehicle not found' });
    }
    // Its saved RC record holds the owner's name and address: it goes too.
    await rc.forgetRecord(req.user.id, vehicle.vehicleNumber);

    res.json({ message: 'Vehicle deleted successfully' });
  } catch (error) {
    res.status(400).json({ message: 'Error deleting vehicle' });
  }
});

module.exports = router;