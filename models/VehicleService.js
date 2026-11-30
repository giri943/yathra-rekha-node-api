const mongoose = require('mongoose');

// When a vehicle was last serviced, by its meter, and how often it should
// be: "every 10,000 km". The km since then come from the vehicle's latest
// meter reading (a trip's km, a fuel bill's meter); see vehicleReport.js.
//
// Kept apart from Vehicle so the app's vehicle form, which saves the whole
// vehicle, can never wipe it.
const vehicleServiceSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', required: true },
  everyKm: { type: Number, required: true, min: 500 },
  lastKm: { type: Number, required: true, min: 0 },
  // Unknown (null) when he typed the meter of an earlier service.
  lastDate: { type: Date, default: null },
  // The reminder already sent for this service: "soon" (500 km left) then
  // "due". A new service (another lastKm) starts again.
  alerted: {
    forKm: { type: Number, default: null },
    stage: { type: String, enum: ['soon', 'due', null], default: null }
  }
}, {
  timestamps: true
});

vehicleServiceSchema.index({ userId: 1, vehicleId: 1 }, { unique: true });

module.exports = mongoose.model('VehicleService', vehicleServiceSchema);
