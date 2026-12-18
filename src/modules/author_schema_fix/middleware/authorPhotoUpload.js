import multer from 'multer';
import path from 'path';

/**
 * multer's cheap first layer for the author photo (Author & Schema Auto-Fix profile form): ONE file in the field
 * `file`, a JPEG / PNG / WEBP name and declared type, at most a little over 8MB. Both checks are spoofable; the real
 * check decodes the bytes (authorProfileService.uploadPhoto). memoryStorage(): the bytes live only for this request.
 */
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const MAX_BYTES = 8 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES + 64 * 1024, files: 1, fields: 5, parts: 7 },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(file.mimetype) || !ALLOWED_EXTENSIONS.has(ext)) return cb(new Error('Use a JPEG, PNG or WEBP image.'));
    return cb(null, true);
  },
});

export function handleAuthorPhotoUpload(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ success: false, message: 'The photo must be 8MB or smaller.', code: 'INVALID_VALUE', fields: { photo: 'The photo must be 8MB or smaller.' } });
      return res.status(400).json({ success: false, message: 'The upload could not be read. Choose the photo again.', code: 'INVALID_VALUE', fields: { photo: 'Choose the photo again.' } });
    }
    return res.status(400).json({ success: false, message: err.message || 'Use a JPEG, PNG or WEBP image.', code: 'INVALID_VALUE', fields: { photo: err.message || 'Use a JPEG, PNG or WEBP image.' } });
  });
}

export default { handleAuthorPhotoUpload };
