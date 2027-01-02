import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { PDFParse } from 'pdf-parse';
import Tesseract from 'tesseract.js';

const execFileAsync = promisify(execFile);
// fileURLToPath, not .pathname: a space in a folder name must stay a space, not "%20".
const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXTRACT_SCRIPT = path.join(HERE, '..', 'services', 'catalogue_extract.py');
const CATALOGUE_IMG_DIR = path.join(HERE, '..', 'uploads', 'catalogue');

// Reads any catalogue PDF or photo with services/catalogue_extract.py: text pages directly,
// scanned pages with OCR, and cuts each product's photo out of the page (also splitting one
// photo that shows several numbered products). Returns null when Python/PyMuPDF is missing.
async function runPythonExtract(buffer, ext) {
  const tmp = path.join(os.tmpdir(), `kp-cat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext || '.pdf'}`);
  await fs.promises.writeFile(tmp, buffer);
  await fs.promises.mkdir(CATALOGUE_IMG_DIR, { recursive: true });
  try {
    const { stdout } = await execFileAsync(process.env.PYTHON_BIN || 'python3', ['-I', EXTRACT_SCRIPT, tmp, CATALOGUE_IMG_DIR, String(Number(process.env.CATALOGUE_MAX_PAGES) || 400)], {
      timeout: 600e3,
      maxBuffer: 32 * 1024 * 1024,
    });
    const out = JSON.parse(stdout);
    if (out.error) return { error: out.error };
    return out;
  } catch (err) {
    // Said out loud: the simple reader used instead finds no photos and misses most layouts.
    const why = String(err?.stderr || err?.message || err).trim().split('\n').pop();
    console.error('[catalogue] full reader failed:', why);
    const missing = err?.code === 'ENOENT' || /ModuleNotFoundError|No module named/.test(String(err?.stderr || ''));
    return {
      failed: missing
        ? 'The full catalogue reader is not installed on the server (pip install -r services/requirements.txt).'
        : err?.killed
          ? 'This file took too long to read. Try splitting it into smaller parts.'
          : 'The full catalogue reader could not read this file.',
    };
  } finally {
    fs.promises.unlink(tmp).catch(() => {});
  }
}

/** One page of a kept PDF as a picture, or a marked part of it as a product photo (for what could not be read). */
export async function cataloguePage(file, page) {
  const out = path.join(os.tmpdir(), `kp-page-${path.basename(file).replace(/[^\w.-]/g, '')}-${page}.jpg`);
  if (fs.existsSync(out)) return out;
  const { stdout } = await execFileAsync(process.env.PYTHON_BIN || 'python3', ['-I', EXTRACT_SCRIPT, '--page', file, out, String(page)], { timeout: 40e3 });
  return JSON.parse(stdout).error ? '' : out;
}
export async function catalogueCrop(file, page, box) {
  const { stdout } = await execFileAsync(process.env.PYTHON_BIN || 'python3', ['-I', EXTRACT_SCRIPT, '--crop', file, CATALOGUE_IMG_DIR, String(page), ...box.map(String)], { timeout: 40e3 });
  const r = JSON.parse(stdout);
  return r.error ? r : { image: `/uploads/catalogue/${path.basename(r.image)}` };
}

