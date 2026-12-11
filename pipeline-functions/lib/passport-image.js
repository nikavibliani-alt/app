'use strict';
/**
 * Cleaning an upload and watermarking a view. The heavy libraries are loaded only when used, so the other functions
 * of this codebase do not pay for them.
 */
const path = require('path');

const JPEG_QUALITY = 90;
const MAX_PIXELS = 80e6;
const MAX_PDF_PAGES = 20;
const VIEW_EDGE = 2400;

let loaded = null;
function sharpLib() {
  if (!loaded) {
    loaded = require('sharp');
    loaded.cache(false);      // keeping past pictures in memory is what ran a long run out of it
    loaded.concurrency(1);
  }
  return loaded;
}

/**
 * A sharp image from the stored bytes. HEIC (iPhone) is decoded straight to pixels: going through a JPEG written in
 * JavaScript took several times the memory.
 */
async function picture(buf, type, failOn) {
  const sharp = sharpLib();
  if (type !== 'image/heic') return sharp(buf, { limitInputPixels: MAX_PIXELS, failOn });
  const decode = require('heic-decode');
  const { width, height, data } = await decode({ buffer: buf });
  if (width * height > MAX_PIXELS) throw new Error('Picture too large');
  return sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width, height, channels: 4 }, limitInputPixels: MAX_PIXELS });
}

/** A PDF rebuilt from its pages only: no document information, XMP data, attachments or scripts. */
async function cleanPdf(buf) {
  const { PDFDocument } = require('pdf-lib');
  const source = await PDFDocument.load(buf, { updateMetadata: false });   // throws for a password-protected file
  const count = source.getPageCount();
  if (!count || count > MAX_PDF_PAGES) throw new Error('PDF page count not accepted');
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
  return Buffer.from(await out.save());
}

/** What gets stored for an upload: a picture becomes an upright JPEG without any metadata; a PDF is rebuilt. */
async function cleanUpload(buf, type) {
  if (type === 'application/pdf') return { data: await cleanPdf(buf), type };
  const data = await (await picture(buf, type, 'error'))
    .rotate()                                  // turn it upright using the camera's note, before that note is dropped
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: JPEG_QUALITY })           // sharp writes no EXIF, GPS or other metadata unless asked to
    .toBuffer();
  return { data, type: 'image/jpeg' };
}

const escapeText = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function watermarkPicture(buf, type, label) {
  const sharp = sharpLib();
  const font = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf', 'DejaVuSans.ttf');
  const clear = { r: 0, g: 0, b: 0, alpha: 0 };
  // showing a stored photo must not fail over a camera's small file faults (uploads stay strict)
  const base = await (await picture(buf, type, 'none'))
    .rotate().flatten({ background: '#ffffff' })
    .resize({ width: VIEW_EDGE, height: VIEW_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 95 }).toBuffer({ resolveWithObject: true });
  const { width, height } = base.info;
  const size = Math.max(10, Math.round(Math.min(width, height) / 30));
  const words = await sharp({ text: { text: `<span foreground="#808080" alpha="50%">${escapeText(label)}</span>`, font: `DejaVu Sans ${size}`, fontfile: font, rgba: true, dpi: 72 } }).png().toBuffer();
  const turned = await sharp(words).rotate(-30, { background: clear }).png().toBuffer();
  let tile = await sharp(turned).extend({ top: size, bottom: size, left: size, right: size, background: clear }).png().toBuffer();
  const meta = await sharp(tile).metadata();
  if (meta.width > width || meta.height > height) tile = await sharp(tile).resize({ width, height, fit: 'inside' }).png().toBuffer();
  const data = await sharp(base.data).composite([{ input: tile, tile: true }]).jpeg({ quality: 88 }).toBuffer();
  return { data, type: 'image/jpeg' };
}

async function watermarkPdf(buf, label) {
  const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
  const doc = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    const size = Math.max(9, Math.min(width, height) / 32);
    const across = font.widthOfTextAtSize(label, size) * 1.3;
    for (let y = -size; y < height + size; y += size * 8) {
      for (let x = -across / 2; x < width; x += across) {
        page.drawText(label, { x, y, size, font, color: rgb(0.5, 0.5, 0.5), opacity: 0.35, rotate: degrees(30) });
      }
    }
  }
  return { data: Buffer.from(await doc.save()), type: 'application/pdf' };
}

const watermark = (buf, type, label) => (type === 'application/pdf' ? watermarkPdf(buf, label) : watermarkPicture(buf, type, label));

module.exports = { cleanUpload, watermark };
