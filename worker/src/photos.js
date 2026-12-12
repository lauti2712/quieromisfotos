// Registro y borrado de fotos de un álbum. Lo hace el Worker (no el navegador) para que el contador de fotos,
// los bytes, el vencimiento y el conteo por hora sean confiables (el tope del plan y la retención dependen de eso).
//   POST /photos/{eid}/{pid}       X-Upload-Token  {subalbumId, width, height, takenAt, fileName, fileBytes}
//        -> registra la foto ya subida (muestra, miniatura y original en R2) y suma al set.
//   POST /photos/{eid}/delete      X-Upload-Token  {ids: [...]} (hasta 100)
//        -> borra las fotos; las que tienen una venta con descarga vigente solo se ocultan.
import { adminGet, adminGetMany, adminQuery, adminCommit } from './admin.js';
import { rulesFor, isFree } from './plans.js';
import { deliveryDays } from '../../js/plans-core.js';
import { albumLimitFor, fullMsg, isFull } from './quota.js';
import { json, httpError } from './http.js';

const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const DAY = 86400_000;
const hourOf = ms => Math.floor(ms / 3600_000) * 3600_000;
// Archivos públicos de una foto: _p/_t (muestra y miniatura viejas, nítidas) y _p2/_t2… (protegidas: desenfoque real;
// el número sube cada vez que se regeneran con otros ajustes). Nombres distintos porque los públicos se sirven con
// caché "immutable": pisar el mismo nombre no alcanza.
export const MAX_PV = 9;
const PVS = Array.from({ length: MAX_PV }, (_, i) => i + 1);
export const suffixOf = (kind, pv) => `_${kind === 'preview' ? 'p' : 't'}${pv >= 2 ? Math.min(MAX_PV, Math.floor(pv)) : ''}.jpg`;
export const PREVIEW_SUFFIXES = PVS.map(v => suffixOf('preview', v));
export const THUMB_SUFFIXES = PVS.map(v => suffixOf('thumb', v));
export const pubKeysOf = base => [...PREVIEW_SUFFIXES, ...THUMB_SUFFIXES].map(x => base + x);

function member(s, eid) {
  if (s.eid !== eid || s.role !== 'member') throw httpError(403, 'Token no válido para este evento');
}

