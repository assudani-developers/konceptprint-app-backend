// Product videos: whatever the phone sends is checked, shrunk to a small 720p MP4 with a poster picture,
// and only that small copy is kept. The big original is deleted as soon as the work ends.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import multer from 'multer';
import { PRODUCT_VIDEO as LIMIT } from './limits.js';
import { UPLOAD_DIR, recordFile } from './files.js';
import { col, update } from './db.js';

const TMP = path.join(os.tmpdir(), 'koncept-video');
const OUT = path.join(UPLOAD_DIR, 'videos');
const EXT = ['.mp4', '.mov', '.m4v', '.3gp', '.webm', '.mkv'];
const bin = (name, env) => process.env[env] || ['/opt/homebrew/bin/', '/usr/local/bin/', '/usr/bin/'].map((d) => d + name).find((f) => fs.existsSync(f)) || name;
const fail = (message) => Object.assign(new Error(message), { friendly: true });
const drop = (f) => fs.promises.unlink(f).catch(() => {});

export const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => fs.mkdir(TMP, { recursive: true }, (e) => cb(e, TMP)),
    filename: (_req, _file, cb) => cb(null, `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}.in`),
  }),
  limits: { fileSize: LIMIT.maxUploadMb * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = EXT.includes(path.extname(file.originalname || '').toLowerCase()) || /^video\//.test(file.mimetype || '');
    cb(ok ? null : fail('Choose a video file (MP4, MOV or WEBM).'), ok);
  },
}).single('file');

/** The container from the first bytes, never from the name. A playlist dressed up as .mp4 is refused here. */
function containerOf(file) {
  const b = Buffer.alloc(12);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, b, 0, 12, 0); } finally { fs.closeSync(fd); }
  if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(b.subarray(4, 8).toString('latin1'))) return 'mov';
  return b.subarray(0, 4).toString('hex') === '1a45dfa3' ? 'matroska' : '';
}

function run(cmd, args, { timeout, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.stdout.on('data', (d) => { if (onLine) onLine(String(d)); else out += d; });
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', (e) => { clearTimeout(t); reject(e.code === 'ENOENT' ? fail('Videos are not set up on the server yet: ffmpeg has to be installed.') : e); });
    p.on('close', (code) => { clearTimeout(t); if (code === 0) resolve(out); else reject(Object.assign(new Error(err || `exit ${code}`), { code })); });
  });
}

const clock = (s) => (s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} sec` : `${Math.round(s)} seconds`);

/** The phone's file in, { url, poster, seconds, size } out. Always removes the file it was given. */
export async function shrinkVideo(input, name, by, progress = () => {}) {
  const id = `${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`;
  const mp4 = path.join(OUT, `${id}.mp4`);
  const jpg = path.join(OUT, `${id}.jpg`);
  const half = path.join(TMP, `${id}.mp4`);
  try {
    const kind = containerOf(input);
    if (!kind) throw fail('This file is not a video we can read. Choose an MP4, MOV or WEBM.');
    const from = ['-protocol_whitelist', 'file', '-f', kind, '-i', input];
    let info;
    try {
      info = JSON.parse(await run(bin('ffprobe', 'FFPROBE_BIN'), ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,duration', '-of', 'json', ...from], { timeout: 30e3 }));
    } catch (e) { if (e.friendly) throw e; throw fail('This video is damaged or incomplete. Please choose another one.'); }
    if (!info.streams?.some((x) => x.codec_type === 'video')) throw fail('There is no picture in this file. Choose a video.');
    const told = Number(info.format?.duration) || Math.max(0, ...info.streams.map((x) => Number(x.duration) || 0));
    if (told > LIMIT.maxSeconds + 1) throw fail(`This video is ${clock(told)} long. Keep it to ${LIMIT.maxSeconds} seconds.`);

    const side = LIMIT.longSidePx;
    await run(bin('ffmpeg', 'FFMPEG_BIN'), ['-v', 'error', '-nostdin', '-y', ...from,
      '-t', String(LIMIT.maxSeconds + 1), '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-sn', '-dn',
      '-vf', `scale='if(gte(iw,ih),min(${side},iw),-2)':'if(gte(iw,ih),-2,min(${side},ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=30,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-maxrate', '1200k', '-bufsize', '2400k', '-threads', '2',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-movflags', '+faststart', '-progress', 'pipe:1', half], {
      timeout: 8 * 60e3,
      onLine: (l) => { const m = /out_time_us=(\d+)/.exec(l); if (m && told) progress((Number(m[1]) / 1e6 / told) * 95); },
    });
    const made = JSON.parse(await run(bin('ffprobe', 'FFPROBE_BIN'), ['-v', 'error', '-show_entries', 'format=duration:stream=width,height', '-of', 'json', half], { timeout: 30e3 }));
    const seconds = Number(made.format?.duration) || 0;
    // Some files don't tell their length up front, so the finished copy is measured too.
    if (seconds > LIMIT.maxSeconds + 0.95) throw fail(`This video is longer than ${LIMIT.maxSeconds} seconds. Please send a shorter one.`);
    if (!(seconds > 0)) throw fail('This video is empty. Please choose another one.');
    fs.mkdirSync(OUT, { recursive: true });
    await run(bin('ffmpeg', 'FFMPEG_BIN'), ['-v', 'error', '-nostdin', '-y', '-ss', String(Math.min(1, seconds / 3)), '-i', half, '-frames:v', '1', '-q:v', '5', '-update', '1', jpg], { timeout: 30e3 });
    await fs.promises.copyFile(half, mp4);
    const size = fs.statSync(mp4).size;
    const pic = made.streams?.find((x) => x.width) || {};
    const url = `/uploads/videos/${id}.mp4`;
    const poster = `/uploads/videos/${id}.jpg`;
    const rec = recordFile({ url, name: name || 'video.mp4', size, by, source: 'product_video' });
    const video = { url, poster, seconds: Math.max(1, Math.round(seconds)), size, width: pic.width || 0, height: pic.height || 0 };
    update('files', rec.id, { video });
    return video;
  } catch (e) {
    await Promise.all([drop(mp4), drop(jpg)]);
    if (e.friendly) throw e;
    console.warn('[video]', String(e.message).slice(0, 300));
    throw fail('This video could not be prepared. Please try another one.');
  } finally {
    await Promise.all([drop(input), drop(half)]);
  }
}

/** Only videos this server made itself, with the length and poster it measured. The app's own numbers are ignored. */
export function cleanVideos(raw) {
  const out = [];
  for (const v of Array.isArray(raw) ? raw : []) {
    const url = typeof v === 'string' ? v : String(v?.url || '');
    const rec = col('files').find((f) => f.url === url && f.video);
    if (rec && !out.some((x) => x.url === url)) out.push(rec.video);
  }
  return out.slice(0, LIMIT.maxCount);
}
export function videosProblem(raw) {
  if (raw == null) return '';
  if (!Array.isArray(raw)) return 'The videos could not be read. Please add them again.';
  if (raw.length > LIMIT.maxCount) return `A product can have ${LIMIT.maxCount} videos at most.`;
  if (cleanVideos(raw).length !== raw.length) return 'One of the videos was not uploaded properly. Please add it again.';
  return '';
}
