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
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Signing in to LaundryLobby…</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#FFF8F5;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px}
    .card{background:#fff;border-radius:20px;padding:36px 28px;text-align:center;max-width:320px;width:100%;box-shadow:0 4px 24px rgba(0,0,0,0.08)}
    .emoji{font-size:52px;margin-bottom:16px}
    h2{font-size:20px;font-weight:700;color:#1C1C1E;margin-bottom:8px}
    p{font-size:14px;color:#888;margin-bottom:28px;line-height:1.5}
    .btn{display:block;width:100%;background:#E8642A;color:#fff;border:none;border-radius:14px;padding:16px;font-size:16px;font-weight:700;cursor:pointer;text-decoration:none;line-height:1}
    .btn:active{opacity:0.85}
    .hint{font-size:12px;color:#bbb;margin-top:16px}
  </style>
</head>
<body>
  <div class="card">
    <div class="emoji">🧺</div>
    <h2>Sign in complete!</h2>
    <p>Tap the button below to return to LaundryLobby.</p>
    <a id="btn" class="btn" href="#">Open LaundryLobby</a>
    <p class="hint">If the app doesn't open, close this window and try again.</p>
  </div>
  <script>
    var params = new URLSearchParams(window.location.hash.substring(1));
    var token = params.get('access_token');
    var error = params.get('error');
    var base = 'laundrylobby://expo-auth-session';
    var customUrl = token
      ? base + '?access_token=' + encodeURIComponent(token)
      : base + '?error=' + encodeURIComponent(error || 'cancelled');

    // Chrome Custom Tabs blocks laundrylobby:// navigation.
    // Use Android intent:// URL instead — Chrome fires this as an Android intent,
    // which Expo's RedirectActivity catches and resolves openAuthSessionAsync.
    var dataPath = token
      ? 'expo-auth-session?access_token=' + encodeURIComponent(token)
      : 'expo-auth-session?error=' + encodeURIComponent(error || 'cancelled');
    var fallback = encodeURIComponent('https://laundrylobbybackend.vercel.app/api/customer/auth/google/callback');
    var intentUrl = 'intent://' + dataPath
      + '#Intent;scheme=laundrylobby;package=com.laundrylobby.customer'
      + ';S.browser_fallback_url=' + fallback
      + ';end';

    // Android: use intent URL; iOS/others: use custom scheme directly
    var isAndroid = /android/i.test(navigator.userAgent);
    document.getElementById('btn').href = isAndroid ? intentUrl : customUrl;

    // iOS auto-redirect (SFSafariViewController allows custom schemes)
    if (!isAndroid) {
      try { window.location.replace(customUrl); } catch(e) {}
    }
  </script>
</body>
</html>`);
});

// Public
router.post('/otp/send',    sendOtp);
router.post('/otp/verify',  verifyOtp);
router.post('/firebase',    firebaseLogin);

// Protected
router.get('/me', protect, getMe);

module.exports = router;
