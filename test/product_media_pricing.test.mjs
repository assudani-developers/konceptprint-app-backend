import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unitPrice, sizeProblem, parseSize, sizeText, chargedInches, normaliseSelections, SIZE_KEY } from '../lib/pricing.js';
import { PRODUCT_VIDEO, PRODUCT_PHOTO, productLimits } from '../lib/limits.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sized = (basis, tiers, rollWidth = 22) => ({ sizePrice: { basis, rollWidth }, tiers });
const at = (v) => ({ [SIZE_KEY]: v });

test('DTF: price per square inch and per running inch', () => {
  const p = sized('sqin', [{ min: 1, price: 0.9 }, { min: 50, price: 0.5 }]);
  assert.equal(unitPrice(p, 1, at('10 × 12 in')), 108);
  assert.equal(unitPrice(p, 60, at('10x12')), 60, 'the bulk rate counts pieces');
  assert.equal(unitPrice(p, 1, at('10.5 x 4.25')), 40.16);
  const roll = sized('inch', [{ min: 1, price: 10 }]);
  assert.equal(chargedInches(roll, at('22 x 39')), 39);
  assert.equal(chargedInches(roll, at('39 x 22')), 39, 'turned to fit the roll');
  assert.equal(chargedInches(roll, at('10 x 12')), 10, 'the shorter length off the roll');
  assert.equal(sizeText(parseSize('10*12')), '10 × 12 in');
  assert.deepEqual(normaliseSelections({ ...p, options: [] }, at('10*12')), at('10 × 12 in'));
});

test('DTF: a missing, odd or too wide size is never given a price', () => {
  const p = sized('sqin', [{ min: 1, price: 0.9 }]);
  for (const bad of ['', 'abc', '0x5', '-5x3', '10', '99999x1', undefined]) {
    assert.ok(sizeProblem(p, at(bad)), String(bad));
    assert.equal(unitPrice(p, 1, at(bad)), 0);
  }
  assert.match(sizeProblem(p, at('30 x 40')), /22 inches/);
  assert.equal(sizeProblem({ tiers: p.tiers }, {}), '', 'other products need no size');
});

test('photo and video rules come from one place', () => {
  assert.deepEqual(productLimits(), { photo: PRODUCT_PHOTO, video: PRODUCT_VIDEO });
  assert.ok(PRODUCT_PHOTO.label.includes(`${PRODUCT_PHOTO.px} × ${PRODUCT_PHOTO.px}`));
  assert.ok(PRODUCT_VIDEO.label.includes(`${PRODUCT_VIDEO.maxCount} videos`) && PRODUCT_VIDEO.label.includes(`${PRODUCT_VIDEO.maxSeconds} seconds`) && PRODUCT_VIDEO.label.includes(`${PRODUCT_VIDEO.maxUploadMb} MB`));
});

