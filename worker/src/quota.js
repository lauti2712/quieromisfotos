// Espacio de la cuenta (originales de todos sus álbumes, en bytes): para controlarlo al subir hacen falta los demás sets del
// fotógrafo. Se guardan 2 minutos en la caché del Worker para no consultar todos sus eventos en cada foto
// (el set del álbum que se está subiendo se lee siempre fresco).
import { adminQuery, adminGetMany } from './admin.js';
import { albumBytesLimit } from './plans.js';

const TTL = 120;
const keyOf = uid => new Request(`https://cache.quieromisfotos.internal/quota/${uid}`);

async function allSets(env, uid) {
  const cache = caches.default;
  const hit = await cache.match(keyOf(uid)).catch(() => null);
  if (hit) return hit.json();
  const evs = (await adminQuery(env, 'events', { filters: [['photographerUids', 'array-contains', uid]], limit: 500 })).filter(e => !e.delivery);
  const sets = evs.length ? await adminGetMany(env, evs.map(e => `events/${e.id}/sets/${uid}`)) : [];
  const out = evs.map((e, i) => (sets[i] ? { eid: e.id, bytesOriginal: sets[i].bytesOriginal || 0, extraBytes: sets[i].extraBytes || 0, extraPhotos: sets[i].extraPhotos || 0, originalsDeleted: !!sets[i].originalsDeleted } : null)).filter(Boolean);
  await cache.put(keyOf(uid), new Response(JSON.stringify(out), { headers: { 'Cache-Control': `max-age=${TTL}` } })).catch(() => {});
  return out;
}

// Tope de bytes de originales para este álbum (0 = sin tope), según el espacio de la cuenta.
export async function albumLimitFor(env, uid, eid, set, st, user) {
  const lim = albumBytesLimit(set, st || {}, user, []);
  if (!lim) return 0;
  const others = (await allSets(env, uid)).filter(s => s.eid !== eid);
  return albumBytesLimit(set, st || {}, user, others);
}
// ¿Se llenó el espacio? (una foto de más puede pasar el tope por poco: se controla antes de cada una).
export const isFull = (set, max) => max > 0 && (set?.bytesOriginal || 0) >= max;

// Mensaje cuando no entra otra foto.
export const fullMsg = (max, free) => (free
  ? `Se llenó tu espacio del plan Gratis. Pasate a Pro o esperá a que se borre un álbum vencido.`
  : `Se llenó el espacio de tu plan entre todos tus álbumes. Sumá espacio con un pack, pasate a un plan más grande o esperá a que se borre un álbum vencido.`);
