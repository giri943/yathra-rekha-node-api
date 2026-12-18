const express = require('express');
const { serverError } = require('../utils/requestGuards');
const router = express.Router();
const Driver = require('../models/Driver');
const Trip = require('../models/Trip');
const auth = require('../middleware/auth');
const mongoose = require('mongoose');
const { driverStatementPdf } = require('../services/driverStatement');
const { contentDisposition, pdfFilename, monthName } = require('../services/pdf/kit');

const DUPLICATE_NAME =
  'ഈ പേരിൽ ഒരു ഡ്രൈവർ ഇതിനകം ഉണ്ട്. വേർതിരിച്ചറിയാൻ പേരിൽ എന്തെങ്കിലും ചേർക്കുക';

const { sameName } = require('../utils/names');
const { cleanOtherPhones } = require('../utils/driverPhones');
const { businessNow, asOfCovering } = require('../utils/clock');

/**
 * Whether another of this user's drivers already has [name].
 *
 * Trips now carry a driverId, but lists, bills and the salary-owed card still
 * show names: two drivers called "Kesavan" would be indistinguishable there.
 */
async function nameTaken(userId, name, exceptId) {
  const drivers = await Driver.find({ userId }).select('name').lean();
  return drivers.some((d) => String(d._id) !== String(exceptId) && sameName(d.name, name));
}

// Get all drivers
router.get('/', auth, async (req, res) => {
  try {
    const drivers = await Driver.find({ userId: req.user.id }).sort({ name: 1 });
    res.json(drivers);
  } catch (error) {
    serverError(res, error, req);
  }
});

