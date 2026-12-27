// Procesamiento de imágenes en el navegador: muestra (800px; el portfolio, 1600) y miniatura (400px) con marca de agua (wm = null: sin marca).
// La muestra es chica a propósito: alcanza para elegir en el celular, pero sin marca no sirve para imprimir ni recortar.
// Funciona en un Web Worker (OffscreenCanvas) o en el hilo principal.
import { drawWatermark } from './watermark.js';
import { makeProtected, PROTECT_VERSION } from './protect.js';
import { drawDeliverLogo } from './deliver-logo.js';

export const PREVIEW_SIDE = 800;
const WORK_SIDE = 1600; // copia de trabajo sin marca (de acá salen la muestra, la miniatura y la lectura de dorsales/caras)
export const THUMB_SIDE = 400;
export const SCAN_SIDE = 1280; // copia sin marca para leer dorsales (no se guarda)

function canvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function toBlob(c, quality, type = 'image/jpeg') {
  if (c.convertToBlob) return c.convertToBlob({ type, quality });
  return new Promise(res => c.toBlob(res, type, quality));
}

function scaled(src, sw, sh, maxSide) {
  const k = Math.min(1, maxSide / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
  const c = canvas(w, h);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, w, h);
  return c;
}

// Originales optimizados: se recomprimen a máxima resolución con calidad alta (no se nota a simple vista,
// ocupan ~40-50%). Solo JPEG grandes y solo si realmente achica.
export const OPTIMIZE_QUALITY = 0.92;
const OPTIMIZE_MIN_BYTES = 3e6;

// seed: id de la foto (la marca sale distinta en cada foto y lleva su código corto).
// protect: configuración de las versiones protegidas (fotos de álbumes: desenfoque real + compresión, ver protect.js).
//   Sin protect (portfolio, web del fotógrafo) sale la muestra nítida de siempre.
// Tamaño real de un JPEG (marcador SOF), sin decodificarlo. null si no es JPEG o no se encuentra.
export async function jpegDims(file) {
  const buf = new Uint8Array(await file.slice(0, 4 * 1024 * 1024).arrayBuffer());
  if (buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xFF) { i++; continue; }
    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    const len = (buf[i + 2] << 8) | buf[i + 3];
    if ((m >= 0xC0 && m <= 0xC3) || (m >= 0xC5 && m <= 0xC7) || (m >= 0xC9 && m <= 0xCB) || (m >= 0xCD && m <= 0xCF)) {
      return { height: (buf[i + 5] << 8) | buf[i + 6], width: (buf[i + 7] << 8) | buf[i + 8] };
    }
    if (m === 0xDA) return null; // empezó la imagen sin SOF a la vista
    i += 2 + len;
  }
  return null;
}

// Algunos navegadores (con poca memoria o archivos muy pesados) devuelven la MINIATURA que la cámara guarda dentro del
// JPEG (160x120) en vez de la foto. Se compara con el tamaño real y se prueba otra forma de leerla; si no se puede, error
// (nunca se guarda la miniatura como original).
const tooSmall = (bmp, real) => real && Math.max(bmp.width, bmp.height) < Math.max(real.width, real.height) * 0.5;
async function decodeFull(file) {
  const real = /jpe?g/i.test(file.type) || /\.jpe?g$/i.test(file.name || '') ? await jpegDims(file).catch(() => null) : null;
  let bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  if (!tooSmall(bmp, real)) return bmp;
  bmp.close?.();
  bmp = await createImageBitmap(file).catch(() => null);
  if (bmp && !tooSmall(bmp, real)) return bmp;
  bmp?.close?.();
  if (typeof document !== 'undefined') {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (!tooSmall({ width: img.naturalWidth, height: img.naturalHeight }, real)) return await createImageBitmap(img);
    } catch { /* sigue abajo */ } finally { URL.revokeObjectURL(url); }
    throw new Error(`No se pudo leer la foto completa (el navegador solo leyó la miniatura). Probá subirla desde la compu o desde otro navegador.`);
  }
  throw Object.assign(new Error('miniatura'), { fallback: true }); // en el Worker: se reintenta en la página
}

// Foto a tamaño completo en un canvas. Algunos celulares no pueden con fotos muy grandes y dejan el canvas en blanco SIN
// avisar: se compara una versión de 16x16 con la foto y, si no coincide, devuelve null (nunca se guarda una foto en blanco).
function fullCanvas(bmp) {
  const tiny = src => {
    const c = canvas(16, 16), x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff'; x.fillRect(0, 0, 16, 16);
    x.drawImage(src, 0, 0, 16, 16);
    return x.getImageData(0, 0, 16, 16).data;
  };
  try {
    const full = canvas(bmp.width, bmp.height);
    const ctx = full.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0);
    const a = tiny(bmp), b = tiny(full);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
    return diff / a.length < 12 ? full : null;
  } catch { return null; }
}
const freeCanvas = c => { if (c.width) { c.width = 1; c.height = 1; } };

