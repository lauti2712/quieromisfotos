// Uso de R2: recorre los dos buckets, suma bytes por álbum (set) y por fotógrafo, corrige los contadores
// de cada set y guarda un resumen en adminStats/storage (solo lo lee el superadmin).
// Corre todos los días (cron) y a pedido desde el panel: POST /admin/storage/scan.
//
// Retención: los originales de un álbum se borran GRACE_DAYS después de que deja de venderse
// (vencimiento + extensiones pagas). Solo borra si RETENTION_DELETE="1"; si no, lo informa como simulación.
import { verifyIdToken, isSuperadmin } from './firebase.js';
import { adminGet, adminGetMany, adminSet, adminUpdateMany, adminCommit, adminQuery } from './admin.js';
import { json, httpError } from './http.js';
import { setAvailableUntil } from './order-core.js';
import { notifyUser, notifyFollowersOnce } from './push.js';
import { cleanOrphans } from './cleanup.js';
import { keepSamples, SAMPLE_COUNT } from './samples.js';

const GRACE_DAYS = 7;

// manual: "Recalcular" desde el panel. Solo mide, retiene y limpia: los avisos (vencimientos, seguidores) y las muestras
// quedan para el cron. El plan gratis permite 50 pedidos por ejecución y cada aviso son varios.
export async function scanStorage(env, { manual = false } = {}) {
  const sets = {};      // "eid/uid" -> { pub, priv, n, keys (originales), objs }
  const profiles = {};  // uid -> bytes (avatar, logo, portfolio)
  const profileObjs = {}, coverObjs = {}; // para la limpieza de archivos sueltos
  let covers = 0, other = 0;
  const faceKeys = {}; // "eid/uid" -> índices de caras (búsqueda por selfie)
  const totals = { pub: 0, priv: 0, objects: 0 };

  for (const [bucket, kind] of [[env.PUBLIC, 'pub'], [env.PRIVATE, 'priv']]) {
    let cursor;
    do {
      const r = await bucket.list({ cursor, limit: 1000 });
      for (const o of r.objects) {
        totals[kind] += o.size; totals.objects++;
        const k = o.key.split('/');
        if (k[0] === 'e' && k.length === 4) {
          const s = (sets[`${k[1]}/${k[2]}`] ||= { pub: 0, priv: 0, n: 0, keys: [], objs: [] });
          s[kind] += o.size;
          s.objs.push({ key: o.key, size: o.size, uploaded: o.uploaded?.getTime?.() || 0, kind });
          if (kind === 'priv') { s.n++; s.keys.push(o.key); }
        } else if (k[0] === 'e') {
          covers += o.size;
          (coverObjs[k[1]] ||= []).push({ key: o.key, size: o.size, uploaded: o.uploaded?.getTime?.() || 0, kind });
        } else if (k[0] === 'u') {
          profiles[k[1]] = (profiles[k[1]] || 0) + o.size;
          (profileObjs[k[1]] ||= []).push({ key: o.key, size: o.size, uploaded: o.uploaded?.getTime?.() || 0, kind });
        }
        else if (k[0] === 'faces' && kind === 'priv') (faceKeys[`${k[1]}/${k[2]}`] ||= []).push(o.key);
        else other += o.size;
      }
      cursor = r.truncated ? r.cursor : undefined;
    } while (cursor);
  }

  // Corrige bytes de cada set existente; lo que no tiene set (borrado) queda como "huérfano".
  const ids = Object.keys(sets);
  const docs = [];
  for (let i = 0; i < ids.length; i += 100) {
    docs.push(...await adminGetMany(env, ids.slice(i, i + 100).map(id => { const [e, u] = id.split('/'); return `events/${e}/sets/${u}`; })));
  }
  const now = new Date();
  const updates = [];

  // ---- retención
  const deleting = env.RETENTION_DELETE === '1';
  const retention = { mode: deleting ? 'on' : 'simulacion', deleted: [], due: [], upcoming: [] };
  const warnings = [];
  for (const [i, id] of ids.entries()) {
    const set = docs[i], s = sets[id];
    const until = set && setAvailableUntil(set);
    if (!until || !s.keys.length) continue;
    const deleteAt = until + GRACE_DAYS * 86400_000;
    const row = { eid: id.split('/')[0], uid: id.split('/')[1], photos: s.n, bytes: s.priv, until: new Date(until), deleteAt: new Date(deleteAt) };
    // Avisos push al fotógrafo: 3 días antes de que deje de venderse y 2 días antes del borrado.
    const left = until - now.getTime();
    if (left > 0 && left <= (set.delivery ? 7 : 3) * 86400_000 && set.warnedExpiry?.getTime?.() !== until) {
      warnings.push({ id, type: 'expiry', until, days: Math.ceil(left / 86400_000), delivery: !!set.delivery });
    } else if (left <= 0 && deleteAt - now.getTime() <= 2 * 86400_000 && deleteAt > now.getTime() && set.warnedDelete?.getTime?.() !== deleteAt) {
      warnings.push({ id, type: 'delete', deleteAt, delivery: !!set.delivery });
    }
    if (deleteAt > now.getTime()) { retention.upcoming.push(row); continue; }
    if (!deleting) { retention.due.push(row); continue; }
    for (let j = 0; j < s.keys.length; j += 1000) await env.PRIVATE.delete(s.keys.slice(j, j + 1000));
    if (set.delivery) await purgeDelivery(env, id, s).catch(e => console.error('entrega', id, e));
    s.deleted = true;
    retention.deleted.push(row);
    totals.priv -= s.priv; totals.objects -= s.n;
    s.priv = 0; s.n = 0;
  }
  retention.upcoming.sort((a, b) => a.deleteAt - b.deleteAt).splice(40);
  // Tarjetas de eventos viejos (antes de que el Worker los completara al subir): nombres de los fotógrafos y portada automática.
  await fillEventCards(env, ids, docs, sets).catch(e => console.error('tarjetas', e));
  await syncEventCounts(env, ids, docs).catch(e => console.error('conteos', e));
  // Índices de caras de álbumes que ya no existen o cuyos originales se borraron (Privacidad: se borran con el álbum).
  const fids = Object.keys(faceKeys);
  if (fids.length) {
    const fdocs = await adminGetMany(env, fids.map(id => `events/${id.replace('/', '/sets/')}`));
    const stale = fids.filter((id, i) => !fdocs[i] || fdocs[i].originalsDeleted || sets[id]?.deleted).flatMap(id => faceKeys[id]);
    for (let j = 0; j < stale.length; j += 1000) await env.PRIVATE.delete(stale.slice(j, j + 1000));
  }
  // Álbumes vencidos: quedan 10 fotos de muestra (las recién borradas y, de a 3 por día, las que se borraron antes).
  if (deleting && !manual) {
    const todo = ids.filter((id, i) => !docs[i]?.delivery && (sets[id].deleted || (docs[i]?.originalsDeleted && !docs[i].samplesKept && (docs[i].photoCount || 0) > SAMPLE_COUNT)));
    let old = 0;
    for (const id of todo) {
      if (++old > 2) continue; // de a 2 por día (cada una son varios pedidos)
      const [eid, uid] = id.split('/');
      await keepSamples(env, eid, uid).catch(e => console.error('muestras', id, e));
    }
  }
  const warnUpd = manual ? {} : await sendWarnings(env, warnings).catch(e => { console.error('avisos', e); return {}; });
  // Avisos a seguidores pendientes (álbumes con menos de 20 fotos o eventos publicados después de subir).
  // De a 2 por día como máximo (cada uno son varios pedidos); los demás quedan para el día siguiente.
  let followersSent = 0;
  for (const [i, id] of ids.entries()) {
    const set = docs[i];
    if (manual || followersSent >= 2) break;
    if (!set || set.followersNotifiedAt || !(set.photoCount > 0) || set.originalsDeleted) continue;
    const [eid, uid] = id.split('/');
    followersSent++;
    await notifyFollowersOnce(env, eid, uid).catch(e => console.error('seguidores', e));
  }

  // ---- archivos sueltos (álbumes/portadas/fotos borrados, imágenes de perfil reemplazadas)
  const cleanup = await cleanOrphans(env, { sets, ids, docs, profileObjs, coverObjs }).catch(e => { console.error('limpieza', e); return { mode: 'error', error: String(e.message || e) }; });
  if (cleanup.deletedKeys) {
    for (const id of ids) {
      const s = sets[id];
      const gone = s.objs.filter(o => cleanup.deletedKeys.has(o.key));
      for (const o of gone) { s[o.kind] -= o.size; totals[o.kind] -= o.size; totals.objects--; if (o.kind === 'priv') s.n--; }
    }
    delete cleanup.deletedKeys;
  }
  let orphan = 0;
  const byUser = {};
  ids.forEach((id, i) => {
    const s = sets[id];
    const uid = id.split('/')[1];
    if (!docs[i]) { orphan += s.pub + s.priv; return; }
    updates.push({ path: `events/${id.replace('/', '/sets/')}`, data: { bytesOriginal: s.priv, bytesPublic: s.pub, storageAt: now, ...(s.deleted ? { originalsDeleted: true, originalsDeletedAt: now } : {}), ...(warnUpd[id] || {}) } });
    const u = (byUser[uid] ||= { albums: 0, photos: 0, profile: 0, albumsBytes: 0 });
    u.albums++; u.photos += s.n; u.albumsBytes += s.pub + s.priv;
  });
  for (const [uid, b] of Object.entries(profiles)) (byUser[uid] ||= { albums: 0, photos: 0, profile: 0, albumsBytes: 0 }).profile = b;
  await adminUpdateMany(env, updates);

  const total = totals.pub + totals.priv;
  const prev = await adminGet(env, 'adminStats/storage');
  const day = now.toISOString().slice(0, 10);
  const history = [...(prev?.history || []).filter(h => h.d !== day), { d: day, b: total }].slice(-120);
  const topSets = ids.filter((id, i) => docs[i])
    .map(id => ({ eid: id.split('/')[0], uid: id.split('/')[1], bytes: sets[id].pub + sets[id].priv, photos: sets[id].n }))
    .sort((a, b) => b.bytes - a.bytes).slice(0, 60);

  const summary = {
    scannedAt: now, total, publicBytes: totals.pub, privateBytes: totals.priv, objects: totals.objects,
    coversBytes: covers, orphanBytes: orphan, otherBytes: other, byUser, topSets, history,
    retention: { ...retention, lastDeleted: retention.deleted.length ? retention.deleted : (prev?.retention?.lastDeleted || []) },
    cleanup,
  };
  await adminSet(env, 'adminStats/storage', summary);
  return summary;
}