// ---- Catalogue PDFs, each laid out differently ----
const py = process.env.PYTHON_BIN || 'python3';
const hasPdf = spawnSync(py, ['-I', '-c', 'import fitz, PIL']).status === 0;
const MAKE = `
import fitz, io, sys
from PIL import Image, ImageDraw
def pic(i):
    im=Image.new('RGB',(400,400),((i*47)%200+30,(i*83)%200+30,(i*29)%200+40)); ImageDraw.Draw(im).ellipse((90,60,310,340),fill=(230,230,220))
    b=io.BytesIO(); im.save(b,'JPEG'); return b.getvalue()
N=[('Steel Bottle',345),('Ceramic Mug',120),('Leather Diary',260),('Metal Pen',85)]
out=sys.argv[1]
d=fitz.open(); p=d.new_page(); p.insert_text((50,50),'SHREE TRADERS PRICE LIST 2026',fontsize=16)
for x,t in ((50,'Code'),(130,'Item Name'),(330,'MOQ'),(430,'Rate')): p.insert_text((x,100),t)
for i,(n,r) in enumerate(N):
    for x,t in ((50,'ST-%d'%(101+i)),(130,n),(330,'50'),(430,'%d.00'%r)): p.insert_text((x,130+i*28),t)
d.save(out+'/table.pdf')
d=fitz.open(); p=d.new_page()
for i,(n,r) in enumerate(N):
    x=40+(i%2)*270; y=40+(i//2)*300; p.insert_image(fitz.Rect(x,y,x+200,y+200),stream=pic(i)); p.insert_text((x,y+218),n,fontsize=13)
    if i<3: p.insert_text((x,y+234),'Rs %d/-'%r)
    p.insert_text((x,y+248),'Code: GF%d'%(200+i),fontsize=8)
d.save(out+'/grid.pdf')
d=fitz.open(); p=d.new_page()
for i,(n,r) in enumerate(N):
    y=30+i*195; p.insert_image(fitz.Rect(40,y,200,y+160),stream=pic(i)); p.insert_text((230,y+20),'%d INR per pc'%r); p.insert_text((230,y+46),n,fontsize=16)
d.save(out+'/above.pdf')
d=fitz.open(); p=d.new_page()
for i in range(4): p.insert_image(fitz.Rect(40+(i%2)*260,40+(i//2)*300,260+(i%2)*260,260+(i//2)*300),stream=pic(i))
d.save(out+'/photos.pdf')
d=fitz.open(); d.new_page().insert_text((50,50),'x'); d.save(out+'/locked.pdf',encryption=fitz.PDF_ENCRYPT_AES_256,user_pw='a',owner_pw='b')
`;
test('catalogue PDFs of different styles all become drafts', { skip: hasPdf ? false : 'PyMuPDF is not installed' }, async (t) => {
  const { parseCatalogueUpload, cataloguePage, catalogueCrop } = await import('../lib/catalogueOcr.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-pdf-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const made = [];
  t.after(() => made.forEach((u) => fs.rmSync(path.join(DIR, u), { force: true })));
  const script = path.join(tmp, 'make.py');
  fs.writeFileSync(script, MAKE);
  assert.equal(spawnSync(py, ['-I', script, tmp]).status, 0);
  const read = async (f) => { const r = await parseCatalogueUpload({ buffer: fs.readFileSync(path.join(tmp, f)), filename: f, categories: [{ id: 'c', name: 'Gifts', active: true }] }); (r.items || []).forEach((i) => made.push(...(i.images || []))); return r; };
  const brief = (r) => r.items.map((i) => [i.name, i.unitPrice, i.sku]);

  const table = await read('table.pdf');
  assert.deepEqual(brief(table), [['Steel Bottle', 345, 'ST-101'], ['Ceramic Mug', 120, 'ST-102'], ['Leather Diary', 260, 'ST-103'], ['Metal Pen', 85, 'ST-104']]);
  assert.ok(table.items.every((i) => i.minQty === 50 && i.needs.join() === 'photo'));
  const grid = await read('grid.pdf');
  assert.deepEqual(brief(grid), [['Steel Bottle', 345, 'GF200'], ['Ceramic Mug', 120, 'GF201'], ['Leather Diary', 260, 'GF202'], ['Metal Pen', 0, 'GF203']]);
  assert.deepEqual(grid.items.at(-1).needs, ['price'], 'a product without a price is kept for a person to finish');
  assert.ok(grid.items.every((i) => i.images.length === 1));
  assert.deepEqual(brief(await read('above.pdf')).map((x) => x.slice(0, 2)), [['Steel Bottle', 345], ['Ceramic Mug', 120], ['Leather Diary', 260], ['Metal Pen', 85]]);
  const photos = await read('photos.pdf');
  assert.equal(photos.items.length, 4);
  assert.ok(photos.items.every((i) => i.needs.join() === 'name,price' && i.images.length));
  assert.match((await read('locked.pdf')).error, /password/);

  const file = path.join(tmp, 'grid.pdf');
  assert.ok(fs.statSync(await cataloguePage(file, 1)).size > 1000);
  const crop = await catalogueCrop(file, 1, [0.05, 0.05, 0.4, 0.3]);
  made.push(crop.image);
  assert.ok(fs.existsSync(path.join(DIR, crop.image)));
  assert.match((await catalogueCrop(file, 1, [0.1, 0.1, 0.105, 0.105])).error, /bigger/);
});

// ---- Through the running server ----
const PORT = 5083;
const BASE = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const ff = process.env.FFMPEG_BIN || 'ffmpeg';
const hasVideo = spawnSync(ff, ['-version']).status === 0;

test('products through the API: videos, DTF, adding and the retired price list', { skip: LOCAL || process.env.TEST_DATABASE_URL ? false : 'not a local database' }, async (t) => {
  process.env.NODE_ENV = 'test';
  process.env.ADMIN_EMAIL ||= 'admin@konceptprint.in';
  process.env.ADMIN_LOGIN_ID ||= 'konceptstudio';
  process.env.ADMIN_PASSWORD ||= 'Admin@123';
  const db = await import('../lib/db.js');
  const { buildSeed } = await import('../lib/seedData.js');
  const redis = await import('../lib/infra/redisClient.js');
  await db.loadDb();
  await db.resetWithSeed(buildSeed());
  // What an older workspace holds: a client and a product on the price list that is no longer offered.
  const cat = db.col('categories').find((c) => c.active !== false);
  const oldP = db.insert('products', { name: 'Old Trade Mug', slug: 'old-trade-mug', sku: 'OTM', categoryId: cat.id, tiers: [{ min: 1, price: 100 }], active: true, priceLists: { reseller: [{ min: 1, price: 70 }] } });
  const oldC = db.insert('customers', { name: 'Old Trade Client', mobile: '9000000077', priceList: 'reseller' });
  await wait(300);
  await db.close().catch(() => {});
  await redis.closeRedis().catch(() => {});
  const proc = spawn(process.execPath, ['server.js'], { cwd: DIR, env: { ...process.env, PORT: String(PORT), JWT_SECRET: 'media-secret', REDIS_PREFIX: `kp:media:${Date.now()}:`, BYPASS_RATE_LIMIT: '1' }, stdio: ['ignore', 'ignore', 'inherit'] });
  const made = [];
  t.after(async () => { proc.kill('SIGKILL'); await wait(200); made.forEach((u) => fs.rmSync(path.join(DIR, u), { force: true })); });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await wait(200); }
  const call = async (method, url, body, token) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  const owner = (await call('POST', '/api/auth/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD })).body.token;
  assert.ok(owner);
  const W = '/api/workspace';
  const send = async (url, bytes, name) => {
    const fd = new FormData();
    fd.append('file', new Blob([bytes]), name);
    const r = await fetch(BASE + url, { method: 'POST', headers: { Authorization: `Bearer ${owner}` }, body: fd });
    const d = await r.json();
    if (!d.jobId) return d;
    for (let i = 0; i < 200; i++) { const j = (await call('GET', `${W}/jobs/${d.jobId}`, null, owner)).body; if (['done', 'failed'].includes(j.status)) return j; await wait(150); }
    throw new Error('job did not end');
  };
  const add = (x) => call('POST', `${W}/products`, { categoryId: cat.id, tiers: [{ min: 1, price: 100 }], ...x }, owner);

  await t.test('adding: same name, typed commas, a field for every error, one save per form', async () => {
    const a = (await add({ name: 'Twin' })).body;
    const b = (await add({ name: 'Twin', tiers: [{ min: 1, price: '₹1,250.50' }] })).body;
    assert.deepEqual([a.slug, b.slug, b.tiers[0].price], ['twin', 'twin-2', 1250.5]);
    assert.equal((await add({ name: '' })).body.field, 'name');
    assert.equal((await add({ name: 'X', categoryId: '' })).body.field, 'category');
    assert.equal((await add({ name: 'X', tiers: [{ min: 1, price: 'abc' }] })).body.field, 'price');
    await add({ name: 'S1', sku: 'SAME' });
    assert.equal((await add({ name: 'S2', sku: 'same' })).body.field, 'sku');
    const one = (await add({ name: 'Tapped twice', clientRef: 'form-1' })).body;
    assert.equal((await add({ name: 'Tapped twice', clientRef: 'form-1' })).body.id, one.id);
  });

  await t.test('adding: a phone photo keeps working when its name and content differ', async () => {
    const jpg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.alloc(200)]);
    for (const n of ['scaled_shot.png', 'scaled_pic.webp', 'scaled_IMG.heic', 'plain.jpg']) {
      const r = await send('/api/uploads', jpg, n);
      assert.match(r.url || r.error, /^\/uploads\/.*\.jpg$/, n);
      made.push(r.url);
    }
    assert.match((await send('/api/uploads', Buffer.from('<html>no</html>'), 'fake.png')).error, /not a picture/);
  });

  await t.test('import: good rows are saved, bad ones come back with the reason', async () => {
    const r = (await call('POST', `${W}/products/import`, { partial: true, products: [{ name: 'Row A', categoryId: cat.id, tiers: [{ min: 1, price: 5 }] }, { name: '', categoryId: cat.id, tiers: [{ min: 1, price: 5 }] }, { name: 'Row C', categoryId: cat.id, active: false, tiers: [{ min: 1, price: 0 }] }] }, owner)).body;
    assert.equal(r.count, 2);
    assert.deepEqual(r.failed.map((f) => [f.index, f.field]), [[1, 'name']]);
  });

  await t.test('DTF: cart, order, quote, client link and bill agree, whatever price the app sends', async () => {
    const p = (await add({ name: 'DTF Test', sizePrice: { basis: 'sqin', rollWidth: 22 }, tiers: [{ min: 1, price: 0.9 }, { min: 50, price: 0.5 }], variants: [{ id: 'a4', name: 'A4', price: 80 }] })).body;
    assert.equal(p.rateLabel, 'sq inch');
    const item = (size, qty) => ({ productId: p.id, qty, selections: at(size), unit: 0.01, total: 0.01 });
    const quote = (await call('POST', '/api/orders/quote', { items: [item('10x12', 60)] })).body;
    assert.deepEqual([quote.lines[0].unit, quote.lines[0].total], [60, 3600]);
    assert.match((await call('POST', '/api/orders/quote', { items: [item('', 1)] })).body.error, /width and height/);
    const address = { name: 'T', phone: '9000000001', email: 't@example.com', line1: 'x', city: 'Jodhpur', state: 'Rajasthan', pincode: '342001' };
    const order = (await call('POST', '/api/orders', { address, items: [item('10x12', 60)] })).body.order;
    assert.deepEqual([order.items[0].unit, order.subtotal, order.total], [60, 3600, quote.totals.total]);
    const bill = (await call('GET', (await call('GET', `/api/orders/${order.id}`)).body.order.invoiceUrl)).body;
    assert.ok(bill.includes('10 × 12 in') && bill.includes('3,600.00'));

    assert.equal((await call('POST', `/api/p/${p.slug}/enquiry`, { name: 'Ria', phone: '9000000009', qty: 2 })).status, 400);
    const ref = (await call('POST', `/api/p/${p.slug}/enquiry`, { name: 'Ria', phone: '9000000009', qty: 2, size: '10 × 12 in' })).body.reference;
    const sc = (await call('GET', '/api/showcases', null, owner)).body.find((x) => x.number === ref);
    assert.deepEqual([sc.shortlist[0].productName, sc.shortlist[0].total], ['DTF Test — 10 × 12 in', 216]);
    const url = `/api/showcases/${sc.slug}`;
    const two = (await call('PATCH', url, { shortlist: [{ productId: p.id, qty: 2, selections: at('10 × 12 in'), unitOverride: 1 }, { productId: p.id, qty: 5, selections: at('4x4') }, { productId: p.id, qty: 3, variantId: 'a4' }] })).body;
    assert.deepEqual(two.shortlist.map((l) => l.unit), [108, 14.4, 80], 'the client cannot set a price');
    const special = (await call('PATCH', url, { customPrices: { [p.id]: 0.4 } }, owner)).body;
    assert.deepEqual(special.shortlist.map((l) => l.unit), [48, 6.4, 80], 'a special rate is per inch, A4 keeps its price');
  });

  await t.test('customer view: drafts open for the team only, with the reason they are hidden', async () => {
    const d = (await add({ name: 'Secret Draft', active: false })).body;
    const v = (await call('GET', `${W}/products/${d.id}/customer-view`, null, owner)).body;
    assert.match(v.notes.join(' '), /draft/i);
    assert.equal(v.product.supplierPrice, undefined);
    assert.equal((await call('GET', `/p/${d.slug}`)).status, 404);
    assert.match((await call('GET', v.linkUrl.replace(/^https?:\/\/[^/]+/, ''))).body, /Customer view/);
    assert.equal((await call('GET', `${W}/products/${d.id}/customer-view`)).status, 401);
  });

  await t.test('the retired price list is not offered, and those already on it keep their price', async () => {
    const ws = (await call('GET', W, null, owner)).body;
    assert.ok(!JSON.stringify([ws.priceLists, ws.settings, ws.products.find((x) => x.id === oldP.id)]).toLowerCase().includes('reseller'));
    assert.deepEqual(ws.limits.video.maxCount, PRODUCT_VIDEO.maxCount);
    const make = async () => (await call('POST', '/api/showcases', { clientName: 'Old Trade Client', customerId: oldC.id, productIds: [oldP.id], shortlist: [{ productId: oldP.id, qty: 1 }] }, owner)).body;
    assert.equal((await make()).shortlist[0].unit, 70);
    await call('PATCH', `${W}/products/${oldP.id}`, { name: 'Old Trade Mug', priceLists: { wholesale: [{ min: 1, price: 90 }] } }, owner);
    await call('PUT', `${W}/settings`, { customPriceLists: [] }, owner);
    await call('PATCH', `${W}/customers/${oldC.id}`, { name: 'Old Trade Client', priceList: 'reseller' }, owner);
    assert.equal((await make()).shortlist[0].unit, 70, 'editing the product or the client does not lose it');
    const fresh = (await call('POST', `${W}/customers`, { name: 'New', priceList: 'reseller' }, owner)).body;
    assert.equal(fresh.priceList || '', '');
  });

  await t.test('videos: shrunk, limited, streamed in parts, shown on the link', { skip: hasVideo ? false : 'ffmpeg is not installed' }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-vid-test-'));
    const clip = (name, size, sec, rate = 15) => { const f = path.join(tmp, name); spawnSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}`, '-t', String(sec), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', f]); return fs.readFileSync(f); };
    const big = clip('big.mp4', '1920x1080', 4, 30);
    const long = clip('long.mp4', '160x90', PRODUCT_VIDEO.maxSeconds + 5, 5);
    fs.rmSync(tmp, { recursive: true, force: true });
    const up = (b, n) => send(`${W}/products/videos`, b, n);
    const ok = await up(big, 'big.mp4');
    assert.equal(ok.status, 'done', ok.error);
    const v = ok.result;
    made.push(v.url, v.poster);
    assert.ok(v.size < big.length / 3 && Math.max(v.width, v.height) <= PRODUCT_VIDEO.longSidePx, 'only a small copy is kept');
    assert.match((await up(long, 'long.mp4')).error, /60 seconds/);
    assert.match((await up(Buffer.from('#EXTM3U\nfile:///etc/passwd'), 'trick.mp4')).error, /not a video/);
    assert.match((await up(Buffer.from('hi'), 'note.txt')).error, /video file/);

    assert.match((await add({ name: 'V', videos: [v, v, v] })).body.error, /2 videos/);
    assert.match((await add({ name: 'V', videos: [{ url: 'https://example.com/a.mp4' }] })).body.error, /not uploaded/);
    const p = (await add({ name: 'Video Mug', videos: [{ ...v, seconds: 9999 }] })).body;
    assert.equal(p.videos[0].seconds, v.seconds, 'the measured length is kept, not the one sent');
    const part = await fetch(BASE + v.url, { headers: { Range: 'bytes=0-99' } });
    assert.deepEqual([part.status, part.headers.get('content-type'), (await part.arrayBuffer()).byteLength], [206, 'video/mp4', 100]);
    const page = (await call('GET', `/p/${p.slug}`)).body;
    assert.ok(page.includes(v.url) && !page.includes('autoplay'));
    assert.ok((await call('GET', '/api/catalogue/full')).body.products.find((x) => x.id === p.id).videos.length);
    const none = (await call('PATCH', `${W}/products/${p.id}`, { videos: [] }, owner)).body;
    assert.deepEqual(none.videos, []);
  });
});
