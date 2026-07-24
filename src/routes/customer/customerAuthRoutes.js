const express = require('express');
const router = express.Router();
const { protect } = require('../../middlewares/auth');
const OAuthHandoff = require('../../models/OAuthHandoff');
const {
  sendOtp,
  verifyOtp,
  firebaseLogin,
  getMe,
} = require('../../controllers/customer/customerAuthController');

// Google OAuth callback — page is loaded by Chrome after Google auth.
// Reads the access_token from the URL fragment (client-side only) and the
// session code from the query string, then POSTs both to /token-handoff so
// the mobile app can poll for the token without any custom-scheme navigation.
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
    p{font-size:14px;color:#888;line-height:1.5;margin-bottom:0}
    .hint{font-size:12px;color:#bbb;margin-top:16px}
    .spinner{display:inline-block;width:36px;height:36px;border:3px solid #f0e0d8;border-top-color:#E8642A;border-radius:50%;animation:spin 0.8s linear infinite;margin-bottom:20px}
    @keyframes spin{to{transform:rotate(360deg)}}
  </style>
</head>
<body>
  <div class="card" id="loading">
    <div class="spinner"></div>
    <h2>Completing sign in…</h2>
    <p>Please wait a moment.</p>
  </div>
  <div class="card" id="done" style="display:none">
    <div class="emoji">✅</div>
    <h2>Signed in!</h2>
    <p>Return to the LaundryLobby app to continue.</p>
    <p class="hint">You can now close this window.</p>
  </div>
  <div class="card" id="error" style="display:none">
    <div class="emoji">❌</div>
    <h2>Sign-in failed</h2>
    <p>Please close this window and try again.</p>
  </div>
  <script>
    function show(id) {
      ['loading','done','error'].forEach(function(s) {
        document.getElementById(s).style.display = s === id ? '' : 'none';
      });
    }

    var hash   = new URLSearchParams(window.location.hash.substring(1));
    var search = new URLSearchParams(window.location.search);
    var token  = hash.get('access_token');
    // Google returns state in search params AND/OR fragment depending on flow
    var state  = search.get('state') || hash.get('state');

    if (!token || !state) {
      show('error');
    } else {
      var ctrl    = new AbortController();
      var timeout = setTimeout(function() { ctrl.abort(); }, 12000);
      fetch('/api/customer/auth/google/token-handoff', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ code: state, accessToken: token }),
        signal:  ctrl.signal,
      }).then(function(r) {
        clearTimeout(timeout);
        show(r.ok ? 'done' : 'error');
      }).catch(function() {
        clearTimeout(timeout);
        show('error');
      });
    }
  </script>
</body>
</html>`);
});

// Store token for polling — called by the browser callback page
router.post('/google/token-handoff', async (req, res) => {
  const { code, accessToken } = req.body;
  if (!code || !accessToken) return res.status(400).json({ error: 'Missing fields' });

  // Validate code format — must be a short UUID-like string, reject anything suspicious
  if (typeof code !== 'string' || code.length > 128 || !/^[\w-]+$/.test(code)) {
    return res.status(400).json({ error: 'Invalid handoff code format' });
  }

  try {
    // Upsert with TTL-aware creation; OAuthHandoff model should have a TTL index on createdAt
    await OAuthHandoff.findOneAndUpdate(
      { code },
      { code, accessToken, createdAt: new Date() },
      { upsert: true, new: true, maxTimeMS: 8000 }
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[token-handoff] store error:', err);
    res.status(500).json({ error: 'Store failed' });
  }
});

// Poll for token — called by the mobile app every 2s
router.get('/google/token-handoff', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).json({ error: 'Missing code' });

  if (typeof code !== 'string' || code.length > 128 || !/^[\w-]+$/.test(code)) {
    return res.status(400).json({ error: 'Invalid handoff code format' });
  }

  try {
    const handoff = await OAuthHandoff.findOneAndDelete({ code });
    if (!handoff) return res.json({ found: false });
    res.json({ found: true, accessToken: handoff.accessToken });
  } catch (err) {
    console.error('[token-handoff] retrieve error:', err);
    res.status(500).json({ error: 'Retrieve failed' });
  }
});

// Public
router.post('/otp/send',    sendOtp);
router.post('/otp/verify',  verifyOtp);
router.post('/firebase',    firebaseLogin);

// Protected
router.get('/me', protect, getMe);

module.exports = router;
