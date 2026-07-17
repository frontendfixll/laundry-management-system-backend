const express = require('express');
const router = express.Router();
const { protect } = require('../../middlewares/auth');
const {
  sendOtp,
  verifyOtp,
  firebaseLogin,
  getMe,
} = require('../../controllers/customer/customerAuthController');

// Public
router.post('/otp/send',    sendOtp);
router.post('/otp/verify',  verifyOtp);
router.post('/firebase',    firebaseLogin);

// Protected
router.get('/me', protect, getMe);

module.exports = router;
