const express = require('express');
const { serverError } = require('../utils/requestGuards');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { OAuth2Client } = require('google-auth-library');
const fetch = require('node-fetch');
const User = require('../models/User');
const Trip = require('../models/Trip');
const Expense = require('../models/Expense');
const Contract = require('../models/Contract');
const Driver = require('../models/Driver');
const Vehicle = require('../models/Vehicle');
const telegram = require('../services/telegram/bot');
const authenticateToken = require('../middleware/auth');
const attemptLimiter = require('../middleware/attemptLimiter');
const { cleanAddress } = require('../utils/address');
const router = express.Router();

/// Failed sign-ins per account and per address. A 6-character password with
/// no limit could be guessed by a script; these make that impractical while
/// a person mistyping a few times never notices.
const loginFailuresByAccount = attemptLimiter({ max: 8, windowMs: 15 * 60 * 1000 });
const loginFailuresByIp = attemptLimiter({ max: 30, windowMs: 15 * 60 * 1000 });
const TOO_MANY_ATTEMPTS = 'പലതവണ തെറ്റി. 15 മിനിറ്റ് കഴിഞ്ഞ് വീണ്ടും ശ്രമിക്കുക.';

/// Every OAuth client of this app (web, each Android build) belongs to one
/// Google Cloud project, and their ids all start with its number.
const GOOGLE_PROJECT_PREFIX = (process.env.GOOGLE_CLIENT_ID || '').split('-')[0] + '-';

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// Generate JWT token.
// Long-lived by design: this is a single-owner business app used daily on one
// personal device. A 7-day expiry logged the owner out every week with no
// recovery path, which was the app's biggest usability failure.
const TOKEN_LIFETIME = process.env.JWT_EXPIRES_IN || '365d';

// Each token gets its own id (jti), so logging out cancels exactly that one.
const generateToken = (userId) => {
  return jwt.sign({ userId }, process.env.JWT_SECRET, {
    expiresIn: TOKEN_LIFETIME,
    algorithm: 'HS256',
    jwtid: crypto.randomUUID()
  });
};

/// Accounts made per address. Nobody signs up more than a couple of times;
/// this stops a script filling the database with accounts.
const registrationsByIp = attemptLimiter({ max: 10, windowMs: 60 * 60 * 1000 });

const isText = (value) => typeof value === 'string';
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/// Compared against when no account matches, so a wrong email takes as long
/// as a wrong password and response times don't reveal who has an account.
const DUMMY_HASH = bcrypt.hashSync('no-such-account', 10);

// Verify a Google credential and return its payload, or null if invalid.
// Shared by /google (sign-in) and /reset-password (proof of email ownership).
const verifyGoogleCredential = async ({ idToken, accessToken }) => {
  if (idToken) {
    const ticket = await client.verifyIdToken({
      idToken,
      audience: process.env.GOOGLE_CLIENT_ID
    });
    const payload = ticket.getPayload();
    if (!payload?.email_verified) throw new Error('Google email not verified');
    return payload;
  }

  if (accessToken) {
    // userinfo alone accepts an access token issued to ANY app the person
    // has signed in to with Google; one of those apps could replay it here
    // and take over their account. tokeninfo says which app it was issued to.
    if (GOOGLE_PROJECT_PREFIX === '-') throw new Error('GOOGLE_CLIENT_ID is not set');
    const infoResponse = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`
    );
    if (!infoResponse.ok) throw new Error('Invalid Google access token');
    const info = await infoResponse.json();
    const issuedTo = info.azp || info.aud || '';
    if (!issuedTo.startsWith(GOOGLE_PROJECT_PREFIX)) {
      throw new Error('Google access token was issued to another app');
    }
    if (String(info.email_verified) !== 'true') {
      throw new Error('Google email not verified');
    }

    const response = await fetch(
      `https://www.googleapis.com/oauth2/v2/userinfo?access_token=${encodeURIComponent(accessToken)}`
    );
    if (!response.ok) {
      throw new Error('Failed to get user info from Google');
    }
    const userInfo = await response.json();
    if (userInfo.id !== info.sub) throw new Error('Google token mismatch');
    return {
      sub: userInfo.id,
      email: userInfo.email,
      name: userInfo.name,
      picture: userInfo.picture
    };
  }

  return null;
};

