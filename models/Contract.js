const mongoose = require('mongoose');

const contractSchema = new mongoose.Schema({
  contractName: {
    type: String,
    required: true,
    trim: true
  },
  rate: {
    type: Number,
    required: true
  },
  vehicleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vehicle',
    required: true
  },
  averageDistance: {
    type: Number,
    required: true
  },
  contractEndDate: {
    type: Date,
    required: true
  },
  contactPhone: {
    type: String,
    trim: true
  },
  userId: {
    type: String,
    required: true
  }
}, {
  timestamps: true
});

// The contracts list, newest first; without it every account's were read.
contractSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('Contract', contractSchema);