const CATALOGUE_WORDS = /\b(?:catalogue|catalog|collection|product|products|price\s*list|with\s*prices?|\d{4})\b/gi;
export function categoryFromTitle(title = '', filename = '') {
  const base = String(title || '').trim() || path.basename(String(filename || ''), path.extname(String(filename || ''))).replace(/[_-]+/g, ' ');
  const clean = base.replace(CATALOGUE_WORDS, ' ').replace(/[^a-zA-Z&\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.split(' ').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ').slice(0, 60);
}

const TESSERACT_CANDIDATES = [
  process.env.TESSERACT_BIN,
  'tesseract',
  '/opt/homebrew/bin/tesseract',
  '/usr/local/bin/tesseract',
  '/usr/bin/tesseract',
].filter(Boolean);

async function runNativeTesseract(buffer, ext = '.png') {
  const safeExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.png';
  const tmpFile = path.join(os.tmpdir(), `kp-ocr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${safeExt}`);
  await fs.promises.writeFile(tmpFile, buffer);
  try {
    for (const bin of TESSERACT_CANDIDATES) {
      if (bin.includes('/') && !fs.existsSync(bin)) continue;
      try {
        const { stdout } = await execFileAsync(bin, [tmpFile, 'stdout', '-l', 'eng', '--psm', '6'], {
          timeout: 25000,
          maxBuffer: 4 * 1024 * 1024,
        });
        if (stdout && stdout.trim()) return stdout;
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
      }
    }
    return null;
  } finally {
    await fs.promises.unlink(tmpFile).catch(() => {});
  }
}

export async function ocrImageBuffer(buffer, ext = '.png') {
  const nativeText = await runNativeTesseract(buffer, ext);
  if (nativeText != null) {
    return { text: nativeText, engine: 'tesseract-cli' };
  }
  const res = await Tesseract.recognize(buffer, 'eng');
  return { text: res?.data?.text || '', engine: 'tesseract.js' };
}

function guessCategoryId(name, categories = [], fallbackCategoryId = '') {
  const active = categories.filter((c) => c.active !== false);
  if (!active.length) return fallbackCategoryId || '';
  const lower = String(name || '').toLowerCase();
  for (const cat of active) {
    const words = `${cat.name || ''} ${cat.slug || ''}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3);
    if (words.some((w) => lower.includes(w))) return cat.id;
  }
  const keywordMap = [
    ['mug', ['mug', 'cup', 'drink', 'ceramic']],
    ['bottle', ['bottle', 'flask', 'sipper', 'tumbler', 'drink']],
    ['diary', ['diary', 'notebook', 'journal', 'stationery', 'paper']],
    ['pen', ['pen', 'metal pen', 'stylus', 'stationery']],
    ['tee', ['tee', 't-shirt', 'shirt', 'polo', 'hoodie', 'cap', 'apparel']],
    ['bag', ['bag', 'tote', 'backpack', 'laptop']],
    ['card', ['card', 'visiting', 'flyer', 'brochure', 'print']],
    ['hamper', ['hamper', 'box', 'kit', 'gift']],
  ];
  for (const [key, terms] of keywordMap) {
    if (!terms.some((t) => lower.includes(t))) continue;
    const match = active.find((c) => `${c.name} ${c.slug}`.toLowerCase().includes(key));
    if (match) return match.id;
  }
  return active.find((c) => c.id === fallbackCategoryId)?.id || active[0].id;
}

// "SHREE TRADERS PRICE LIST 2026" is a heading: the year is not a price.
const HEADING_RE = /\b(?:price\s*list|rate\s*list|catalogue|catalog|collection)\b.*\b20\d\d\b/i;
const SKIP_LINE_RE = /^(sr\.?\s*no|s\.?\s*no|page\s+\d+|catalogue|price\s*list|gst\b|terms|conditions|www\.|http|email|phone|mobile|tel\b|note\b|minimum order|description\b|item\s+name\b)/i;

/**
 * Extracts structured product candidates from PDF or OCR plain text without paid APIs.
 */
export function extractCatalogItems(rawText, categories = [], fallbackCategoryId = '') {
  const lines = String(rawText || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    // Columns stay apart: a tab or a wide gap becomes a bar.
    .map((l) => l.trim().replace(/\t+| {3,}/g, ' | ').replace(/\s+/g, ' ').trim())
    .filter((l) => l.length >= 4 && l.length <= 220);

  const items = [];
  const seenNames = new Set();

  for (const rawLine of lines) {
    if (SKIP_LINE_RE.test(rawLine) || HEADING_RE.test(rawLine)) continue;
    // Split on pipes or tabs first if tabular; otherwise inspect line tokens.
    let line = rawLine.replace(/^\d{1,3}[.)]\s+/, '').trim();
    if (!line || line.length < 3) continue;

    // Detect SKU prefix like KP-101, SKU: AB-12, #MUG01
    let sku = '';
    const skuMatch = line.match(/^(?:SKU[:\s-]*)?([A-Z]{2,5}[-_/]?\d{2,6})\b[\s|:-]*/);
    if (skuMatch) {
      sku = skuMatch[1].toUpperCase();
      line = line.slice(skuMatch[0].length).trim();
    }

    // Detect MOQ / minimum quantity e.g. "MOQ 50", "Min 100 pcs", "Qty: 25"
    let minQty = 1;
    let qtyMatched = false;
    const moqMatch = line.match(/\b(?:moq|min\.?\s*qty|min\.?|qty\.?)\s*[:=-]?\s*(\d{1,5})\s*(?:pcs|pieces|units|nos)?\b/i);
    if (moqMatch) {
      minQty = Math.max(1, Math.min(100000, parseInt(moqMatch[1], 10)));
      qtyMatched = true;
      line = line.replace(moqMatch[0], ' ').trim();
    } else {
      const pcsMatch = line.match(/\(\s*(\d{1,5})\s*(?:pcs|pieces|units|nos)\s*\)/i);
      if (pcsMatch) {
        minQty = Math.max(1, Math.min(100000, parseInt(pcsMatch[1], 10)));
        qtyMatched = true;
        line = line.replace(pcsMatch[0], ' ').trim();
      }
    }

    // Detect unit price: ₹345, Rs. 345.50, INR 120, or trailing number at end of line.
    let unitPrice = null;
    const currencyMatch = line.match(/(?:₹|rs\.?|inr)\s*([0-9]+(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?)\s*(?:\/?\s*(?:pc|pcs|unit|each))?/i);
    if (currencyMatch) {
      unitPrice = Number(currencyMatch[1].replace(/,/g, ''));
      line = line.replace(currencyMatch[0], ' ').trim();
    } else {
      // Pipe / column trailing number fallback: e.g. "Cotton Tote Bag | 100 | 89" or "Ceramic Mug   145"
      const cols = line.split(/\s*\|\s*|\t+/).map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 2) {
        const tailNum = cols[cols.length - 1].replace(/[,/a-zA-Z\s]+$/, '').trim();
        if (/^\d+(?:\.\d{1,2})?$/.test(tailNum)) {
          unitPrice = Number(tailNum);
          if (!qtyMatched && cols.length >= 3 && /^\d{1,5}$/.test(cols[cols.length - 2])) {
            minQty = Math.max(1, parseInt(cols[cols.length - 2], 10));
            qtyMatched = true;
            line = cols.slice(0, -2).join(' ').trim();
          } else {
            line = cols.slice(0, -1).join(' ').trim();
          }
        }
      } else {
        const trailingMatch = line.match(/\s+([0-9]{2,6}(?:\.[0-9]{1,2})?)$/);
        if (trailingMatch) {
          const parsed = Number(trailingMatch[1]);
          if (Number.isFinite(parsed) && parsed > 0 && parsed <= 500000) {
            unitPrice = parsed;
            line = line.slice(0, line.length - trailingMatch[0].length).trim();
          }
        }
      }
    }

    // Clean punctuation leftover around name
    const cleanName = line
      .replace(/[|•·–—-]+$/g, '')
      .replace(/^[|•·–—-]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

    if (cleanName.length < 3) continue;
    // Skip pure numeric lines or headers with no price if not looking like a product
    if (unitPrice == null && !sku) continue;
    if (/^\d[\d\s.,/-]*$/.test(cleanName)) continue;

    const dedupeKey = cleanName.toLowerCase();
    if (seenNames.has(dedupeKey)) continue;
    seenNames.add(dedupeKey);

    items.push({
      name: cleanName,
      sku,
      categoryId: guessCategoryId(cleanName, categories, fallbackCategoryId),
      unitPrice: unitPrice != null && Number.isFinite(unitPrice) && unitPrice >= 0 ? Math.round(unitPrice * 100) / 100 : 0,
      minQty,
      unitLabel: 'pcs',
      short: '',
      confidence: unitPrice != null && unitPrice > 0 ? 'high' : 'medium',
    });

    if (items.length >= 200) break;
  }

  return items;
}

/**
 * Parses an uploaded PDF or image buffer into candidate product rows using free local tools.
 */
export async function parseCatalogueUpload({ buffer, filename = '', categories = [], fallbackCategoryId = '' }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    return { error: 'Uploaded file is empty.' };
  }
  const ext = path.extname(String(filename || '')).toLowerCase();
  let rawText = '';
  let method = '';
  let pageCount = 0;
  let warning = '';

  const isPdf = ext === '.pdf' || buffer.subarray(0, 5).toString('ascii').startsWith('%PDF-');
  if (isPdf || ['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    const py = await runPythonExtract(buffer, isPdf ? '.pdf' : ext);
    if (py && py.error) return { error: py.error };
    if (py?.failed) warning = py.failed;
    if (py?.pages) pageCount = py.pages;
    if (py && Array.isArray(py.items) && py.items.length) {
      const suggested = categoryFromTitle(py.title, filename);
      const active = categories.filter((c) => c.active !== false);
      const titleCat = suggested ? active.find((c) => {
        const a = c.name.toLowerCase().replace(/s$/, ''); const b = suggested.toLowerCase().replace(/s$/, '');
        return a === b || a.includes(b) || b.includes(a) || b.split(' ').some((w) => w.length >= 3 && a.split(' ').includes(w.replace(/s$/, '')));
      }) : null;
      const items = py.items.map((it) => {
        const name = String(it.name || '').trim();
        // The page heading and section the product was found under, when the catalogue has them.
        const own = [it.category, it.section].filter(Boolean).join(' ');
        const ownCat = own ? guessCategoryId(own, categories, '') : '';
        const hl = Array.isArray(it.highlights) ? it.highlights.map((h) => String(h).slice(0, 120)).slice(0, 10) : [];
        return {
          name: name.slice(0, 120),
          sku: String(it.sku || '').slice(0, 40),
          categoryId: ownCat || titleCat?.id || guessCategoryId(`${name} ${suggested}`, categories, fallbackCategoryId),
          group: String(it.section || it.category || '').slice(0, 60),
          unitPrice: Number(it.price) > 0 ? Math.round(Number(it.price) * 100) / 100 : 0,
          minQty: Number(it.minQty) || 1,
          unitLabel: 'pcs',
          short: hl.join(' · ').slice(0, 240),
          highlights: hl,
          images: (it.images || []).map((f) => `/uploads/catalogue/${path.basename(String(f))}`),
          page: it.page,
          fromGroupPhoto: !!it.fromGroupPhoto,
          otherPrices: it.otherPrices || [],
          // What a person still has to fill in before this can be sold.
          needs: [name ? '' : 'name', Number(it.price) > 0 ? '' : 'price', it.images?.length ? '' : 'photo'].filter(Boolean),
          confidence: name && Number(it.price) > 0 ? 'high' : 'medium',
        };
      });
      return {
        method: py.method,
        pages: py.pages,
        title: py.title || '',
        // Offered only from the catalogue's own heading. A file name ("WhatsApp doc 12") is not a category.
        suggestedCategory: titleCat || !py.title ? '' : suggested,
        suggestedCategoryId: titleCat?.id || '',
        rawText: String(py.text || '').slice(0, 12000),
        emptyPages: py.emptyPages || [],
        warning: py.truncated ? 'This file is very large, so only the first part was read. Split it and add the rest.' : '',
        items,
      };
    }
  }

  if (ext === '.pdf' || buffer.subarray(0, 5).toString('ascii').startsWith('%PDF-')) {
    const parser = new PDFParse({ data: new Uint8Array(buffer) });
    try {
      const textRes = await parser.getText();
      rawText = String(textRes?.text || '').trim();
      method = 'pdf-text';
      if (rawText.length < 25) {
        // Scanned PDF: attempt extracting embedded images or rendered page screenshots via pdf-parse v2.
        const pageTexts = [];
        try {
          const shots = await parser.getScreenshot({ first: 3, scale: 2 });
          for (const page of shots?.pages || []) {
            if (page?.data?.length) {
              const ocr = await ocrImageBuffer(Buffer.from(page.data), '.png');
              if (ocr.text.trim()) pageTexts.push(ocr.text.trim());
            }
          }
        } catch {
          // Screenshot rendering unavailable without canvas bindings; fall back to embedded images.
        }
        if (!pageTexts.length) {
          try {
            const imgs = await parser.getImage({ first: 3, imageThreshold: 80 });
            for (const page of imgs?.pages || []) {
              for (const img of page?.images || []) {
                if (img?.data?.length) {
                  const ocr = await ocrImageBuffer(Buffer.from(img.data), '.png');
                  if (ocr.text.trim()) pageTexts.push(ocr.text.trim());
                }
              }
            }
          } catch {
            // No extractable raster images found.
          }
        }
        if (pageTexts.length) {
          rawText = pageTexts.join('\n');
          method = 'pdf-ocr';
        }
      }
    } finally {
      await parser.destroy().catch(() => {});
    }
    if (!rawText || rawText.length < 10) {
      // Nothing readable is not the end: the app shows the pages so products can be marked by hand.
      return { method: 'none', pages: pageCount, warning, rawText: '', items: [], emptyPages: Array.from({ length: pageCount }, (_, i) => i + 1) };
    }
  } else if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    const ocr = await ocrImageBuffer(buffer, ext);
    rawText = String(ocr.text || '').trim();
    method = ocr.engine;
  } else {
    return { error: 'Unsupported file type. Upload a PDF, PNG, JPG, or WEBP catalogue.' };
  }

  const items = extractCatalogItems(rawText, categories, fallbackCategoryId);
  return {
    method,
    pages: pageCount,
    warning,
    rawText: rawText.slice(0, 12000),
    emptyPages: items.length ? [] : Array.from({ length: pageCount }, (_, i) => i + 1),
    items: items.map((it) => ({ ...it, needs: [it.unitPrice > 0 ? '' : 'price', 'photo'].filter(Boolean) })),
  };
}