// Add new driver
router.post('/', auth, async (req, res) => {
  try {
    const { name, phone } = req.body;
    const others = cleanOtherPhones(req.body.otherPhones, phone);
    if (others.error) return res.status(400).json({ message: others.error });
    if (await nameTaken(req.user.id, name)) {
      return res.status(409).json({ message: DUPLICATE_NAME });
    }
    const driver = new Driver({
      name,
      phone,
      otherPhones: others.phones,
      userId: req.user.id
    });
    await driver.save();
    res.status(201).json(driver);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Update driver
router.put('/:id', auth, async (req, res) => {
  try {
    const { name, phone } = req.body;
    const previous = await Driver.findOne({ _id: req.params.id, userId: req.user.id });
    if (!previous) {
      return res.status(404).json({ message: 'Driver not found' });
    }
    if (name !== undefined && await nameTaken(req.user.id, name, previous._id)) {
      return res.status(409).json({ message: DUPLICATE_NAME });
    }

    // An app from before other numbers sends none: keep the ones there.
    const mainPhone = phone !== undefined ? phone : previous.phone;
    const others = cleanOtherPhones(
      req.body.otherPhones !== undefined ? req.body.otherPhones : previous.otherPhones,
      mainPhone
    );
    if (others.error) return res.status(400).json({ message: others.error });

    const driver = await Driver.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { name, phone, otherPhones: others.phones },
      { returnDocument: 'after', runValidators: true }
    );

    // Trips keep a copy of the driver's name for display; bring it up to date
    // so lists and bills show the new spelling. Trips from before driver ids
    // are matched by the old name, and claimed for this driver while at it,
    // unless another driver still has that name and they can't be told apart.
    if (name && previous.name !== driver.name) {
      await Trip.updateMany(
        { userId: req.user.id, driverId: previous._id },
        { $set: { driverName: driver.name } }
      );
      const nameShared = await Driver.exists({
        userId: req.user.id,
        _id: { $ne: previous._id },
        name: previous.name,
      });
      if (!nameShared) {
        await Trip.updateMany(
          { userId: req.user.id, driverId: null, driverName: previous.name },
          { $set: { driverName: driver.name, driverId: previous._id } }
        );
      }
    }

    res.json(driver);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// One driver's totals, for their history screen. The trips themselves come
// from GET /trips?driverId=, page by page.
//
// Counts trips with this driverId only: run backfill-trip-driver-ids.js once
// so trips saved before driver ids are included.
router.get('/:id/summary', auth, async (req, res) => {
  try {
    const driverQuery = Driver.findOne({ _id: req.params.id, userId: req.user.id });
    // A malformed id fails here exactly as before (the catch below).
    if (!mongoose.isValidObjectId(req.params.id)) await driverQuery;
    const driverId = new mongoose.Types.ObjectId(String(req.params.id));

    const now = businessNow();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    // This user's trips of this driver id: the same as the found driver's
    // own userId and _id, so the totals can run alongside the lookup instead
    // of after it. For an id that is not this user's driver they match
    // nothing, and the answer is the 404 below anyway.
    const totalsFor = (extra) => Trip.aggregate([
      { $match: { userId: req.user.id, driverId, ...extra } },
      {
        $group: {
          _id: null,
          tripCount: { $sum: 1 },
          salary: { $sum: '$driverSalary' },
          distance: { $sum: { $ifNull: ['$distance', 0] } },
          firstTripDate: { $min: '$tripDate' },
          lastTripDate: { $max: '$tripDate' },
          newestCreatedAt: { $max: '$createdAt' },
        },
      },
    ]).then(([row]) => ({
      newestCreatedAt: row?.newestCreatedAt || null,
      tripCount: row?.tripCount || 0,
      salary: row?.salary || 0,
      distance: row?.distance || 0,
      firstTripDate: row?.firstTripDate || null,
      lastTripDate: row?.lastTripDate || null,
    }));

    const strip = ({ newestCreatedAt, ...totals }) => totals;
    const [driver, allTime, thisMonth, unpaidRow] = await Promise.all([
      driverQuery,
      totalsFor({}).then(strip),
      totalsFor({ tripDate: { $gte: monthStart } }).then(strip),
      totalsFor({ driverSalaryPaid: false }),
    ]);
    if (!driver) {
      return res.status(404).json({ message: 'ഈ ഡ്രൈവറെ കണ്ടെത്തിയില്ല' });
    }
    // See /reports/dashboard: covers every owed trip shown, whoever saved it.
    const asOf = asOfCovering(unpaidRow.newestCreatedAt);
    const unpaid = strip(unpaidRow);

    res.json({ driver, allTime, thisMonth, unpaid, asOf });
  } catch (error) {
    res.status(500).json({ message: 'വിവരങ്ങൾ കിട്ടിയില്ല. വീണ്ടും ശ്രമിക്കുക.' });
  }
});

// One driver's month as a PDF statement (trips, salary, paid, balance), to
// give the driver. ?year=2026&month=11 (1–12), &lang=ml|en (Malayalam unless
// asked otherwise).
router.get('/:id/statement', auth, async (req, res) => {
  try {
    const year = Number(req.query.year);
    const month = Number(req.query.month);
    if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ message: 'മാസം ശരിയല്ല' });
    }
    const lang = req.query.lang === 'en' ? 'en' : 'ml';
    const statement = mongoose.isValidObjectId(req.params.id)
      ? await driverStatementPdf({ userId: req.user.id, driverId: req.params.id, year, month, lang })
      : null;
    if (!statement) {
      return res.status(404).json({ message: 'ഈ ഡ്രൈവറെ കണ്ടെത്തിയില്ല' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', contentDisposition(
      pdfFilename(statement.driver.name, 'salary', monthName(year, month, lang), lang),
      `salary-${year}-${String(month).padStart(2, '0')}.pdf`
    ));
    res.send(statement.buffer);
  } catch (error) {
    console.error('Driver statement failed:', error);
    serverError(res, error, req);
  }
});

// Delete driver
//
// Their trips stay, with their name and driverId: the money was paid and
// earned. A new driver later given the same name gets a fresh history.
router.delete('/:id', auth, async (req, res) => {
  try {
    const driver = await Driver.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    if (!driver) {
      return res.status(404).json({ message: 'Driver not found' });
    }
    res.json({ message: 'Driver deleted successfully' });
  } catch (error) {
    serverError(res, error, req);
  }
});

module.exports = router;