// Register with email and phone
router.post('/register', async (req, res) => {
  try {
    const { name, phone, password } = req.body;
    const email = String(req.body.email || '').trim().toLowerCase();

    if (registrationsByIp.isBlocked(req.ip)) {
      return res.status(429).json({ message: TOO_MANY_ATTEMPTS });
    }
    if (!isText(name) || !isText(phone) || !isText(password) || !EMAIL_SHAPE.test(email)) {
      return res.status(400).json({ message: 'വിവരങ്ങൾ ശരിയായി നൽകുക' });
    }

    // Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: 'ഈ ഇമെയിൽ ഇതിനകം ഉപയോഗത്തിലുണ്ട്' });
    }

    // Create new user
    const user = new User({
      name,
      email,
      phone,
      password
    });

    await user.save();
    registrationsByIp.fail(req.ip); // counts accounts made, not failures

    res.status(201).json({
      message: 'അക്കൗണ്ട് സൃഷ്ടിച്ചു',
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone
      }
    });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: 'വിവരങ്ങൾ ശരിയായി നൽകുക' });
    }
    console.error('register failed:', error.message);
    res.status(500).json({ message: 'അക്കൗണ്ട് സൃഷ്ടിക്കാൻ കഴിഞ്ഞില്ല' });
  }
});

// Login with email or phone
router.post('/login', async (req, res) => {
  try {
    const { password } = req.body;
    // Emails are stored lower-case; "Soman@gmail.com" used to find nobody.
    const emailOrPhone = String(req.body.emailOrPhone || '').trim();
    const accountKey = emailOrPhone.toLowerCase();

    if (loginFailuresByAccount.isBlocked(accountKey) || loginFailuresByIp.isBlocked(req.ip)) {
      return res.status(429).json({ message: TOO_MANY_ATTEMPTS });
    }

    // Find user by email or phone
    const user = await User.findOne({
      $or: [
        { email: accountKey },
        { phone: emailOrPhone }
      ]
    });

    const given = isText(password) ? password : '';
    const isMatch = user
      ? await user.comparePassword(given)
      : await bcrypt.compare(given, DUMMY_HASH).then(() => false);
    if (!isMatch) {
      loginFailuresByAccount.fail(accountKey);
      loginFailuresByIp.fail(req.ip);
      return res.status(401).json({ message: 'തെറ്റായ ഇമെയിൽ/ഫോൺ അല്ലെങ്കിൽ പാസ്വേഡ്' });
    }
    loginFailuresByAccount.succeed(accountKey);

    // Generate token
    const token = generateToken(user._id);

    res.json({
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone
      }
    });
  } catch (error) {
    serverError(res, error, req);
  }
});

// Google Sign-In
router.post('/google', async (req, res) => {
  try {
    const { idToken, accessToken } = req.body;

    const payload = await verifyGoogleCredential({ idToken, accessToken });
    if (!payload) {
      return res.status(400).json({ message: 'Either idToken or accessToken is required' });
    }

    const { sub: googleId, email, name, picture } = payload;
    const normalisedEmail = email?.toLowerCase();

    // Match on googleId first, then fall back to email.
    //
    // The email fallback matters: the owner can sign in with either Google or a
    // password. Looking up by googleId alone created a SECOND account for the
    // same person, so their trips would vanish depending on how they signed in.
    // (In practice it failed outright, because `email` is a unique index.)
    let user = await User.findOne({ googleId });

    if (!user && normalisedEmail) {
      user = await User.findOne({ email: normalisedEmail });

      // Existing password account for this email: link Google to it so both
      // sign-in methods reach the same data.
      if (user) {
        user.googleId = googleId;
        if (picture && !user.avatar) user.avatar = picture;
        await user.save();
      }
    }

    if (!user) {
      user = new User({
        name,
        email: normalisedEmail,
        phone: '', // Empty phone for Google users
        googleId,
        avatar: picture
      });

      await user.save();
    }

    // Generate token
    const token = generateToken(user._id);

    res.json({
      token,
      user: {
        id: user._id,
        username: user.username,
        name: user.name,
        email: user.email,
        avatar: user.avatar
      }
    });
  } catch (error) {
    console.log(error);
    serverError(res, error, req);
  }
});

