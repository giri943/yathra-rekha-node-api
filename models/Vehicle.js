const mongoose = require('mongoose');
const { toShortKey, tidyShortName, SHORT_NAME_MAX } = require('../utils/vehicleName');
// Registered here because every find below populates it.
require('./VehicleClassification');

/// The comparable form of a registration number: "KL 05 a-8247" and
/// "KL05A8247" are the same vehicle, so uniqueness is checked on this.
const toNumberKey = (vehicleNumber) =>
  String(vehicleNumber).toUpperCase().replace(/[^A-Z0-9]/g, '');

/// An owner's own savari rate. Unset (null) means the classification's applies.
const ownRate = {
  type: Number,
  min: 0,
  default: null,
};

const vehicleSchema = new mongoose.Schema({
  vehicleNumber: {
    type: String,
    required: true,
    trim: true,
    uppercase: true,
  },

  /// Set from vehicleNumber by the hooks below; never written directly.
  /// Unique per user rather than globally: two owners can both hold a record
  /// of the same vehicle, and a global index told one account that another
  /// account had registered a number.
  numberKey: {
    type: String,
  },

  /// The owner's own name for the vehicle ("P1"), shown before the number in
  /// the app and the bot. Optional; unique per owner like the number.
  shortName: {
    type: String,
    default: null,
    maxlength: SHORT_NAME_MAX,
    set: tidyShortName,
  },

  /// Set from shortName by the hooks below; never written directly.
  shortNameKey: {
    type: String,
    default: null,
  },
  model: {
    type: String,
    required: true,
    trim: true
  },
  manufacturer: {
    type: String,
    required: true,
    trim: true
  },
  insuranceExpiry: {
    type: Date,
    required: true
  },
  taxDate: {
    type: Date,
    required: true
  },
  testDate: {
    type: Date,
    required: true
  },
  pollutionDate: {
    type: Date,
    required: true
  },
  userId: {
    type: String,
    required: true,
    index: true,
  },

  /// Reference to system vehicle classification (Pickup, Jeep, etc).
  /// Carries rates and operational costs.
  classificationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'VehicleClassification',
    required: true,
    index: true,
  },

  /// The owner's own savari rates for this vehicle. The classification's
  /// rates are national estimates; his real prices can be far from them
  /// (₹500 + ₹15/km against a Jeep default of ₹250 + ₹22/km), so his win.
  fixedRateFor5Km: ownRate,
  perKmRate: ownRate,

  /// How many km his own base fare (fixedRateFor5Km) covers: 10 when the
  /// minimum fare also pays for the empty drive back to the garage. Unset:
  /// 5, as before. Counts only together with his own base fare: a type's
  /// default fare is a 5 km price (services/tripMath.js vehicleRates).
  baseKm: { type: Number, min: 1, max: 100, default: null },

  /// His own running cost per km (fuel and wear), for the profit lost when a
  /// contract trip runs past the contract's average distance. Unset: the
  /// classification's estimate applies.
  operationalCostPerKm: ownRate,
}, {
  timestamps: true,
});

/// Partial, so documents written before numberKey existed (null) cannot
/// collide with each other and block the index build.
vehicleSchema.index(
  { userId: 1, numberKey: 1 },
  { unique: true, partialFilterExpression: { numberKey: { $type: 'string' } } }
);

/// Partial for the same reason: most vehicles have no short name (null).
vehicleSchema.index(
  { userId: 1, shortNameKey: 1 },
  { unique: true, partialFilterExpression: { shortNameKey: { $type: 'string' } } }
);

const shortKeyOf = (shortName) => {
  const key = toShortKey(shortName);
  return key ? key : null;
};

vehicleSchema.pre('validate', function() {
  if (this.vehicleNumber != null) this.numberKey = toNumberKey(this.vehicleNumber);
  this.shortNameKey = shortKeyOf(this.shortName);
});

vehicleSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], function() {
  const update = this.getUpdate() || {};
  const vehicleNumber = update.vehicleNumber ?? update.$set?.vehicleNumber;
  if (vehicleNumber != null) this.set('numberKey', toNumberKey(vehicleNumber));
  // Only when the update names it: an older app build that knows nothing of
  // short names leaves the vehicle's one alone.
  const hasShortName = 'shortName' in update || (update.$set && 'shortName' in update.$set);
  if (hasShortName) {
    const shortName = 'shortName' in update ? update.shortName : update.$set.shortName;
    this.set('shortNameKey', shortKeyOf(tidyShortName(shortName)));
  }
});

/// Automatically populate classification when querying vehicles.
vehicleSchema.pre(/^find/, function() {
  if (!this.getOptions().excludeClassification) {
    this.populate('classificationId', 'type category operationalCostPerKm savariPricing');
  }
});

vehicleSchema.statics.toNumberKey = toNumberKey;
vehicleSchema.statics.toShortKey = toShortKey;

module.exports = mongoose.model('Vehicle', vehicleSchema);