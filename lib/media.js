// Photos and files on their way out: logo on client photos, and "download" links with the right file name.
import { Router } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import { col, getSettings } from './db.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOTS = [path.join(HERE, '..', 'uploads'), path.join(HERE, '..', '..', 'website-backend', 'uploads')];
const CACHE = process.env.WATERMARK_CACHE || path.join(os.tmpdir(), 'koncept-watermark');
const SCRIPT = path.join(HERE, '..', 'services', 'watermark.py');
const IMG_HOSTS = new Set(['konceptwebsite.piyushassudani.in', 'res.cloudinary.com', 'konceptapp.piyushassudani.in']);
const PHOTO = /\.(?:jpe?g|png|webp)$/i;
const MAX = 40 * 1024 * 1024;

/** The file behind "/uploads/…", or '' when it isn't one of ours. */
export function localFile(url) {
  const m = /^\/uploads\/([\w./ %()-]+)$/.exec(String(url || '').split('?')[0]);
  if (!m) return '';
  let rel;
  try { rel = decodeURIComponent(m[1]); } catch { return ''; }
  for (const root of ROOTS) {
    const f = path.resolve(root, rel);
    if (f.startsWith(root + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile()) return f;
  }
  return '';
}

/** The address a client's browser should load a product photo from. */
export function clientPhoto(url) {
  if (!url || getSettings().watermarkPhotos !== true) return url;
  if (url.startsWith('/uploads/') && PHOTO.test(url)) return `/photo${url.slice('/uploads'.length)}`;
  try { if (IMG_HOSTS.has(new URL(url).hostname)) return `/photo?u=${encodeURIComponent(url)}`; } catch {}
  return url;
}
export const clientPhotos = (list) => (Array.isArray(list) ? list.map(clientPhoto) : []);

async function remote(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || !IMG_HOSTS.has(u.hostname.toLowerCase())) return null;
  const r = await fetch(u, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!r.ok || Number(r.headers.get('content-length')) > MAX) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.length > MAX ? null : { buf, type: r.headers.get('content-type') || 'application/octet-stream' };
}

const making = new Map();
function stamped(src, key) {
  const s = getSettings();
  const name = String(s.workspaceName || s.storeName || 'FlowKase').slice(0, 40);
  const logo = PHOTO.test(s.logoUrl || '') ? localFile(s.logoUrl) : '';
  const out = path.join(CACHE, `${crypto.createHash('sha1').update([key, fs.statSync(src).mtimeMs, s.logoUrl || '', name].join('|')).digest('hex')}.jpg`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (!making.has(out)) {
    fs.mkdirSync(CACHE, { recursive: true });
    const tmp = `${out}.${process.pid}.tmp`;
    making.set(out, new Promise((resolve) => {
      execFile(process.env.PYTHON_BIN || 'python3', ['-I', SCRIPT, src, tmp, logo, name], { timeout: 30e3 }, (err) => {
        making.delete(out);
        if (err) { console.warn('[watermark]', err.message.slice(0, 200)); return resolve(''); }
        fs.renameSync(tmp, out);
        resolve(out);
      });
    }));
  }
  return making.get(out);
}

const asName = (v, fb) => String(v || fb || 'file').replace(/[^\p{L}\p{N}._ ()-]+/gu, '-').replace(/^\.+/, '').slice(0, 120) || 'file';

export function createMediaRouter() {
  const r = Router();
  // Product photo with the logo on it. Without Python or on a broken photo the plain one is shown.
  const photo = async (req, res) => {
    let tmp = '';
    try {
      const u = req.query.u ? String(req.query.u) : `/uploads/${[].concat(req.params.file || []).join('/')}`;
      let src = localFile(u);
      if (!src && req.query.u) {
        const got = await remote(u);
        if (!got || !got.type.startsWith('image/')) return res.status(404).end();
        fs.mkdirSync(CACHE, { recursive: true });
        // One copy per address, so the same photo isn't fetched and stamped again and again.
        src = path.join(CACHE, `src-${crypto.createHash('sha1').update(u).digest('hex')}`);
        if (!fs.existsSync(src)) { tmp = `${src}.${process.pid}.tmp`; fs.writeFileSync(tmp, got.buf); fs.renameSync(tmp, src); }
      }
      if (!src) return res.status(404).end();
      const out = getSettings().watermarkPhotos === true ? await stamped(src, u) : '';
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      if (!out && !PHOTO.test(src)) return res.redirect(u);
      return res.sendFile(out || src);
    } catch { return res.status(404).end(); }
  };
  r.get('/photo', photo);
  r.get('/photo/*file', photo);

  // Save any photo or uploaded file to the phone: /api/download?u=/uploads/x.pdf&name=Price list.pdf
  r.get('/api/download', async (req, res) => {
    try {
      const u = String(req.query.u || '');
      const ext = (p) => (path.extname(String(p).split('?')[0]) || '').slice(0, 6);
      const send = (name) => {
        const nice = asName(name, 'file');
        res.setHeader('Content-Disposition', `attachment; filename="${nice.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nice)}`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
      };
      const rec = col('files').find((f) => f.url === u);
      const withExt = (n, e) => (n && e && path.extname(n).toLowerCase() !== e.toLowerCase() ? `${n}${e}` : n);
      const f = localFile(u);
      if (f) {
        send(withExt(String(req.query.name || rec?.name || path.basename(f)), path.extname(f)));
        return res.sendFile(f);
      }
      const got = u.startsWith('https://') ? await remote(u) : null;
      if (!got) return res.status(404).type('text').send('This file was not found.');
      const e = ext(new URL(u).pathname) || `.${(got.type.split('/')[1] || 'jpg').split(/[;+]/)[0]}`;
      send(withExt(String(req.query.name || path.basename(new URL(u).pathname)), e));
      res.setHeader('Content-Type', got.type);
      return res.send(got.buf);
    } catch { return res.status(502).type('text').send('The file could not be downloaded. Please try again.'); }
  });
  return r;
}
