// Web Worker de procesamiento de imágenes (module worker).
import { processFile } from './image-proc.js';

self.onmessage = async ({ data }) => {
  const { id, file, wm, logo, optimize, scan, seed, protect, side, deliver } = data;
  try {
    const r = await processFile(file, wm, logo || null, { deliver: deliver || null, optimize, scan, seed, protect: protect || null, ...(side ? { side } : {}) });
    self.postMessage({ id, ok: true, ...r });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e?.message || e), ...(e?.fallback ? { fallback: true } : {}) });
  }
};
