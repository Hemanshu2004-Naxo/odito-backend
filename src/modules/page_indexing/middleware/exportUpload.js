import multer from 'multer';
import { MAX_UPLOAD_BYTES } from '../service/exportFile.js';

/** One file in memory, never on disk. What it is gets decided by reading it (exportFile.js), not by its name. */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 } }).single('file');

export function handleExportUpload(req, res, next) {
  upload(req, res, (error) => {
    if (error?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ success: false, code: 'FILE_TOO_LARGE', message: `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.` });
    if (error || !req.file) return res.status(400).json({ success: false, code: 'NO_FILE', message: 'Choose the CSV or ZIP file that Search Console exported.' });
    if (!/\.(csv|zip)$/i.test(req.file.originalname || '')) return res.status(400).json({ success: false, code: 'BAD_FILE_TYPE', message: 'Only a .csv or .zip file from Search Console can be uploaded.' });
    return next();
  });
}
