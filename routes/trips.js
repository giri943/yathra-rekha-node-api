const express = require('express');
const router = express.Router();
const Trip = require('../models/Trip');
const Contract = require('../models/Contract');
const Vehicle = require('../models/Vehicle');
const Driver = require('../models/Driver');
const Expense = require('../models/Expense');
const auth = require('../middleware/auth');
const { queryFrom, containsRegex, vehicleIdsMatching } = require('../utils/search');
const { startOfBusinessToday } = require('../utils/clock');
const { sameName } = require('../utils/names');
const mongoose = require('mongoose');
const { keepForUndo } = require('../services/undo');
const { lastReading } = require('../services/lastKm');
const { placeProblem, tidyPlaces, lastPlaces, lastDriver } = require('../services/tripPlaces');
const {
  pageAndLimit, withoutProtected, clientRequestIdOf, foreignReference, serverError
} = require('../utils/requestGuards');

const KM_REQUIRED = 'തുടങ്ങിയതും തീർന്നതുമായ കി.മീ ചേർക്കുക. കരാർ ബില്ലിനൊപ്പമുള്ള ട്രിപ്പ് ഷീറ്റിൽ ഇത് വേണം.';
const KM_ORDER = 'തീർന്ന കി.മീ തുടങ്ങിയ കി.മീ-യേക്കാൾ കൂടുതലാവണം.';
const DUPLICATE_TRIP = 'ഈ വാഹനത്തിന് ഇതേ ദിവസം ഇതേ തുടക്ക കി.മീ-ൽ ഒരു യാത്ര ഇതിനകം ചേർത്തിട്ടുണ്ട്.';

/**
 * A trip of this account already saved for the same vehicle, day and start
 * km: almost always the same trip entered twice (Save tapped again on a slow
 * connection, or entered on two phones). Null when there is none.
 */
async function sameTripAlready(userId, tripData) {
  if (!isReading(tripData.startKm) || !mongoose.isValidObjectId(tripData.vehicleId)) return null;
  const day = new Date(tripData.tripDate);
  if (Number.isNaN(day.getTime())) return null;
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
  return Trip.findOne({
    userId,
    vehicleId: tripData.vehicleId,
    startKm: Number(tripData.startKm),
    tripDate: { $gte: start, $lt: end }
  }).select('clientName tripDate startKm endKm tripRate tripType').lean();
}

/** The trip as saved, populated as the list shows it. */
const savedTrip = (filter) => Trip.findOne(filter)
  .populate('contractId', 'contractName rate averageDistance')
  .populate(VEHICLE_NUMBER);

/**
 * A listed trip's or contract's vehicle, by number, short name and model. The app reads
 * only the number from it (rates and type come from the vehicles list), so
 * the vehicle's type is not looked up: that lookup was one more database
 * round trip after the vehicles one, on every page of trips.
 */
const VEHICLE_NUMBER = {
  path: 'vehicleId',
  select: 'vehicleNumber shortName model',
  options: { excludeClassification: true },
};

const isReading = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * What is wrong with a trip's meter readings, or null. Every trip needs a
 * start and end reading now: savari fares are worked out from them, and a
 * contract bill's trip sheet lists them. [trip] is the trip as it will be
 * saved (for an edit, the stored trip with the changes applied).
 */
function kmProblem(trip) {
  if (!isReading(trip.startKm) || !isReading(trip.endKm)) return KM_REQUIRED;
  if (trip.endKm <= trip.startKm) return KM_ORDER;
  return null;
}

const DRIVER_NOT_FOUND = 'ഈ ഡ്രൈവറെ കണ്ടെത്തിയില്ല. ഡ്രൈവറെ വീണ്ടും തിരഞ്ഞെടുക്കുക.';

/**
 * Sets driverId and driverName on [tripData] from whichever the app sent.
 *
 * With a driverId, the driver must be this user's, and the name is taken
 * from the driver record so the two can never disagree. An older app sends
 * only a name: it is matched to the one driver of that name, if there is one.
 * Returns an error message, or null.
 */
async function resolveDriver(userId, tripData) {
  if (tripData.driverId) {
    const driver = await Driver.findOne({ _id: tripData.driverId, userId }).select('name').lean()
      .catch(() => null); // A malformed id is "not found", not a 500.
    if (!driver) return DRIVER_NOT_FOUND;
    tripData.driverName = driver.name;
    return null;
  }

  delete tripData.driverId; // null or '' from the app: leave it unset.
  if (tripData.driverName) {
    const drivers = await Driver.find({ userId }).select('name').lean();
    const matches = drivers.filter((d) => sameName(d.name, tripData.driverName));
    if (matches.length === 1) tripData.driverId = matches[0]._id;
  }
  return null;
}

