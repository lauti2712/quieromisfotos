// Cola de subida masiva: procesa (Web Worker) y sube muestra, miniatura y original; crea el doc en `photos`.
import { db, doc, collection, Timestamp, getDoc } from './fb.js';
import { uploadSession, invalidateSession, putBlob, postWithToken } from './api.js';
import { processFile } from './image-proc.js';

const ACCEPT = /^image\/(jpeg|png|webp)$/;
const MAX_ATTEMPTS = 5;
export const fileKey = f => `${f.name}|${f.size}`;
const pendingKey = eventId => `qmf-up-${eventId}`;

// Subida que quedó cortada en este dispositivo (la pestaña se cerró con fotos pendientes): { left, total, at } o null.
export function interruptedUpload(eventId) {
  try {
    const v = JSON.parse(localStorage.getItem(pendingKey(eventId)) || 'null');
    if (v && Date.now() - v.at < 7 * 86400_000) return v;
    localStorage.removeItem(pendingKey(eventId));
  } catch { /* sin almacenamiento */ }
  return null;
}
export function clearInterrupted(eventId) { try { localStorage.removeItem(pendingKey(eventId)); } catch { /* nada */ } }

// bibs: además manda una copia sin marca para leer los dorsales (onBibs avisa lo que encontró).
// protect: configuración de las versiones protegidas (protectOf(settings)); sin ella se suben las muestras nítidas viejas.
// deliver: { logo, pos, size } graba el logo del fotógrafo en el original que descarga el comprador (deliver-logo.js).
// side: lado de la versión para ver (entregas privadas: 1600 px, sin marca ni desenfoque).
export function createUploader({ eventId, uid, team = '', wm, logo = null, optimize = false, bibs = false, faces = false, protect = null, side = undefined, deliver = null, onChange, onPhoto, onBibs }) {
  // Se pueden reemplazar (setHandlers) si el fotógrafo sale y vuelve al evento mientras sube.
  const lowEnd = (navigator.deviceMemory && navigator.deviceMemory <= 4) || (navigator.hardwareConcurrency || 4) <= 4;
  const concurrency = lowEnd ? 2 : 3;
  const items = [];
  let running = 0;
  let workers = null;
  let seq = 0;
  const waiting = new Map();

  // ---- pool de Web Workers (si el navegador no soporta module workers, se procesa en el hilo principal)
  function pool() {
    if (workers !== null) return workers;
    try {
      workers = Array.from({ length: concurrency }, () => {
        const w = new Worker(new URL('./image-worker.js', import.meta.url), { type: 'module' });
        w.busy = false;
        w.onmessage = ({ data }) => { const cb = waiting.get(data.id); waiting.delete(data.id); w.busy = false; cb?.(data); };
        // Si el worker no carga (navegador viejo), se descarta el pool y la foto se procesa en el hilo principal.
        w.onerror = (e) => {
          e.preventDefault?.();
          const cb = waiting.get(w.current); waiting.delete(w.current);
          workers = [];
          cb?.({ ok: false, fallback: true });
        };
        return w;
      });
    } catch {
      workers = [];
    }
    return workers;
  }

  function process(file, seed) {
    const w = pool().find(x => !x.busy);
    // La copia sin marca (1280 px) sirve para leer dorsales y para las caras de la búsqueda por selfie.
    const scan = bibs || faces;
    if (!w) return processFile(file, wm, logo, { optimize, scan, seed, protect, side, deliver });
    w.busy = true;
    const id = ++seq;
    w.current = id;
    return new Promise((resolve, reject) => {
      waiting.set(id, data => {
        if (data.ok) resolve(data);
        else if (data.fallback) processFile(file, wm, logo, { optimize, scan, seed, protect, side, deliver }).then(resolve, reject);
        else reject(new Error(data.error));
      });
      w.postMessage({ id, file, wm, logo, optimize, scan, seed, protect, side, deliver });
    });
  }

  const emit = () => { const sum = summary(); onChange?.(sum); keepAwake(); persist(sum); };

  // Si el celular cierra la pestaña a mitad de la subida, al volver al álbum se avisa cuántas faltaban.
  let persistT = 0;
  function persist(sum) {
    const now = Date.now();
    if (sum.active && now - persistT < 2000) return;
    persistT = now;
    try {
      if (sum.active) localStorage.setItem(pendingKey(eventId), JSON.stringify({ left: sum.active, total: sum.total, at: now }));
      else localStorage.removeItem(pendingKey(eventId));
    } catch { /* sin almacenamiento */ }
  }

  // Celular: mientras sube, la pantalla no se apaga (si se apaga, el navegador frena la subida).
  let wakeLock = null;
  async function keepAwake() {
    const busy = items.some(i => ['queued', 'processing', 'uploading', 'retrying'].includes(i.status));
    if (busy && !wakeLock && document.visibilityState === 'visible' && navigator.wakeLock) {
      wakeLock = 'pending';
      try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
      catch { wakeLock = null; }
    } else if (!busy && wakeLock && wakeLock !== 'pending') {
      wakeLock.release().catch(() => {}); wakeLock = null;
    }
  }
  // Al volver a la pestaña o recuperar la conexión, retoma lo pendiente.
  const resume = () => {
    if (document.visibilityState !== 'visible') return;
    items.filter(i => i.status === 'retrying' && i.waitingNet).forEach(i => { i.status = 'queued'; i.waitingNet = false; });
    pump();
  };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);

  function summary() {
    const total = items.length;
    const done = items.filter(i => i.status === 'done').length;
    const failed = items.filter(i => i.status === 'error').length;
    const bytes = items.reduce((a, i) => a + i.file.size, 0);
    const sent = items.reduce((a, i) => a + (i.status === 'done' ? i.file.size : i.loaded || 0), 0);
    const noTime = items.filter(i => i.status === 'done' && i.noTime).length; // subidas sin la hora de la cámara
    return { items, total, done, failed, noTime, active: total - done - failed, pct: bytes ? Math.round((sent / bytes) * 100) : 0 };
  }

  async function runItem(it) {
    it.status = 'processing'; it.error = ''; it.loaded = 0; emit();
    // Reintento: si el intento anterior llegó a guardar la foto (se cortó la conexión justo después), ya está.
    if (it.pid && (await getDoc(doc(db, 'photos', it.pid)).catch(() => null))?.exists()) {
      it.status = 'done'; it.loaded = it.file.size; emit();
      return;
    }
    // El id de la foto sale antes de procesarla: es la semilla de la marca de agua y su código corto.
    const pid = it.pid || (it.pid = doc(collection(db, 'photos')).id);
    const r = await process(it.file, pid);
    // Versión vieja del procesador en la caché: nunca se sube sin el logo una foto que lo tiene que llevar.
    if (deliver && !(r.delivered === deliver.size && r.original)) throw new Error('No se pudo poner el logo. Recargá la página y volvé a subirla.');
    const s = await uploadSession(eventId, team);
    it.status = 'uploading'; emit();

    const extra = r.preview.size + r.thumb.size;
    const orig = r.original || it.file; // optimizado si achicó; si no, el archivo tal cual
    const progress = (base) => (l) => { it.loaded = Math.min(it.file.size, ((base + l) / (extra + orig.size)) * it.file.size); emit(); };
    // Versión protegida (pv 2): el Worker las guarda con otro nombre (_p2/_t2) para no pisar caché de las viejas.
    const vq = r.pv ? `?v=${r.pv}` : '';
    await putBlob(`/upload/preview/${eventId}/${pid}${vq}`, r.preview, s.token, progress(0));
    await putBlob(`/upload/thumb/${eventId}/${pid}${vq}`, r.thumb, s.token, progress(r.preview.size));
    await putBlob(`/upload/original/${eventId}/${pid}`, orig, s.token, progress(extra));

    // El Worker registra la foto: suma al álbum, fija el vencimiento con la primera y controla el tope del plan.
    const c = await postWithToken(`/photos/${eventId}/${pid}`, {
      subalbumId: it.subalbumId || '', width: r.width, height: r.height, takenAt: r.takenAt, takenAtExact: r.takenAtExact,
      fileName: it.file.name.slice(0, 120), fileBytes: it.file.size, ...(r.pv ? { pv: r.pv } : {}),
    }, s.token);
    const photo = c.photo ? { ...c.photo, takenAt: Timestamp.fromMillis(c.photo.takenAt) } : null;
    it.status = 'done'; it.loaded = it.file.size; it.noTime = !r.takenAtExact;
    if (photo) onPhoto?.({ id: pid, ...photo }, c.expiresAt);
    // Dorsales: en segundo plano; si falla, la foto queda igual (se pueden cargar a mano).
    if (bibs && r.scan) putBlob(`/bibs/${eventId}/${pid}`, r.scan, s.token).then(res => onBibs?.(pid, res.bibs || [])).catch(e => console.warn('dorsales', e));
    // Caras para la búsqueda por selfie: de a una en este hilo, sin frenar la subida (se mandan de a tandas).
    if (faces && r.scan) { faceJobs.push({ pid, blob: r.scan }); runFaces(); }
  }

  // ---- búsqueda por selfie: solo se mandan las huellas (números), nunca imágenes de caras
  const faceJobs = [], faceBatch = [];
  let facesBusy = false;
  async function runFaces() {
    if (facesBusy) return;
    facesBusy = true;
    try {
      const { photoFaces } = await import('./faces.js');
      while (faceJobs.length) {
        const job = faceJobs.shift();
        try {
          const bmp = await createImageBitmap(job.blob);
          faceBatch.push({ p: job.pid, ...(await photoFaces(bmp)) });
          bmp.close?.();
        } catch (e) { console.warn('caras', e); }
        if (faceBatch.length >= 20 || !faceJobs.length) await flushFaces();
      }
    } catch (e) { console.warn('caras', e); }
    facesBusy = false;
  }
  async function flushFaces() {
    if (!faceBatch.length) return;
    const items = faceBatch.splice(0);
    try { const s = await uploadSession(eventId, team); await postWithToken(`/faces/${eventId}`, { items }, s.token); }
    catch (e) { console.warn('caras', e); }
  }

  function pump() {
    while (running < concurrency) {
      const it = items.find(i => i.status === 'queued');
      if (!it) break;
      running++;
      runItem(it)
        .catch(e => {
          // Sin conexión: espera a que vuelva sin gastar intentos.
          if (!navigator.onLine) { it.status = 'retrying'; it.waitingNet = true; it.error = 'Sin conexión: se retoma sola'; return; }
          it.attempts = (it.attempts || 0) + 1;
          if (e.status === 401) invalidateSession(eventId, team);
          // Álbum lleno: se frena toda la cola (se reintenta después de comprar espacio).
          if (e.status === 402) {
            items.filter(i => i.status === 'queued' || i === it).forEach(i => { i.status = 'error'; i.error = e.message; i.full = true; });
            return;
          }
          const retriable = !e.status || e.status >= 500 || e.status === 401 || e.status === 429;
          if (retriable && it.attempts < MAX_ATTEMPTS) {
            it.status = 'retrying'; it.error = e.message;
            setTimeout(() => { it.status = 'queued'; pump(); }, 1500 * 2 ** it.attempts);
          } else {
            it.status = 'error'; it.error = e.message || String(e);
          }
        })
        .finally(() => { running--; emit(); pump(); });
    }
    emit();
  }

  return {
    eventId,
    team,
    setHandlers(h) { ({ onChange, onPhoto, onBibs } = { onChange, onPhoto, onBibs, ...h }); emit(); },
    // Devuelve cuántos archivos se saltearon por estar ya en la cola.
    add(files, subalbumId = '') {
      const inQueue = new Set(items.filter(i => i.status !== 'error').map(i => fileKey(i.file)));
      let skipped = 0;
      for (const file of files) {
        if (inQueue.has(fileKey(file))) { skipped++; continue; }
        inQueue.add(fileKey(file));
        const ok = ACCEPT.test(file.type);
        items.push({ file, subalbumId, status: ok ? 'queued' : 'error', error: ok ? '' : 'Formato no soportado (usá JPG, PNG o WEBP)', loaded: 0 });
      }
      pump();
      return skipped;
    },
    retryFailed() {
      items.filter(i => i.status === 'error' && ACCEPT.test(i.file.type)).forEach(i => { i.status = 'queued'; i.attempts = 0; });
      pump();
    },
    clearDone() {
      for (let i = items.length - 1; i >= 0; i--) if (items[i].status === 'done') items.splice(i, 1);
      emit();
    },
    busy: () => items.some(i => ['queued', 'processing', 'uploading', 'retrying'].includes(i.status)),
    summary,
    destroy() {
      (workers || []).forEach(w => w.terminate()); workers = null;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      if (wakeLock && wakeLock !== 'pending') wakeLock.release().catch(() => {});
    },
  };
}
