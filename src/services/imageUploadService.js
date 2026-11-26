const multer = require('multer');
const path = require('path');
const crypto = require('crypto');

// Multer: memory storage — no local disk writes (serverless-safe)
const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
  const allowedTypes = /jpeg|jpg|png|gif|webp/;
  const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
  const mimetype = allowedTypes.test(file.mimetype);
  if (mimetype && extname) {
    return cb(null, true);
  }
  cb(new Error('Only image files are allowed (jpeg, jpg, png, gif, webp)'));
};

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter,
});

// Parse CLOUDINARY_URL = cloudinary://api_key:api_secret@cloud_name
function getCloudinaryCredentials() {
  const url = process.env.CLOUDINARY_URL;
  if (!url) throw new Error('CLOUDINARY_URL env var not set');
  const parsed = new URL(url);
  return {
    cloudName: parsed.hostname,
    apiKey: parsed.username,
    apiSecret: parsed.password,
  };
}

// Upload buffer to Cloudinary via REST API — no SDK needed.
// Requires env var: CLOUDINARY_URL=cloudinary://api_key:api_secret@cloud_name
async function uploadToCloudinary(buffer, folder = 'laundrylobby', mimeType = 'image/jpeg') {
  const { cloudName, apiKey, apiSecret } = getCloudinaryCredentials();

  const timestamp = Math.round(Date.now() / 1000);
  const paramsToSign = `folder=${folder}&timestamp=${timestamp}`;
  const signature = crypto.createHash('sha1')
    .update(paramsToSign + apiSecret)
    .digest('hex');

  const base64 = buffer.toString('base64');
  const dataUri = `data:${mimeType};base64,${base64}`;

  const body = new URLSearchParams();
  body.append('file', dataUri);
  body.append('folder', folder);
  body.append('timestamp', String(timestamp));
  body.append('api_key', apiKey);
  body.append('signature', signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
    method: 'POST',
    body,
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Cloudinary upload failed (${res.status}): ${err}`);
  }

  return res.json(); // { secure_url, public_id, width, height, format, bytes, ... }
}

const validateImage = async (buffer) => {
  const sizeBytes = buffer.length;
  if (sizeBytes > 5 * 1024 * 1024) {
    throw new Error('Image too large. Maximum 5MB');
  }
  if (sizeBytes < 100) {
    throw new Error('Image file appears to be empty or corrupt');
  }
  return { size: sizeBytes };
};

const uploadImage = async (buffer, originalname, options = {}) => {
  await validateImage(buffer);

  const folder = options.folder || 'laundrylobby/banners';
  const ext = path.extname(originalname).toLowerCase().replace('.', '') || 'jpeg';
  const mimeType = `image/${ext === 'jpg' ? 'jpeg' : ext}`;

  const result = await uploadToCloudinary(buffer, folder, mimeType);

  return {
    success: true,
    url: result.secure_url,
    publicId: result.public_id,
    filename: result.public_id,
    size: result.bytes,
    width: result.width,
    height: result.height,
    format: result.format,
  };
};

// Delete image from Cloudinary by public_id
const deleteImage = async (publicIdOrUrl) => {
  try {
    let cloudName, apiKey, apiSecret;
    try {
      ({ cloudName, apiKey, apiSecret } = getCloudinaryCredentials());
    } catch {
      return false;
    }

    // Accept either a public_id or a Cloudinary URL
    let publicId = publicIdOrUrl;
    if (publicIdOrUrl.startsWith('http')) {
      const match = publicIdOrUrl.match(/\/v\d+\/(.+)\.[a-z]+$/i);
      if (match) publicId = match[1];
    }

    const timestamp = Math.round(Date.now() / 1000);
    const paramsToSign = `public_id=${publicId}&timestamp=${timestamp}`;
    const signature = crypto.createHash('sha1')
      .update(paramsToSign + apiSecret)
      .digest('hex');

    const body = new URLSearchParams();
    body.append('public_id', publicId);
    body.append('timestamp', String(timestamp));
    body.append('api_key', apiKey);
    body.append('signature', signature);

    const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`, {
      method: 'POST',
      body,
    });

    return res.ok;
  } catch (err) {
    console.error('Cloudinary delete error:', err);
    return false;
  }
};

// Returns a Cloudinary transformation URL for a thumbnail
// Works without any processing on the backend
const generateThumbnailUrl = (cloudinaryUrl, size = 200) => {
  if (!cloudinaryUrl || !cloudinaryUrl.includes('cloudinary.com')) return cloudinaryUrl;
  return cloudinaryUrl.replace('/upload/', `/upload/w_${size},h_${size},c_fill,f_webp,q_70/`);
};

module.exports = {
  upload,
  validateImage,
  uploadImage,
  deleteImage,
  generateThumbnailUrl,
};