export async function commitPhoto(req, env, s, eid, pid, publicBase) {
  member(s, eid);
  const b = await req.json().catch(() => ({}));
  const base = `e/${eid}/${s.uid}/${pid}`;
  const pv = Number(b.pv) >= 2 ? 2 : 1;
  const pKey = base + suffixOf('preview', pv), tKey = base + suffixOf('thumb', pv);
  const [orig, prev, thumb] = await Promise.all([env.PRIVATE.head(base), env.PUBLIC.head(pKey), env.PUBLIC.head(tKey)]);
  if (!orig || !prev || !thumb) throw httpError(409, 'La foto no terminó de subir. Se reintenta sola.');

  const [set, st, user, existing, evDoc] = await adminGetMany(env, [`events/${eid}/sets/${s.uid}`, 'settings/platform', `users/${s.uid}`, `photos/${pid}`, `events/${eid}`]);
  if (existing) {
    if (existing.photographerUid !== s.uid) throw httpError(409, 'Id de foto en uso');
    return json({ ok: true, already: true, expiresAt: set?.expiresAt?.getTime?.() || null });
  }
  if (!set) throw httpError(409, 'Guardá primero los datos de tu álbum en este evento');
  const dlv = !!s.dlv; // entrega privada (lo marca la sesión de subida según el evento)
  const prv = !dlv && !!evDoc?.private; // álbum privado con venta: oculta para la base, la ven los que tienen la clave (privGrants)
  const max = dlv ? rulesFor(user, st || {}).deliveryPhotos : await albumLimitFor(env, s.uid, eid, set, st, user);
  if (dlv ? max > 0 && (set.photoCount || 0) >= max : isFull(set, max)) throw httpError(402, dlv ? `Llegaste al tope de ${max.toLocaleString('es-AR')} fotos por entrega de tu plan.` : fullMsg(max, isFree(user)));

  const subs = (set.subalbums || []).map(x => x.id);
  const subalbumId = subs.includes(b.subalbumId) ? b.subalbumId : '';
  const now = Date.now();
  const t = Number(b.takenAt);
  const takenAt = Number.isFinite(t) && t > Date.UTC(1995, 0, 1) && t < now + DAY ? t : now;
  const bytesPublic = prev.size + thumb.size;
  const photo = {
    eventId: eid, photographerUid: s.uid, subalbumId,
    previewUrl: `${publicBase}/${pKey}`, thumbUrl: `${publicBase}/${tKey}`, ...(pv >= 2 ? { pv } : {}),
    width: Math.max(1, Math.round(Number(b.width) || 1)), height: Math.max(1, Math.round(Number(b.height) || 1)),
    bytes: orig.size, fileBytes: Math.max(0, Math.round(Number(b.fileBytes) || orig.size)), bytesPublic,
    takenAt: new Date(takenAt), fileName: String(b.fileName || '').slice(0, 120),
    ...(b.takenAtExact === false ? { takenAtExact: false } : {}), // sin hora de cámara: el filtro horario puede no ubicarla
    // Entrega privada: oculta siempre (la base no la deja leer a nadie más que al fotógrafo); la ve el cliente por el Worker.
    bibs: [], hidden: dlv || prv, ...(dlv ? { delivery: true } : {}), ...(prv ? { priv: true } : {}), originalDeleted: false, createdAt: new Date(now),
    uploadedBy: s.by || s.uid, // quién sacó la foto (en el plan Empresas, el colaborador)
  };
  const setPath = `events/${eid}/sets/${s.uid}`;
  const ops = [
    { set: `photos/${pid}`, data: photo, mustNotExist: true },
    { inc: setPath, fields: { photoCount: 1, bytesOriginal: orig.size, bytesPublic, [`hourCounts.${hourOf(takenAt)}`]: 1 } },
    // La galería pública muestra "subiendo fotos…" mientras llegan fotos nuevas.
    { update: setPath, data: { lastUploadAt: new Date(now) }, mask: ['lastUploadAt'] },
    // Tarjeta del evento: cantidad de fotos (la recalcula también el escaneo diario).
    { inc: `events/${eid}`, fields: { photoCount: 1 } },
  ];
  // Tarjeta del evento: el nombre del fotógrafo (con su primera foto) y, si no eligió portada, una de sus fotos.
  // Se pone con la primera y se cambia con la foto 15 (suele ser más representativa que la primera de la tanda).
  const n = set.photoCount || 0;
  if (dlv && n === 0) ops.push({ update: setPath, data: { delivery: true }, mask: ['delivery'] });
  if (n === 0 || n === 14) {
    const ev = await adminGet(env, `events/${eid}`).catch(() => null);
    if (ev) {
      if (n === 0 && user?.displayName && !dlv) ops.push({ union: `events/${eid}`, field: 'photographerNames', values: [user.displayName] });
      if (!ev.coverUrl && (n === 0 ? !ev.autoCoverUrl : true)) ops.push({ update: `events/${eid}`, data: { autoCoverUrl: photo.previewUrl }, mask: ['autoCoverUrl'] });
    }
  }
  // El plazo de venta arranca con la primera foto (una sola vez), según el plan del fotógrafo.
  let expiresAt = set.expiresAt?.getTime?.() || null;
  if (!expiresAt) {
    const r = rulesFor(user, st || {});
    expiresAt = now + (dlv ? deliveryDays(r) : r.days) * DAY;
    ops.push({ update: setPath, data: { expiresAt: new Date(expiresAt) } });
    // Hasta cuándo se vende el evento (el álbum que más dura).
    const ev = dlv ? null : await adminGet(env, `events/${eid}`).catch(() => null);
    if (ev && expiresAt > (ev.saleUntil?.getTime?.() || 0)) ops.push({ update: `events/${eid}`, data: { saleUntil: new Date(expiresAt) }, mask: ['saleUntil'] });
  }
  const ok = await adminCommit(env, ops);
  return json({ ok: true, already: !ok, expiresAt, photo: { ...photo, takenAt, createdAt: now } });
}

// Fecha hasta la que el comprador puede descargar un pedido.
export const orderDownloadUntil = o => o?.downloadExpiresAt?.getTime?.() || 0;