/**
 * Where the vehicle's last trip ended, for the trip form to start the next
 * one from. With ?date= (the new trip's date, as the app sends dates), only
 * trips up to the end of that day count. Another user's vehicle simply has
 * no trips here.
 */
router.get('/last-km', auth, async (req, res) => {
  try {
    const { vehicleId, date } = req.query;
    if (!mongoose.isValidObjectId(vehicleId)) {
      return res.status(400).json({ message: 'വാഹനം തിരഞ്ഞെടുക്കുക.' });
    }
    const before = dayAfter(date);
    if (before === 'invalid') return res.status(400).json({ message: 'തീയതി ശരിയല്ല.' });
    const last = await lastReading(req.user.id, vehicleId, before);
    res.json(last || { endKm: null, tripDate: null });
  } catch (error) {
    serverError(res, error, 'last km');
  }
});

/** The day after [date] (as the app sends dates), or null / 'invalid'. */
function dayAfter(date) {
  if (!date) return null;
  const day = new Date(date);
  if (Number.isNaN(day.getTime())) return 'invalid';
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
}

/**
 * From and to of the contract's last trip, for the trip form to start the
 * next one with. ?date= limits it to trips up to that day, as for last-km.
 * The driver of its last trip comes too (driverId, driverName, driverSalary,
 * isDriverSalaryManual), looked up alongside: an older app ignores them.
 */
router.get('/last-places', auth, async (req, res) => {
  try {
    const { contractId, date } = req.query;
    if (!mongoose.isValidObjectId(contractId)) {
      return res.status(400).json({ message: 'കരാർ തിരഞ്ഞെടുക്കുക.' });
    }
    const before = dayAfter(date);
    if (before === 'invalid') return res.status(400).json({ message: 'തീയതി ശരിയല്ല.' });
    const [last, driver] = await Promise.all([
      lastPlaces(req.user.id, contractId, before),
      lastDriver(req.user.id, contractId, before),
    ]);
    res.json({ ...(last || { fromPlace: null, toPlace: null, tripDate: null }), ...(driver || {}) });
  } catch (error) {
    serverError(res, error, 'last places');
  }
});

/**
 * Totals for each day with trips in [startDate, endDate] (at most 62 days),
 * for the day headings of the trips list: the list loads ten trips at a time,
 * so it cannot add a day up itself. Profit is worked out as the dashboard
 * does it: income less driver salary less the day's other expenses. With
 * ?tripType=contract|savari only those trips count, and expenses (which
 * belong to no trip type) are left out.
 */
router.get('/days', auth, async (req, res) => {
  try {
    const from = new Date(req.query.startDate);
    const to = new Date(req.query.endDate);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) {
      return res.status(400).json({ message: 'തീയതി ശരിയല്ല.' });
    }
    to.setHours(23, 59, 59, 999);
    if (to - from > 62 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ message: 'രണ്ടു മാസത്തിൽ കൂടുതൽ ഒന്നിച്ച് കാണിക്കാനാവില്ല.' });
    }
    const type = ['contract', 'savari'].includes(req.query.tripType) ? req.query.tripType : null;
    if (req.query.tripType && !type) {
      return res.status(400).json({ message: 'യാത്രയുടെ തരം ശരിയല്ല.' });
    }

    const userId = req.user.id;
    // Stored dates are the owner's wall clock read in the server's own zone
    // (utils/clock.js), so the day is counted in the server's zone too.
    const offset = -from.getTimezoneOffset();
    const timezone = `${offset < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}${String(Math.abs(offset) % 60).padStart(2, '0')}`;
    const dayOf = (field) => ({ $dateToString: { format: '%Y-%m-%d', date: field, timezone } });
    const day = dayOf('$tripDate');
    const tripMatch = { userId, tripDate: { $gte: from, $lte: to }, ...(type ? { tripType: type } : {}) };
    const [trips, expenses] = await Promise.all([
      Trip.aggregate([
        { $match: tripMatch },
        { $group: {
          _id: day,
          tripCount: { $sum: 1 },
          contractTripCount: { $sum: { $cond: [{ $eq: ['$tripType', 'contract'] }, 1, 0] } },
          savariTripCount: { $sum: { $cond: [{ $eq: ['$tripType', 'savari'] }, 1, 0] } },
          revenue: { $sum: '$tripRate' },
          driverSalary: { $sum: '$driverSalary' },
          distance: { $sum: { $ifNull: ['$distance', 0] } },
        } },
      ]),
      type ? [] : Expense.aggregate([
        { $match: { userId, expenseDate: { $gte: from, $lte: to } } },
        { $group: {
          _id: dayOf('$expenseDate'),
          amount: { $sum: '$amount' },
          count: { $sum: 1 },
        } },
      ]),
    ]);

    const spent = new Map(expenses.map((e) => [e._id, e]));
    const days = trips
      .map((t) => {
        const other = spent.get(t._id);
        const otherExpense = other ? other.amount : 0;
        return {
          date: t._id,
          tripCount: t.tripCount,
          contractTripCount: t.contractTripCount,
          savariTripCount: t.savariTripCount,
          revenue: t.revenue,
          driverSalary: t.driverSalary,
          distance: t.distance,
          otherExpense,
          otherExpenseCount: other ? other.count : 0,
          profit: t.revenue - t.driverSalary - otherExpense,
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date));
    res.json({ days, expensesIncluded: !type });
  } catch (error) {
    serverError(res, error, 'trip days');
  }
});

