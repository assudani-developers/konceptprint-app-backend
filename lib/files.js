// Every file that comes in is kept and listed here: uploads, imported price lists, client files, WhatsApp files.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { col, insert, update, findById } from './db.js';

export const UPLOAD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'uploads');
const IMG = /\.(?:jpe?g|png|webp|svg|gif)$/i;
export const kindOf = (name) => (IMG.test(name) ? 'image' : /\.pdf$/i.test(name) ? 'pdf' : /\.(?:mp4|mov|webm)$/i.test(name) ? 'video' : /\.(?:xlsx?|csv)$/i.test(name) ? 'sheet' : /\.(?:ai|psd|cdr|eps)$/i.test(name) ? 'design' : 'other');

export const fileNameFor = (original) => {
  const ext = path.extname(original || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 6);
  const base = path.basename(original || '', path.extname(original || '')).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'file';
  return `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}-${base}${ext}`;
};

export function recordFile({ url, name, size = 0, by = '', source = 'upload', note = '' }) {
  return insert('files', { url, name: String(name || path.basename(url)).slice(0, 160), kind: kindOf(url), size, by, source, note: String(note).slice(0, 160), productIds: [], at: new Date().toISOString() });
}

/** Keep a file that arrived in memory (an imported PDF, a lead sheet, a photo from Drive or WhatsApp). */
export function keepBuffer(buffer, name, meta = {}) {
  const file = fileNameFor(name);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, file), buffer);
  return recordFile({ url: `/uploads/${file}`, name, size: buffer.length, ...meta });
}

export function linkProducts(fileId, productIds) {
  const f = fileId && findById('files', fileId);
  if (!f || !productIds.length) return;
  update('files', f.id, { productIds: [...new Set([...(f.productIds || []), ...productIds])].slice(0, 1000) });
}

// Files saved before this list existed are found through the records that use them.
const PLACES = [
  ['products', 'Product', (x) => x.name], ['mockups', 'Mockup', (x) => x.title || x.clientName || x.productName], ['showcases', 'Order', (x) => [x.number, x.company || x.clientName].filter(Boolean).join(' · ')],
  ['purchaseOrders', 'Purchase order', (x) => x.number || x.poNumber], ['stockMoves', 'Stock bill', (x) => x.ref || x.item], ['payments', 'Bill', (x) => x.invoiceNumber], ['dispatches', 'Dispatch', (x) => x.challanNumber],
  ['samples', 'Sample', (x) => x.productName], ['giftBoxes', 'Gift box', (x) => x.name], ['giftBuilds', 'Gift box order', (x) => x.name || x.company], ['suppliers', 'Supplier', (x) => x.name],
  ['customers', 'Client', (x) => x.company || x.name], ['jobWork', 'Job work', (x) => x.number], ['waMessages', 'WhatsApp', () => 'Chat'], ['waMedia', 'WhatsApp', (x) => x.title], ['orders', 'Order', (x) => x.number], ['quotes', 'Enquiry', (x) => x.name],
];
export function usedFiles() {
  const out = new Map();
  for (const [name, label, title] of PLACES) {
    for (const row of col(name)) {
      const walk = (v, top, depth, fileName) => {
        if (typeof v === 'string') {
          if (!v.startsWith('/uploads/')) return;
          const url = v.split('?')[0];
          const hit = out.get(url) || { url, name: '', at: row.createdAt || '', used: [] };
          if (fileName) hit.name = fileName;
          // What a client sent while approving is mostly their purchase order, with the prices on it.
          const text = `${top === 'approvalFiles' ? 'Client PO' : label}: ${title(row) || row.id}`;
          if (hit.used.length < 6 && !hit.used.includes(text)) hit.used.push(text);
          out.set(url, hit);
        } else if (v && typeof v === 'object' && depth < 6) {
          for (const [kk, x] of Object.entries(v)) walk(x, depth ? top : kk, depth + 1, kk === 'url' && typeof v.name === 'string' ? v.name : '');
        }
      };
      walk(row, '', 0, '');
    }
  }
  return out;
}

/** allow: which files this person may see. */
export function allFiles({ q = '', kind = '', limit = 300, allow = () => true } = {}) {
  const used = usedFiles();
  const seen = new Set();
  const rows = col('files').map((f) => {
    seen.add(f.url);
    const names = (f.productIds || []).map((id) => findById('products', id)?.name).filter(Boolean);
    return { ...f, used: used.get(f.url)?.used || [], products: names.slice(0, 200), productCount: names.length };
  });
  for (const u of used.values()) {
    if (!seen.has(u.url)) rows.push({ id: u.url, url: u.url, name: u.name || path.basename(u.url), kind: kindOf(u.url), size: 0, by: '', source: 'older', at: u.at, used: u.used, products: [], productCount: 0 });
  }
  const s = q.toLowerCase();
  const hit = rows.filter((f) => allow(f) && (!s || [f.name, f.by, f.note, ...f.used, ...f.products].join(' ').toLowerCase().includes(s)));
  const counts = { all: hit.length };
  for (const f of hit) counts[f.kind] = (counts[f.kind] || 0) + 1;
  return { counts, files: hit.filter((f) => !kind || f.kind === kind).sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, limit) };
}