// NOTE: a `/google-test` endpoint was removed here. It issued a valid JWT for
// any {email, name} with no verification whatsoever — a development shortcut
// that was live in production. The app never called it.

// Get current user (protected route)
// Through the shared check, so a token signed out by a password change is
// refused here too (it used to verify only the signature).
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');

    if (!user) {
      return res.status(401).json({ message: 'Token is not valid' });
    }

    res.json({
      id: user._id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      avatar: user.avatar,
      address: user.address || null
    });
  } catch (error) {
    // A database hiccup is not a bad token: don't sign the person out.
    serverError(res, error, req);
  }
});

const NAME_MAX = 80;
// Digits, spaces, "+" and "-": "98470 12345", "+91 98470-12345".
const PHONE_SHAPE = /^\+?[0-9][0-9 -]{4,18}[0-9]$/;

// The owner's own details, as the bills show them (the app's
// "എന്റെ വിവരങ്ങൾ"): name, phone and business address. Each is changed
// only when sent. The phone is also a sign-in name, so a new one must not
// belong to another account.
router.put('/me', authenticateToken, async (req, res) => {
  try {
    const { name, phone } = req.body;
    const address = cleanAddress(req.body.address);
    if (address.error) return res.status(400).json({ message: address.error });

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'ഉപയോക്താവിനെ കണ്ടെത്തിയില്ല' });

    if (name !== undefined) {
      const cleanName = isText(name) ? name.trim().replace(/\s+/g, ' ') : '';
      if (!cleanName) return res.status(400).json({ message: 'പേര് നൽകുക' });
      if (cleanName.length > NAME_MAX) return res.status(400).json({ message: `പേര് ${NAME_MAX} അക്ഷരത്തിൽ കൂടരുത്` });
      user.name = cleanName;
    }

    if (phone !== undefined) {
      const cleanPhone = isText(phone) ? phone.trim().replace(/\s+/g, ' ') : '';
      if (!cleanPhone) {
        // A password account signs in with its phone, so it keeps one.
        if (!user.googleId) return res.status(400).json({ message: 'ഫോൺ നമ്പർ നൽകുക' });
        user.phone = undefined;
      } else {
        if (!PHONE_SHAPE.test(cleanPhone)) return res.status(400).json({ message: 'ഫോൺ നമ്പർ ശരിയായി നൽകുക' });
        if (cleanPhone !== user.phone && await User.exists({ phone: cleanPhone, _id: { $ne: user._id } })) {
          return res.status(400).json({ message: 'ഈ ഫോൺ നമ്പർ മറ്റൊരു അക്കൗണ്ടിലുണ്ട്' });
        }
        user.phone = cleanPhone;
      }
    }

    if (address.value !== undefined) user.address = address.value || undefined;

    await user.save();
    res.json({
      message: 'വിവരങ്ങൾ സേവ് ചെയ്തു',
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone || null,
        address: user.address || null
      }
    });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: 'വിവരങ്ങൾ ശരിയായി നൽകുക' });
    }
    serverError(res, error, req);
  }
});

// Log out: cancel this sign-in on the server too. The app deletes the token
// from the phone either way; this makes a copy of it useless as well. Other
// devices stay signed in.
router.post('/logout', authenticateToken, async (req, res) => {
  try {
    await authenticateToken.revoke(req.token);
    res.status(204).end();
  } catch (error) {
    serverError(res, error, req);
  }
});