export async function scanRequest(req, env) {
  const idToken = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!idToken) throw httpError(401, 'Falta autenticación');
  const c = await verifyIdToken(idToken, env);
  if (!isSuperadmin(c)) throw httpError(403, 'Solo superadmin');
  const s = await scanStorage(env, { manual: true });
  return json({ ok: true, total: s.total, objects: s.objects });
}

// Envía los avisos de vencimiento y devuelve los campos a marcar en cada set (para no repetirlos).
async function sendWarnings(env, warnings) {
  const out = {};
  // Máximo 5 avisos por día (cada uno son 2-4 pedidos y hay un tope de 50 por ejecución). El de vencimiento tiene 3 días
  // de ventana, así que los que no entran salen al día siguiente. Primero los de borrado (más urgentes).
  warnings = warnings.sort((a, b) => (a.type === 'delete' ? 0 : 1) - (b.type === 'delete' ? 0 : 1)).slice(0, 5);
  if (!warnings.length) return out;
  const evs = await adminGetMany(env, [...new Set(warnings.map(w => w.id.split('/')[0]))].map(e => `events/${e}`));
  const name = Object.fromEntries(evs.filter(Boolean).map(e => [e.id, e.name || 'tu evento']));
  const panel = env.PANEL_URL || 'https://quieromisfotos.com.ar/panel.html';
  for (const w of warnings) {
    const [eid, uid] = w.id.split('/');
    const msg = w.delivery
      ? (w.type === 'expiry'
        ? { title: `⏳ Tu entrega vence en ${w.days} día${w.days === 1 ? '' : 's'}`, body: `${name[eid] || 'Tu entrega'}: avisale a tu cliente que descargue las fotos antes de que venza.` }
        : { title: '🗑️ Se borra una entrega', body: `${name[eid] || 'Tu entrega'}: en 2 días se eliminan todas las fotos de la entrega.` })
      : w.type === 'expiry'
      ? { title: `⏳ Tu álbum deja de venderse en ${w.days} día${w.days === 1 ? '' : 's'}`, body: `${name[eid] || 'Tu evento'}: extendé el plazo desde el panel para seguir vendiendo.` }
      : { title: '🗑️ Se borran los originales de tu álbum', body: `${name[eid] || 'Tu evento'}: en 2 días se eliminan los originales y quedan ${SAMPLE_COUNT} fotos de muestra. Extendé el plazo si querés seguir vendiendo.` };
    await notifyUser(env, uid, { ...msg, link: `${panel}#/evento/${eid}` }).catch(e => console.error('aviso', e));
    out[w.id] = w.type === 'expiry' ? { warnedExpiry: new Date(w.until) } : { warnedDelete: new Date(w.deleteAt) };
  }
  return out;
}

