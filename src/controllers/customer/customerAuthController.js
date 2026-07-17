const crypto = require('crypto');
const User = require('../../models/User');
const OtpSession = require('../../models/OtpSession');
const { generateAccessToken } = require('../../utils/jwt');

const OTP_TTL_MINUTES = 10;

const generateOtp = () =>
  String(Math.floor(100000 + Math.random() * 900000));

const toCustomerUser = (user) => ({
  _id: user._id,
  name: user.name,
  phone: user.phone,
  email: user.email,
  role: user.role,
  phoneVerified: !!user.phoneVerified,
  tenancy: user.tenancy || null,
});

// POST /api/customer/auth/otp/send
exports.sendOtp = async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone || !/^[6-9]\d{9}$/.test(phone)) {
      return res.status(400).json({ success: false, error: 'Valid 10-digit Indian mobile number required' });
    }

    const code = generateOtp();
    const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

    await OtpSession.findOneAndDelete({ phone });
    await OtpSession.create({ phone, code, expiresAt });

    // TODO: Send SMS via Twilio/MSG91 in production
    // For now we expose devCode so the Expo Go dev build can log in without SMS
    const payload = { success: true, ttlMinutes: OTP_TTL_MINUTES };
    if (process.env.NODE_ENV !== 'production') {
      payload.devCode = code;
    }

    return res.json(payload);
  } catch (err) {
    console.error('[customerAuth] sendOtp error:', err);
    return res.status(500).json({ success: false, error: 'Failed to send OTP' });
  }
};

// POST /api/customer/auth/otp/verify
exports.verifyOtp = async (req, res) => {
  try {
    const { phone, code, name, referralCode } = req.body;
    if (!phone || !code) {
      return res.status(400).json({ success: false, error: 'phone and code are required' });
    }

    const session = await OtpSession.findOne({ phone, code });
    if (!session || session.expiresAt < new Date()) {
      return res.status(400).json({ success: false, error: 'Invalid or expired OTP' });
    }
    await OtpSession.deleteOne({ _id: session._id });

    let user = await User.findOne({ phone, role: 'customer' });
    if (!user) {
      const syntheticEmail = `91${phone}@customer.laundrylobby.app`;
      const randomPassword = crypto.randomBytes(16).toString('hex');
      user = await User.create({
        name: name || 'Customer',
        email: syntheticEmail,
        phone,
        password: randomPassword,
        role: 'customer',
        phoneVerified: true,
        isActive: true,
      });
    } else if (name && user.name === 'Customer') {
      user.name = name;
      await user.save({ validateBeforeSave: false });
    }

    if (!user.phoneVerified) {
      user.phoneVerified = true;
      await user.save({ validateBeforeSave: false });
    }

    const token = generateAccessToken(user._id, user.email, user.role);
    return res.json({ success: true, token, user: toCustomerUser(user) });
  } catch (err) {
    console.error('[customerAuth] verifyOtp error:', err);
    return res.status(500).json({ success: false, error: 'OTP verification failed' });
  }
};

// POST /api/customer/auth/firebase
exports.firebaseLogin = async (req, res) => {
  try {
    const { idToken, name, email: extraEmail } = req.body;
    if (!idToken) {
      return res.status(400).json({ success: false, error: 'Firebase ID token required' });
    }

    let firebaseUser;
    try {
      const { getFirebaseApp, admin } = require('../../config/firebase-admin-config');
      getFirebaseApp();
      firebaseUser = await admin.auth().verifyIdToken(idToken);
    } catch (e) {
      return res.status(401).json({ success: false, error: 'Invalid or expired Firebase token' });
    }

    const fbEmail = firebaseUser.email || extraEmail;
    const fbPhone = firebaseUser.phone_number
      ? firebaseUser.phone_number.replace(/^\+91/, '')
      : null;
    const fbName  = firebaseUser.name || name || 'Customer';

    const orClauses = [];
    if (fbEmail) orClauses.push({ email: fbEmail });
    if (fbPhone && /^[6-9]\d{9}$/.test(fbPhone)) orClauses.push({ phone: fbPhone, role: 'customer' });

    let user = orClauses.length
      ? await User.findOne({ role: 'customer', $or: orClauses })
      : null;

    if (!user) {
      const syntheticEmail = fbEmail || `firebase_${firebaseUser.uid}@customer.laundrylobby.app`;
      const syntheticPhone = (fbPhone && /^[6-9]\d{9}$/.test(fbPhone))
        ? fbPhone
        : `9${Date.now().toString().slice(-9)}`;
      const randomPassword = crypto.randomBytes(16).toString('hex');

      user = await User.create({
        name: fbName,
        email: syntheticEmail,
        phone: syntheticPhone,
        password: randomPassword,
        role: 'customer',
        phoneVerified: !!fbPhone,
        isActive: true,
      });
    }

    const token = generateAccessToken(user._id, user.email, user.role);
    return res.json({ success: true, token, user: toCustomerUser(user) });
  } catch (err) {
    console.error('[customerAuth] firebaseLogin error:', err);
    return res.status(500).json({ success: false, error: 'Firebase login failed' });
  }
};

// GET /api/customer/auth/me  (protected — protect middleware applied in route)
exports.getMe = async (req, res) => {
  return res.json({ success: true, user: toCustomerUser(req.user) });
};
