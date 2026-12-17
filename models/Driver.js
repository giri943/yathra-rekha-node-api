const mongoose = require('mongoose');

const driverSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  // The main number: bills, statements and the Telegram bot use this one.
  phone: {
    type: String,
    required: true,
    trim: true
  },
  // Any more (a second SIM, home): the app offers them when calling or on
  // WhatsApp. Checked by utils/driverPhones.js.
  otherPhones: {
    type: [String],
    default: []
  },
  userId: {
    type: String,
    required: true
  }
}, {
  timestamps: true
});

// The drivers list, by name; without it every account's drivers were read.
driverSchema.index({ userId: 1, name: 1 });

module.exports = mongoose.model('Driver', driverSchema);