// Get trips page data (trips + contracts + vehicles) in single call
router.get('/', auth, async (req, res) => {
  try {
    const { page, limit, offset } = pageAndLimit(req.query, 10);

    // Build filter query
    const filter = { userId: req.user.id };
    if (req.query.tripType) {
      filter.tripType = req.query.tripType;
    }
    if (req.query.vehicleId) {
      filter.vehicleId = req.query.vehicleId;
    }
    if (req.query.contractId) {
      filter.contractId = req.query.contractId;
    }
    if (req.query.driverId) {
      filter.driverId = req.query.driverId;
    }
    if (req.query.salaryPaid) {
      filter.driverSalaryPaid = req.query.salaryPaid === 'true';
    }
    if (req.query.startDate || req.query.endDate) {
      filter.tripDate = {};
      if (req.query.startDate) {
        filter.tripDate.$gte = new Date(req.query.startDate);
      }
      if (req.query.endDate) {
        const endDate = new Date(req.query.endDate);
        endDate.setHours(23, 59, 59, 999);
        filter.tripDate.$lte = endDate;
      }
    }

    // Free-text search: client, phone, driver, notes, vehicle number or
    // contract name. The app sends no date range with it, so it spans every
    // month — "when did I last drive Fathima?" has no month to pick.
    const q = queryFrom(req);

    // The page of trips. A search first finds the vehicles and contracts it
    // names; that runs alongside the lists below instead of before them.
    const tripsAndTotal = (async () => {
      if (q) {
        const rx = containsRegex(q);
        const [vehicleIds, contractIds] = await Promise.all([
          vehicleIdsMatching(Vehicle, req.user.id, q),
          Contract.distinct('_id', { userId: req.user.id, contractName: rx }),
        ]);
        filter.$or = [
          { clientName: rx },
          { clientMobile: rx },
          { driverName: rx },
          { notes: rx },
          { fromPlace: rx },
          { toPlace: rx },
          { vehicleId: { $in: vehicleIds } },
          { contractId: { $in: contractIds } },
        ];
      }
      return Promise.all([
        Trip.find(filter)
          .populate('contractId', 'contractName rate averageDistance')
          .populate(VEHICLE_NUMBER)
          // By the day the trip happened, not the day it was typed in: the app
          // groups this list under day headings, and a trip entered a few days
          // late used to land at the top, splitting its day into two groups.
          .sort({ tripDate: -1, createdAt: -1 })
          .skip(offset)
          .limit(limit),
        Trip.countDocuments(filter),
      ]);
    })();

    // A contract stays usable through the whole of its last day. Its end date
    // is stored as that day's midnight, so "after now" dropped it from the
    // trip form on the very day the contracts screen still showed it active.
    const startOfToday = startOfBusinessToday();

    // Execute all queries in parallel
    const [[trips, total], contracts, vehicles, drivers] = await Promise.all([
      tripsAndTotal,
      Contract.find({ userId: req.user.id, contractEndDate: { $gte: startOfToday } })
        .populate(VEHICLE_NUMBER)
        .sort({ createdAt: -1 }),
      Vehicle.find({ userId: req.user.id })
        .sort({ createdAt: -1 }),
      Driver.find({ userId: req.user.id })
        .sort({ name: 1 })
    ]);
    
    res.json({
      trips,
      contracts,
      vehicles,
      drivers,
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
    serverError(res, error, 'GET /trips');
  }
});

// Add new trip
router.post('/', auth, async (req, res) => {
  try {
    // createdAt is kept: the app sends when the trip was entered, and the
    // salary screen compares against it. Ids and ownership are the server's.
    const { createdAt } = req.body || {};
    const tripData = {
      ...withoutProtected(req.body),
      ...(createdAt !== undefined ? { createdAt } : {}),
      userId: req.user.id
    };
    // "Add it anyway", from the app's duplicate question.
    const allowDuplicate = tripData.allowDuplicate === true;
    delete tripData.allowDuplicate;

    // Sent again (saved offline, or the answer to the first attempt never
    // arrived): the trip already saved is the answer.
    const clientRequestId = clientRequestIdOf(req.body);
    delete tripData.clientRequestId;
    if (clientRequestId) tripData.clientRequestId = clientRequestId;

    // Remove contractId if it's null or "null" string for savari trips
    if (tripData.tripType === 'savari' || !tripData.contractId || tripData.contractId === 'null') {
      delete tripData.contractId;
    }

    // Checks that need no database first.
    const kmError = kmProblem(tripData);
    let placeError = null;
    if (!kmError) {
      tidyPlaces(tripData);
      placeError = placeProblem(tripData);
    }
    const formError = kmError || placeError;

    // Auto-calculate distance for all trips with km data
    if (!formError && isReading(tripData.startKm) && isReading(tripData.endKm)) {
      tripData.distance = tripData.endKm - tripData.startKm;
    }

    // The database checks do not depend on one another, so they go together:
    // one round trip instead of five in a row. Every one of them was a full
    // trip to the database and back, and from far away that added up to
    // seconds per save. Answered in the order they used to run.
    const [already, foreign, driverError, existing] = await Promise.all([
      clientRequestId ? savedTrip({ userId: req.user.id, clientRequestId }) : null,
      formError ? null : foreignReference(req.user.id, [
        [Vehicle, tripData.vehicleId],
        [Contract, tripData.contractId]
      ]),
      formError ? null : resolveDriver(req.user.id, tripData),
      formError || allowDuplicate ? null : sameTripAlready(req.user.id, tripData),
    ]);
    if (already) return res.status(200).json(already);
    if (formError) return res.status(400).json({ message: formError });
    if (foreign) return res.status(400).json({ message: foreign });
    if (driverError) return res.status(400).json({ message: driverError });
    if (existing) {
      return res.status(409).json({ code: 'DUPLICATE_TRIP', message: DUPLICATE_TRIP, existing });
    }

    let saved;
    try {
      saved = await new Trip(tripData).save();
    } catch (error) {
      // The same app id saved by a request running alongside this one.
      if (error.code === 11000 && clientRequestId) {
        const again = await savedTrip({ userId: req.user.id, clientRequestId });
        if (again) return res.status(200).json(again);
      }
      throw error;
    }

    // Filled in as the list shows it, without reading the trip back first.
    await saved.populate([
      { path: 'contractId', select: 'contractName rate averageDistance' },
      VEHICLE_NUMBER
    ]);
    res.status(201).json(saved);
  } catch (error) {
    console.error('POST /trips failed:', error.message);
    res.status(400).json({ message: error.message });
  }
});

// Settle a driver's outstanding salary in one go.
//
// By driverId. A name alone (an older app, or a debt made only of trips saved
// before driver ids) matches by name, as it always did. Same window as the
// dashboard's "owed" figure, so exactly the trips the owner was shown.
router.post('/settle-salary', auth, async (req, res) => {
  try {
    const { driverId, driverName, until, createdBefore } = req.body;
    const filter = { userId: req.user.id, driverSalaryPaid: false };
    if (driverId && typeof driverId !== 'string') {
      return res.status(400).json({ message: 'driverId must be text' });
    }
    if (driverId) {
      filter.driverId = driverId;
    } else if (driverName && typeof driverName === 'string') {
      filter.driverName = driverName;
    } else {
      return res.status(400).json({ message: 'driverId or driverName is required' });
    }

    if (until) {
      const end = new Date(until);
      if (Number.isNaN(end.getTime())) {
        return res.status(400).json({ message: 'until is not a valid date' });
      }
      filter.tripDate = { $lte: end };
    }

    // Only trips that existed when the amount was shown: a trip saved while
    // he was paying was not in what he paid, so it stays owed.
    if (createdBefore) {
      const asOf = new Date(createdBefore);
      if (Number.isNaN(asOf.getTime())) {
        return res.status(400).json({ message: 'createdBefore is not a valid date' });
      }
      // A trip with no createdAt (none today) is older than any screen.
      filter.$or = [{ createdAt: { $lte: asOf } }, { createdAt: { $exists: false } }];
    }

    const trips = await Trip.find(filter).select('_id driverSalary').lean();
    const amount = trips.reduce((sum, t) => sum + (t.driverSalary || 0), 0);
    const result = await Trip.updateMany(
      { _id: { $in: trips.map((t) => t._id) }, driverSalaryPaid: false },
      { $set: { driverSalaryPaid: true, salaryPaidAt: new Date() } }
    );
    res.json({ updated: result.modifiedCount, amount });
  } catch (error) {
    serverError(res, error, 'POST /trips/settle-salary');
  }
});

// Update trip
router.put('/:id', auth, async (req, res) => {
  try {
    // Ownership is fixed at creation. Passing the body straight through let a
    // request reassign a trip to another account by sending a userId.
    const tripData = withoutProtected(req.body);
    // Set once, when the trip is first saved.
    delete tripData.clientRequestId;
    delete tripData.allowDuplicate;

    // The readings and places are checked when an edit touches them (the
    // trip form always sends them). Other changes leave an older trip saved
    // without them alone, so it can still be marked paid.
    tidyPlaces(tripData);
    const checksKm = ['startKm', 'endKm', 'tripType'].some((key) => key in tripData);
    const checksPlaces = ['fromPlace', 'toPlace', 'tripType'].some((key) => key in tripData);
    // The stored trip, the vehicle and contract, and the driver are looked
    // up together: one round trip to the database instead of three in a row.
    const checksDriver = 'driverId' in tripData || 'driverName' in tripData;
    const [stored, foreign, driverError] = await Promise.all([
      checksKm || checksPlaces
        ? Trip.findOne({ _id: req.params.id, userId: req.user.id })
          .select('tripType startKm endKm fromPlace toPlace').lean()
        : undefined,
      foreignReference(req.user.id, [
        [Vehicle, tripData.vehicleId],
        [Contract, tripData.contractId]
      ]),
      checksDriver ? resolveDriver(req.user.id, tripData) : null,
    ]);
    if (checksKm || checksPlaces) {
      if (!stored) {
        return res.status(404).json({ message: 'Trip not found' });
      }
      const merged = { ...stored, ...tripData };
      const problem = (checksKm && kmProblem(merged)) || (checksPlaces && placeProblem(merged));
      if (problem) return res.status(400).json({ message: problem });
    }
    if (foreign) return res.status(400).json({ message: foreign });
    if (driverError) return res.status(400).json({ message: driverError });

    // Marked unpaid again: forget when it was paid, or the trip would show
    // a payment date for money still owed.
    if (tripData.driverSalaryPaid === false) {
      tripData.salaryPaidAt = null;
    }

    // Auto-calculate distance for all trips with km data
    if (isReading(tripData.startKm) && isReading(tripData.endKm)) {
      tripData.distance = tripData.endKm - tripData.startKm;
    }

    const trip = await Trip.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      tripData,
      // Validators on, so an edit can't save a discount over 100%.
      { returnDocument: 'after', runValidators: true }
    ).populate('contractId', 'contractName rate averageDistance')
     // Not the vehicle's type: one more round trip the app does not use.
     .populate(VEHICLE_NUMBER);
    
    if (!trip) {
      return res.status(404).json({ message: 'Trip not found' });
    }
    res.json(trip);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Delete trip
router.delete('/:id', auth, async (req, res) => {
  try {
    const trip = await Trip.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    if (!trip) {
      return res.status(404).json({ message: 'Trip not found' });
    }
    // Kept for a day, for the app's undo.
    const undoId = await keepForUndo(req.user.id, 'trip', [trip]);
    res.json({ message: 'Trip deleted successfully', ...(undoId ? { undoId } : {}) });
  } catch (error) {
    serverError(res, error, req);
  }
});

// Get contract details for trip creation
router.get('/contract/:contractId', auth, async (req, res) => {
  try {
    const contract = await Contract.findOne({ 
      _id: req.params.contractId, 
      userId: req.user.id 
    }).populate('vehicleId', 'vehicleNumber shortName model');
    
    if (!contract) {
      return res.status(404).json({ message: 'Contract not found' });
    }
    res.json(contract);
  } catch (error) {
    serverError(res, error, req);
  }
});

module.exports = router;