// Delete account (protected route)
// Delete the account AND everything in it.
//
// It used to remove only the user document, leaving their vehicles, trips,
// contracts, drivers and expenses behind with nobody able to see or remove
// them. Play Store policy requires the data to go with the account.
//
// Children are deleted before the user, so a failure part-way leaves a user
// who can sign in and try again, never orphaned records with no owner.
router.delete('/delete', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const deleted = {};
    for (const [name, Model] of [
      ['trips', Trip],
      ['expenses', Expense],
      ['contracts', Contract],
      ['drivers', Driver],
      ['vehicles', Vehicle],
    ]) {
      const result = await Model.deleteMany({ userId });
      deleted[name] = result.deletedCount;
    }

    await telegram.deleteAccountData(userId);
    // Saved RC records (owners' names and addresses) and the lookup log.
    await require('../models/RcRecord').deleteMany({ userId });
    await require('../models/RcLookup').deleteMany({ userId });

    const user = await User.findByIdAndDelete(userId);
    authenticateToken.forgetUser(userId);
    if (!user) {
      return res.status(404).json({ message: 'അക്കൗണ്ട് കണ്ടെത്തിയില്ല' });
    }

    console.log(`Account ${userId} deleted`, deleted);
    res.json({ message: 'അക്കൗണ്ട് ഡിലീറ്റ് ചെയ്തു', deleted });
  } catch (error) {
    console.error('Account delete failed:', error);
    res.status(500).json({
      message: 'അക്കൗണ്ട് ഡിലീറ്റ് ചെയ്യാനായില്ല. വീണ്ടും ശ്രമിക്കുക.'
    });
  }
});

// Reset a forgotten password.
//
// SECURITY: this endpoint previously overwrote any user's password given only
// their email or phone number — no proof of ownership at all. It now requires a
// valid Google credential for the SAME email, which proves the caller controls
// that Google account. This avoids needing a paid SMS/OTP provider.
router.post('/reset-password', async (req, res) => {
  try {
    const { newPassword, idToken, accessToken } = req.body;

    if (loginFailuresByIp.isBlocked(req.ip)) {
      return res.status(429).json({ message: TOO_MANY_ATTEMPTS });
    }

    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({
        message: 'പാസ്വേഡിൽ കുറഞ്ഞത് 6 അക്ഷരം വേണം'
      });
    }

    let payload;
    try {
      payload = await verifyGoogleCredential({ idToken, accessToken });
    } catch (error) {
      payload = null;
    }

    if (!payload?.email) {
      loginFailuresByIp.fail(req.ip);
      return res.status(401).json({
        message: 'സ്ഥിരീകരിക്കാൻ കഴിഞ്ഞില്ല. Google വഴി തുടരുക.'
      });
    }

    const user = await User.findOne({ email: payload.email.toLowerCase() });

    if (!user) {
      return res.status(404).json({ message: 'ഈ ഇമെയിൽ കണ്ടെത്തിയില്ല' });
    }

    // Keep the accounts linked so both sign-in methods stay in sync.
    if (!user.googleId) user.googleId = payload.sub;
    user.password = newPassword;
    // Saving a new password sets passwordChangedAt, signing out every device.
    await user.save();
    authenticateToken.forgetUser(user._id);

    res.json({ message: 'പാസ്വേഡ് മാറ്റി' });
  } catch (error) {
    serverError(res, error, req);
  }
});

// Set or change the password while signed in.
// Lets a Google user add a password so they can use either sign-in method.
router.post('/set-password', authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({
        message: 'പാസ്വേഡിൽ കുറഞ്ഞത് 6 അക്ഷരം വേണം'
      });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'ഉപയോക്താവിനെ കണ്ടെത്തിയില്ല' });
    }

    // If a password already exists, the current one must be supplied.
    // Accounts created via Google have none, so they can set one freely.
    if (user.password) {
      const isMatch = await user.comparePassword(typeof currentPassword === 'string' ? currentPassword : '');
      if (!isMatch) {
        return res.status(401).json({ message: 'ഇപ്പോഴത്തെ പാസ്വേഡ് തെറ്റാണ്' });
      }
    }

    user.password = newPassword;
    await user.save();
    authenticateToken.forgetUser(user._id);

    // Other devices are now signed out; this one gets a fresh token so the
    // person changing their password is not thrown out with them.
    res.json({ message: 'പാസ്വേഡ് സേവ് ചെയ്തു', token: generateToken(user._id) });
  } catch (error) {
    serverError(res, error, req);
  }
});

module.exports = router;