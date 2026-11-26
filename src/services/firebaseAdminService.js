// Verifies Firebase ID tokens (issued after phone-OTP on the client) without
// the firebase-admin SDK. Uses jsonwebtoken + Google's public key endpoint.
// Saves ~25 MB from the Vercel lambda bundle.

const https = require('https');
const jwt = require('jsonwebtoken');

let cachedKeys = null;
let cacheExpiry = 0;

function fetchPublicKeys() {
  return new Promise((resolve, reject) => {
    https.get(
      'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const keys = JSON.parse(data);
            const cc = res.headers['cache-control'] || '';
            const match = cc.match(/max-age=(\d+)/);
            const maxAge = match ? parseInt(match[1], 10) : 3600;
            cacheExpiry = Date.now() + maxAge * 1000;
            cachedKeys = keys;
            resolve(keys);
          } catch (e) {
            reject(new Error('Failed to parse Firebase public keys: ' + e.message));
          }
        });
      }
    ).on('error', (e) => reject(new Error('Failed to fetch Firebase public keys: ' + e.message)));
  });
}

async function getPublicKeys() {
  if (cachedKeys && Date.now() < cacheExpiry) return cachedKeys;
  return fetchPublicKeys();
}

// Verify a Firebase ID token (typically obtained after phone-OTP on the client).
// Returns the decoded token: { uid, phone_number, email?, ... }
async function verifyIdToken(idToken) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID env var not set');

  let kid;
  try {
    const headerB64 = idToken.split('.')[0];
    const header = JSON.parse(Buffer.from(headerB64, 'base64').toString('utf8'));
    kid = header.kid;
  } catch {
    throw new Error('Malformed Firebase ID token');
  }

  const keys = await getPublicKeys();
  const cert = keys[kid];
  if (!cert) throw new Error(`Firebase public key not found for kid: ${kid}`);

  return jwt.verify(idToken, cert, {
    algorithms: ['RS256'],
    audience: projectId,
    issuer: `https://securetoken.google.com/${projectId}`,
  });
}

module.exports = { verifyIdToken };
