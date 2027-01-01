import { Router } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { recordFile, fileNameFor } from '../lib/files.js';
import { staffOf } from '../lib/showcaseAccess.js';
import { rateLimit } from '../lib/rateLimit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Android's gallery saves a resized PNG, WebP or HEIC photo as JPEG but keeps the old name, so a picture is
// known by its first bytes, never by its name. The stored file gets the ending that matches.
const PICTURES = ['.png', '.jpg', '.jpeg', '.webp', '.heic', '.heif'];
export function pictureExt(filePath) {
  const b = Buffer.alloc(12);
  const fd = fs.openSync(filePath, 'r');
  try { fs.readSync(fd, b, 0, 12, 0); } finally { fs.closeSync(fd); }
  if (b.toString('hex').startsWith('89504e470d0a1a0a')) return '.png';
  if (b.toString('hex').startsWith('ffd8ff')) return '.jpg';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  if (b.toString('latin1', 4, 8) === 'ftyp' && /^(hei|hev|mif|msf)/.test(b.toString('latin1', 8, 12))) return '.heic';
  return '';
}

const ALLOWED = ['.heic', '.heif', '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.ai', '.psd', '.cdr', '.eps', '.zip'];

function verifyAndSanitizeUpload(filePath, ext) {
  const buf = fs.readFileSync(filePath);
  if (!buf.length) return false;
  const hex = buf.subarray(0, 12).toString('hex');
  if (ext === '.png' && !hex.startsWith('89504e470d0a1a0a')) return false;
  if ((ext === '.jpg' || ext === '.jpeg') && !hex.startsWith('ffd8ff')) return false;
  if (ext === '.webp' && !(buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP')) return false;
  if (ext === '.pdf' && !buf.subarray(0, 5).toString('ascii').startsWith('%PDF-')) return false;
  if (ext === '.zip' && !hex.startsWith('504b0304') && !hex.startsWith('504b0506')) return false;
  if (ext === '.svg') {
    const cleaned = buf.toString('utf8')
      .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
      .replace(/<foreignObject[\s\S]*?>[\s\S]*?<\/foreignObject>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
      .replace(/javascript:/gi, '');
    fs.writeFileSync(filePath, cleaned, 'utf8');
  }
  return true;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => cb(null, fileNameFor(file.originalname)),
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = ALLOWED.includes(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : new Error('This file type cannot be uploaded. Use a JPG, PNG or WebP photo, a PDF, or a design file (AI, PSD, CDR, EPS, SVG, ZIP).'), ok);
  },
});

const r = Router();
r.post('/', rateLimit({ tier: 'uploads', windowMs: 10 * 60e3, max: 60 }), (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'This file is over 25 MB. Please choose a smaller one.' : err.message });
    if (!req.file) return res.status(400).json({ error: 'No file received.' });
    let ext = path.extname(req.file.originalname).toLowerCase();
    if (PICTURES.includes(ext)) {
      const real = pictureExt(req.file.path);
      if (!real || real === '.heic') {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: real ? 'This iPhone photo (HEIC) cannot be shown on every phone. Please save it as JPG and add it again.' : 'This photo is damaged or not a picture. Please choose another one.' });
      }
      if (real !== ext && !(real === '.jpg' && ext === '.jpeg')) {
        const named = req.file.path.slice(0, -ext.length) + real;
        fs.renameSync(req.file.path, named);
        req.file.path = named;
        req.file.filename = path.basename(named);
        req.file.originalname = req.file.originalname.slice(0, -ext.length) + real;
        ext = real;
      }
    }
    if (!verifyAndSanitizeUpload(req.file.path, ext)) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'Uploaded file content does not match its extension.' });
    }
    const staff = await staffOf(req).catch(() => null);
    recordFile({ url: `/uploads/${req.file.filename}`, name: req.file.originalname, size: req.file.size, by: staff?.name || 'Client' });
    res.json({ url: `/uploads/${req.file.filename}`, name: req.file.originalname, size: req.file.size });
  });
});

export default r;