// Entrega vencida: además de los originales, se borran las versiones para ver (no llevan marca de agua) y las fotos.
async function purgeDelivery(env, id, s) {
  const [eid, uid] = id.split('/');
  const pub = s.objs.filter(o => o.kind === 'pub').map(o => o.key);
  for (let j = 0; j < pub.length; j += 1000) await env.PUBLIC.delete(pub.slice(j, j + 1000));
  s.pub = 0;
  for (let round = 0; round < 20; round++) {
    const rows = await adminQuery(env, 'photos', { filters: [['eventId', '==', eid], ['photographerUid', '==', uid]], limit: 400, select: ['delivery'] });
    if (!rows.length) break;
    await adminCommit(env, rows.map(r => ({ del: `photos/${r.id}` })));
    if (rows.length < 400) break;
  }
  await adminCommit(env, [{ update: `events/${eid}/sets/${uid}`, data: { photoCount: 0, facesPhotos: 0 }, mask: ['photoCount', 'facesPhotos'] }]).catch(() => {});
}

// Eventos con fotos sin photographerNames o sin portada: se completan (de a 30 por día). La portada automática es una
// muestra al azar del álbum con más fotos (ya lleva marca de agua); la que elige el fotógrafo (coverUrl) tiene prioridad.
// Tarjeta del evento: total de fotos y hasta cuándo se vende (el álbum que más dura entre los que no cerraron).
async function syncEventCounts(env, ids, docs) {
  const byEvent = {};
  ids.forEach((id, i) => {
    const eid = id.split('/')[0], s = docs[i];
    if (!s) return;
    const e = (byEvent[eid] ||= { photos: 0, until: 0 });
    e.photos += s.photoCount || 0;
    if (!s.originalsDeleted) e.until = Math.max(e.until, setAvailableUntil(s) || 0);
  });
  const eids = Object.keys(byEvent);
  for (let i = 0; i < eids.length; i += 100) {
    const chunk = eids.slice(i, i + 100);
    const evs = await adminGetMany(env, chunk.map(e => `events/${e}`));
    const ops = [];
    chunk.forEach((eid, j) => {
      const ev = evs[j], c = byEvent[eid];
      if (!ev) return;
      const until = c.until ? new Date(c.until) : null;
      if ((ev.photoCount || 0) !== c.photos || (ev.saleUntil?.getTime?.() || 0) !== (c.until || 0)) {
        ops.push({ update: `events/${eid}`, data: { photoCount: c.photos, saleUntil: until }, mask: ['photoCount', 'saleUntil'] });
      }
    });
    if (ops.length) await adminCommit(env, ops);
  }
}

