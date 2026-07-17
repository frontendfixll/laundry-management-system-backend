const express = require('express');
const router = express.Router();
const { protect } = require('../../middlewares/auth');
const {
  sendOtp,
  verifyOtp,
  firebaseLogin,
  getMe,
} = require('../../controllers/customer/customerAuthController');

// Google OAuth callback — receives token from Google, redirects back into the app
router.get('/google/callback', (req, res) => {
  res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Signing in…</title></head>
<body><p>Completing sign in, please wait…</p>
<script>
  var params = new URLSearchParams(window.location.hash.substring(1));
  var token = params.get('access_token');
  var error = params.get('error');
  var base = 'laundrylobby://expo-auth-session';
  window.location.replace(token
    ? base + '?access_token=' + encodeURIComponent(token)
    : base + '?error=' + encodeURIComponent(error || 'cancelled'));
</script></body></html>`);
});

// Public
router.post('/otp/send',    sendOtp);
router.post('/otp/verify',  verifyOtp);
router.post('/firebase',    firebaseLogin);

// Protected
router.get('/me', protect, getMe);

module.exports = router;