// deliver: { logo, pos, size } graba el logo del fotógrafo en la foto que descarga el comprador (deliver-logo.js).
//   Las muestras, los dorsales y las caras salen siempre de la foto sin ese logo.
export const DELIVER_QUALITY = 0.94;
export async function processFile(file, wm, logo = null, { deliver = null, optimize = false, scan = false, seed = null, side = PREVIEW_SIDE, protect = null } = {}) {
  const bmp = await decodeFull(file);
  const width = bmp.width, height = bmp.height;
  try {
    let original = null, delivered = null;
    if (deliver) {
      const full = fullCanvas(bmp);
      if (!full) throw new Error('Este dispositivo no puede ponerle el logo a una foto tan grande. Subila desde la compu.');
      delivered = drawDeliverLogo(full.getContext('2d'), width, height, deliver.logo, deliver);
      original = await toBlob(full, DELIVER_QUALITY, file.type === 'image/png' ? 'image/png' : 'image/jpeg');
      freeCanvas(full);
      if (!original) throw new Error('No se pudo ponerle el logo a la foto. Probá de nuevo o subila desde la compu.');
    } else if (optimize && file.size > OPTIMIZE_MIN_BYTES && /jpe?g/i.test(file.type)) {
      const full = fullCanvas(bmp);
      const b = full && await toBlob(full, OPTIMIZE_QUALITY);
      if (full) freeCanvas(full); // liberar memoria
      if (b && b.size < file.size * 0.85) original = b;
    }
    // Copia de trabajo sin marca a 1600px: de ahí salen la muestra, la miniatura y la lectura (mejor que escalar desde el original).
    const work = scaled(bmp, width, height, WORK_SIDE);
    const scanBlob = scan ? await toBlob(scaled(work, work.width, work.height, SCAN_SIDE), 0.82) : null;
    const takenAt0 = await exifDate(file).catch(() => null);
    if (protect) {
      const { preview, thumb } = await makeProtected(work, work.width, work.height, wm, logo, seed, protect);
      return { preview, thumb, original, delivered, scan: scanBlob, width, height, pv: PROTECT_VERSION, takenAt: takenAt0 || file.lastModified || Date.now(), takenAtExact: !!takenAt0 };
    }
    const base = scaled(work, work.width, work.height, side);
    const thumbC = scaled(work, work.width, work.height, THUMB_SIDE);
    if (wm) {
      drawWatermark(base.getContext('2d'), base.width, base.height, wm, logo, seed);
      drawWatermark(thumbC.getContext('2d'), thumbC.width, thumbC.height, wm, logo, seed);
    }
    const [preview, thumb] = await Promise.all([toBlob(base, side <= 800 ? 0.74 : 0.86), toBlob(thumbC, side <= 800 ? 0.7 : 0.78)]);
    const takenAt = takenAt0;
    // takenAtExact: la hora sale de la cámara (EXIF); si no, es la del archivo (en el celular, suele ser cuando se eligió).
    return { preview, thumb, original, delivered, scan: scanBlob, width, height, takenAt: takenAt || file.lastModified || Date.now(), takenAtExact: !!takenAt };
  } finally {
    bmp.close?.();
  }
}

// Lee DateTimeOriginal (0x9003) del EXIF de un JPEG. Devuelve epoch ms o null.
export async function exifDate(file) {
  if (!/jpe?g$/i.test(file.type) && !/\.jpe?g$/i.test(file.name || '')) return null;
  const buf = await file.slice(0, 256 * 1024).arrayBuffer();
  const v = new DataView(buf);
  if (v.getUint16(0) !== 0xFFD8) return null;
  let off = 2;
  while (off + 4 < v.byteLength) {
    const marker = v.getUint16(off);
    const len = v.getUint16(off + 2);
    if (marker === 0xFFE1 && v.getUint32(off + 4) === 0x45786966) return parseTiff(v, off + 10);
    if ((marker & 0xFF00) !== 0xFF00) return null;
    off += 2 + len;
  }
  return null;
}

function parseTiff(v, t) {
  const le = v.getUint16(t) === 0x4949;
  const u16 = o => v.getUint16(t + o, le);
  const u32 = o => v.getUint32(t + o, le);
  const readIfd = (ifdOff, want) => {
    const n = u16(ifdOff);
    for (let i = 0; i < n; i++) {
      const e = ifdOff + 2 + i * 12;
      if (u16(e) === want) return e;
    }
    return null;
  };
  const ifd0 = u32(4);
  const exifPtr = readIfd(ifd0, 0x8769);
  let entry = exifPtr != null ? readIfd(u32(exifPtr + 8), 0x9003) : null;
  if (entry == null) entry = readIfd(ifd0, 0x0132); // DateTime como alternativa
  if (entry == null) return null;
  const count = u32(entry + 4);
  const strOff = count > 4 ? u32(entry + 8) : entry + 8;
  let s = '';
  for (let i = 0; i < Math.min(count, 19); i++) s += String.fromCharCode(v.getUint8(t + strOff + i));
  const m = s.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return isNaN(d) ? null : d.getTime();
}

// Redimensiona una imagen suelta (avatar, portada) a JPEG.
export async function resizeToJpeg(file, maxSide, quality = 0.85) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    return await toBlob(scaled(bmp, bmp.width, bmp.height, maxSide), quality);
  } finally {
    bmp.close?.();
  }
}
