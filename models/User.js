const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  email: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    lowercase: true
  },
  phone: {
    type: String,
    required: function() {
      return !this.googleId;
    },
    trim: true
  },
  password: {
    type: String,
    required: function() {
      return !this.googleId;
    },
    minlength: 6
  },
  googleId: {
    type: String,
    unique: true,
    sparse: true
  },
  avatar: {
    type: String
  },
  /// Printed on bills under the name (the business address in the bill's navy band). Cleaned and limited to
  /// 200 characters by utils/address.js.
  address: {
    type: String,
    trim: true,
    maxlength: 200
  },

  /// Tokens issued before this are refused, so changing or resetting the
  /// password signs out every other device. Sign-ins last a year, so without
  /// this a stolen or forgotten session outlived any password change.
  passwordChangedAt: {
    type: Date
  }
}, {
  timestamps: true
});

// Hash password before saving
// Async, without next(): Mongoose 9 no longer passes it. An error thrown here
// fails the save, as next(error) did.
userSchema.pre('save', async function() {
  if (!this.isModified('password') || !this.password) return;

  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  // A first password (registration) needs no cut-off: no tokens exist yet.
  // One second back so the token issued right after this save stays valid
  // (JWT iat has one-second resolution).
  if (!this.isNew) this.passwordChangedAt = new Date(Date.now() - 1000);
});

// Compare password method
userSchema.methods.comparePassword = async function(candidatePassword) {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

module.exports = mongoose.model('User', userSchema);