async function fillEventCards(env, ids, docs, sets) {
  const byEvent = {};
  ids.forEach((id, i) => { const [eid, uid] = id.split('/'); if (docs[i] && sets[id].objs.length) (byEvent[eid] ||= []).push({ uid, set: docs[i], objs: sets[id].objs }); });
  const eids = Object.keys(byEvent).slice(0, 300);
  if (!eids.length) return;
  const evs = await adminGetMany(env, eids.map(e => `events/${e}`));
  const todo = eids.map((eid, i) => ({ eid, ev: evs[i] })).filter(x => x.ev && (!(x.ev.photographerNames || []).length || (!x.ev.coverUrl && !x.ev.autoCoverUrl))).slice(0, 30);
  if (!todo.length) return;
  const uids = [...new Set(todo.flatMap(x => byEvent[x.eid].filter(s => (s.set.photoCount || 0) > 0).map(s => s.uid)))];
  const users = uids.length ? await adminGetMany(env, uids.map(u => `users/${u}`)) : [];
  const nameOf = Object.fromEntries(uids.map((u, i) => [u, users[i]?.displayName || '']));
  const base = (env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  const ops = [];
  for (const { eid, ev } of todo) {
    const withPhotos = byEvent[eid].filter(s => (s.set.photoCount || 0) > 0).sort((a, b) => (b.set.photoCount || 0) - (a.set.photoCount || 0));
    const names = withPhotos.map(s => nameOf[s.uid]).filter(Boolean);
    const data = {};
    if (!(ev.photographerNames || []).length && names.length) data.photographerNames = names;
    if (!ev.coverUrl && !ev.autoCoverUrl && withPhotos[0] && base) {
      const previews = withPhotos[0].objs.filter(o => o.kind === 'pub' && /_p\d?\.jpg$/.test(o.key));
      if (previews.length) data.autoCoverUrl = `${base}/${previews[Math.floor(Math.random() * previews.length)].key}`;
    }
    if (Object.keys(data).length) ops.push({ update: `events/${eid}`, data, mask: Object.keys(data) });
  }
  if (ops.length) await adminCommit(env, ops);
}
