// Product photos from a Google Drive link that is open to "anyone with the link": one file or a whole folder.
import { keepBuffer } from './files.js';

const HOST = /^(?:drive|docs)\.google\.com$/;
export function readDriveLink(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !HOST.test(u.hostname)) return null;
  const folder = /\/folders\/([\w-]{10,})/.exec(u.pathname);
  if (folder) return { folder: folder[1] };
  const file = /\/d\/([\w-]{10,})/.exec(u.pathname)?.[1] || (/^[\w-]{10,}$/.test(u.searchParams.get('id') || '') ? u.searchParams.get('id') : '');
  return file ? { file } : null;
}
/** Files in Drive's plain folder page: [{ id, name }]. */
export function filesInFolderPage(html) {
  const out = [];
  for (const part of String(html).split('id="entry-').slice(1)) {
    const id = /^([\w-]{10,})"/.exec(part)?.[1];
    const name = /flip-entry-title">([^<]*)</.exec(part)?.[1] || '';
    if (id && /\/file\/d\//.test(part)) out.push({ id, name: name.replace(/&amp;/g, '&') });
  }
  return out;
}
const typeOf = (b) => (b.subarray(0, 3).toString('hex') === 'ffd8ff' ? '.jpg' : b.subarray(0, 4).toString('hex') === '89504e47' ? '.png' : b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' ? '.webp' : '');

export async function drivePhotos(link, by, get = fetch) {
  const ref = readDriveLink(link);
  if (!ref) return { error: 'Paste a Google Drive file or folder link.' };
  let list = [{ id: ref.file, name: '' }];
  if (ref.folder) {
    const r = await get(`https://drive.google.com/embeddedfolderview?id=${ref.folder}`, { signal: AbortSignal.timeout(20000) });
    list = r.ok ? filesInFolderPage(await r.text()) : [];
    if (!list.length) return { error: 'No photos found. In Drive, set the folder to "Anyone with the link can view" and try again.' };
  }
  const photos = [];
  for (const f of list.slice(0, 60)) {
    try {
      const r = await get(`https://drive.usercontent.google.com/download?id=${f.id}&export=download`, { signal: AbortSignal.timeout(30000) });
      if (!r.ok || Number(r.headers.get('content-length')) > 20e6) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      const ext = typeOf(buf);
      if (!ext || buf.length > 20e6) continue;
      const name = (f.name || `drive-photo${ext}`).replace(/\.\w{2,5}$/, '') + ext;
      const rec = keepBuffer(buf, name, { by, source: 'drive' });
      photos.push({ url: rec.url, name });
    } catch {}
  }
  if (!photos.length) return { error: 'The photo could not be opened. In Drive, set it to "Anyone with the link can view" and try again.' };
  return { photos, skipped: list.length - photos.length };
}