export async function deletePhotos(req, env, s, eid) {
  member(s, eid);
  const { ids } = await req.json().catch(() => ({}));
  const list = [...new Set(Array.isArray(ids) ? ids : [])].filter(id => ID_RE.test(id)).slice(0, 100);
  if (!list.length) throw httpError(400, 'Sin fotos');
  const photos = await adminGetMany(env, list.map(id => `photos/${id}`));
  // Fotos vendidas con descarga vigente: no se borran (el comprador las tiene que poder bajar), se ocultan.
  const orders = await adminQuery(env, 'orders', { filters: [['photographerUid', '==', s.uid], ['eventId', '==', eid], ['status', '==', 'approved']], limit: 2000 });
  const now = Date.now();
  const sold = new Set(orders.filter(o => orderDownloadUntil(o) > now).flatMap(o => (o.items || []).map(i => i.photoId)));

  const setPath = `events/${eid}/sets/${s.uid}`;
  const deleted = [], hidden = [], keys = [];
  const ops = [];
  const dec = { photoCount: 0, bytesOriginal: 0, bytesPublic: 0 };
  list.forEach((id, i) => {
    const p = photos[i];
    const base = `e/${eid}/${s.uid}/${id}`;
    if (!p) { if (!s.by) { keys.push(base, ...pubKeysOf(base)); deleted.push(id); } return; } // subida a medias
    if (p.photographerUid !== s.uid || p.eventId !== eid) return;
    if (s.by && (p.uploadedBy || p.photographerUid) !== s.by) return; // un colaborador solo borra sus fotos
    if (sold.has(id)) {
      if (p.priv ? !p.off : !p.hidden) ops.push({ update: `photos/${id}`, data: { hidden: true, soldHidden: true, ...(p.priv ? { off: true } : {}) } });
      hidden.push(id);
      return;
    }
    keys.push(base, ...pubKeysOf(base));
    ops.push({ del: `photos/${id}` });
    dec.photoCount -= 1; dec.bytesOriginal -= p.bytes || 0; dec.bytesPublic -= p.bytesPublic || 0;
    const h = p.takenAt?.getTime?.();
    if (h) dec[`hourCounts.${hourOf(h)}`] = (dec[`hourCounts.${hourOf(h)}`] || 0) - 1;
    deleted.push(id);
  });
  if (dec.photoCount) ops.push({ inc: setPath, fields: dec }, { inc: `events/${eid}`, fields: { photoCount: dec.photoCount } });
  if (ops.length) await adminCommit(env, ops);
  // R2 después de Firestore: si algo falla en el medio, queda un archivo suelto (lo limpia el escaneo), nunca una foto rota.
  const priv = keys.filter(k => !k.endsWith('.jpg')), pub = keys.filter(k => k.endsWith('.jpg'));
  if (priv.length) await env.PRIVATE.delete(priv);
  if (pub.length) await env.PUBLIC.delete(pub);
  return json({ ok: true, deleted, hidden });
}

// POST /photos/{eid}/{pid}/repair (token de subida): la foto se volvió a subir encima (original + muestra + miniatura en
// las mismas claves) porque el navegador había guardado la miniatura de la cámara (160x120) en vez de la foto.
// Actualiza tamaño y peso; las compras ya hechas pasan a bajar el original bueno.
const bust = u => (u ? `${String(u).split('?')[0]}?r=${Date.now().toString(36)}` : u);
export async function repairPhoto(req, env, s, eid, pid) {
  member(s, eid);
  const b = await req.json().catch(() => ({}));
  const p = await adminGet(env, `photos/${pid}`);
  if (!p || p.eventId !== eid || p.photographerUid !== s.uid) throw httpError(404, 'Foto no encontrada');
  const orig = await env.PRIVATE.head(`e/${eid}/${s.uid}/${pid}`);
  const width = Math.round(Number(b.width) || 0), height = Math.round(Number(b.height) || 0);
  if (!orig || Math.max(width, height) < 400) throw httpError(409, 'La foto no terminó de subir bien. Probá de nuevo.');
  const delta = orig.size - (p.bytes || 0);
  await adminCommit(env, [
    // ?r= cambia la dirección de la muestra y la miniatura: las viejas (pixeladas) quedaron en caché un año.
    { update: `photos/${pid}`, data: { width, height, bytes: orig.size, repairedAt: new Date(), previewUrl: bust(p.previewUrl), thumbUrl: bust(p.thumbUrl) }, mask: ['width', 'height', 'bytes', 'repairedAt', 'previewUrl', 'thumbUrl'] },
    ...(delta ? [{ inc: `events/${eid}/sets/${s.uid}`, fields: { bytesOriginal: delta } }] : []),
  ]);
  return json({ ok: true });
}
