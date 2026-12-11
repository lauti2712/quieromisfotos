// Entregas privadas: álbumes para entregar un trabajo ya cobrado por el fotógrafo (15, casamientos…). No se venden, no se
// publican y no llevan marca de agua. Se entra con un link corto (ver.quieromisfotos.com.ar/a/{slug}) + una clave que pone
// el fotógrafo, o con el "link directo" que ya trae un permiso firmado.
//
// deliveryAccess/{slug} (solo el Worker; sin reglas = cerrado): { eventId, uid, salt, hash, v, fails, failsAt, lockedUntil }
//   v sube cada vez que cambia la clave: invalida los ingresos y el link directo anteriores.
//   La clave se guarda como HMAC(UPLOAD_SECRET, salt:clave): si se filtrara la base, sin el secreto no sirve para adivinarla.
//
//   POST /delivery/{eid}/access   Bearer (dueño)  {slug?, password?}  -> { slug, url, direct }  (crea o cambia link/clave)
//   POST /delivery/{eid}/direct   Bearer (dueño)                      -> { url, direct }
//   GET  /a/{slug}                público                             -> datos mínimos para la pantalla de la clave
//   POST /a/{slug}/login          público {password}                  -> { token, exp }  (30 días en ese dispositivo)
//   GET  /a/{slug}/photos?after=  X-Delivery-Token                    -> { album, photos, next }
//   POST /a/{slug}/original/{pid} X-Delivery-Token                    -> { url }  (link al original, 15 min)
//   POST /a/{slug}/originals      X-Delivery-Token {ids}  (hasta 200) -> { files: [{ id, url, name }] }  ("Descargar todas")
//
// Álbum privado con venta (events.private == true, status 'private' cuando está a la venta): usa el mismo link + clave, pero
// en vez de ver las fotos acá, el cliente entra a la galería de siempre (con carrito). Al ingresar la clave, /a/{slug}/enter
// le deja un permiso en privGrants/{uid}_{eid} (30 días) y las reglas de la base lo dejan leer el álbum y sus fotos.
//   POST /a/{slug}/enter          Bearer (también invitado) + X-Delivery-Token -> { eventId }
import { requireUser, isSuperadmin } from './firebase.js';
import { adminGet, adminGetMany, adminUpdate, adminCommit, adminQuery } from './admin.js';
import { signToken, verifyToken } from './tokens.js';
import { rulesFor } from './plans.js';
import { setAvailableUntil } from './order-core.js';
import { notifyUser } from './push.js';
import { json, httpError, apiUrl } from './http.js';

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const RESERVED = new Set(['admin', 'api', 'login', 'panel', 'entrega', 'entregas', 'ayuda', 'soporte', 'quieromisfotos', 'demo', 'test']);
const WEAK = new Set(['123456', '1234567', '12345678', '123456789', '111111', '000000', 'abcdef', 'qwerty', 'password', 'contraseña', 'clave123']);
const SESSION_DAYS = 30;
const LINK_TTL = 15 * 60;
const IP_FAILS = 5, IP_WINDOW = 15 * 60;            // por persona: 5 errores -> 15 minutos de espera
const ALBUM_FAILS = 30, ALBUM_WINDOW = 3600_000;    // por álbum: 30 errores en 1 hora -> 1 hora bloqueado + aviso
const PAGE = 400;

const site = env => (env.SITE_URL || 'https://quieromisfotos.com.ar/').replace(/\/?$/, '/');
export const shortUrl = (env, slug) => `${(env.SHARE_URL || 'https://ver.quieromisfotos.com.ar').replace(/\/$/, '')}/a/${slug}`;

async function hashPass(env, salt, pass) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.UPLOAD_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${salt}:${pass}`));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}
// Además del HMAC (para validar), la clave se guarda CIFRADA (AES-GCM, llave derivada del secreto del Worker) para que
// el dueño del álbum y el superadmin la puedan volver a ver. deliveryAccess no se lee desde el navegador (sin reglas).
async function passKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pass-enc:${env.UPLOAD_SECRET}`));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
const b64 = u8 => btoa(String.fromCharCode(...u8));
const unb64 = t => Uint8Array.from(atob(t), ch => ch.charCodeAt(0));
async function encPass(env, pass) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await passKey(env), new TextEncoder().encode(pass));
  return `${b64(iv)}.${b64(new Uint8Array(ct))}`;
}
async function decPass(env, enc) {
  if (!enc) return null;
  try {
    const [iv, ct] = String(enc).split('.');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await passKey(env), unb64(ct));
    return new TextDecoder().decode(pt);
  } catch { return null; }
}
const randomSalt = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12))));
const randomSlug = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
// Comparación de largo fijo (no corta en el primer carácter distinto).
function sameStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function checkPassword(p) {
  const s = String(p ?? '');
  if (s.length < 6) return 'La clave tiene que tener al menos 6 caracteres.';
  if (s.length > 40) return 'La clave puede tener hasta 40 caracteres.';
  if (WEAK.has(s.toLowerCase()) || /^(.)\1+$/.test(s)) return 'Esa clave es muy fácil de adivinar. Probá con algo como "anaypablo2026".';
  return '';
}
export const normSlug = s => String(s ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

// Entrega o álbum privado del que es dueño quien llama (o el superadmin). onlyDelivery: solo entregas (no los de venta).
async function ownDelivery(req, env, eid, onlyDelivery = false) {
  if (!ID_RE.test(eid)) throw httpError(400, 'Evento inválido');
  const c = await requireUser(req, env);
  const ev = await adminGet(env, `events/${eid}`);
  if (!ev || !(ev.delivery || (ev.private && !onlyDelivery))) throw httpError(404, 'Entrega no encontrada');
  if (ev.createdBy !== c.sub && !isSuperadmin(c)) throw httpError(403, 'No es tu entrega');
  return ev;
}

const directToken = (env, eid, slug, v, exp) => signToken({ typ: 'dv', e: eid, s: slug, v, exp }, env.UPLOAD_SECRET);
async function directLink(env, eid, slug, v) {
  // El link directo dura lo que dure la entrega (y un año como máximo); cambiar la clave lo anula (v).
  const t = await directToken(env, eid, slug, v, Math.floor(Date.now() / 1000) + 365 * 86400);
  return `${shortUrl(env, slug)}?k=${t}`;
}

export async function setAccess(req, env, eid) {
  const ev = await ownDelivery(req, env, eid);
  const b = await req.json().catch(() => ({}));
  const cur = ev.deliverySlug || '';
  const old = cur ? await adminGet(env, `deliveryAccess/${cur}`) : null;
  let slug = b.slug != null && String(b.slug).trim() ? normSlug(b.slug) : cur || randomSlug();
  if (!SLUG_RE.test(slug)) throw httpError(400, 'El link tiene que tener entre 3 y 40 letras, números o guiones.');
  if (RESERVED.has(slug)) throw httpError(409, 'Ese link no está disponible. Probá con otro.');
  const pass = b.password != null ? String(b.password) : null;
  if (pass != null) { const err = checkPassword(pass); if (err) throw httpError(400, err); }
  if (pass == null && !old) throw httpError(400, 'Poné una clave para la entrega.');

  if (slug !== cur) {
    const taken = await adminGet(env, `deliveryAccess/${slug}`);
    if (taken && taken.eventId !== eid) {
      // Se libera si el álbum que lo usaba ya no existe.
      const other = await adminGet(env, `events/${taken.eventId}`);
      if (other) throw httpError(409, 'Ese link ya lo usa otra entrega. Probá con otro (por ejemplo, sumale el año).');
    }
  }
  const now = new Date();
  const salt = pass != null ? randomSalt() : old.salt;
  const data = {
    eventId: eid, uid: ev.createdBy, salt, hash: pass != null ? await hashPass(env, salt, pass) : old.hash,
    enc: pass != null ? await encPass(env, pass) : old.enc || null,
    v: (old?.v || 0) + (pass != null ? 1 : 0) || 1, fails: 0, failsAt: now, lockedUntil: null,
    createdAt: old?.createdAt || now, updatedAt: now,
  };
  const ops = [{ set: `deliveryAccess/${slug}`, data }];
  if (cur && cur !== slug) ops.push({ del: `deliveryAccess/${cur}` });
  ops.push({ update: `events/${eid}`, data: { deliverySlug: slug, ...(pass != null ? { deliveryPassAt: now } : {}) }, mask: ['deliverySlug', ...(pass != null ? ['deliveryPassAt'] : [])] });
  await adminCommit(env, ops);
  return json({ ok: true, slug, url: shortUrl(env, slug), direct: await directLink(env, eid, slug, data.v) });
}

export async function getDirect(req, env, eid) {
  const ev = await ownDelivery(req, env, eid);
  const acc = ev.deliverySlug ? await adminGet(env, `deliveryAccess/${ev.deliverySlug}`) : null;
  if (!acc) throw httpError(409, 'Primero poné el link y la clave.');
  // pass: la clave (solo dueño o superadmin); null si se creó antes de guardarlas cifradas.
  return json({ url: shortUrl(env, ev.deliverySlug), direct: await directLink(env, eid, ev.deliverySlug, acc.v), pass: await decPass(env, acc.enc) });
}

// Borrar una entrega entera (fotos, versiones, originales, huellas, el álbum y el link). Va de a partes para no pasar el
// límite de pedidos por ejecución del Worker: el panel lo llama hasta que devuelve done: true.
//   POST /delivery/{eid}/delete   Bearer (dueño)  -> { done }
export async function deleteDelivery(req, env, eid) {
  const ev = await ownDelivery(req, env, eid, true);
  const uid = ev.createdBy;
  // Archivos: hasta 2 páginas de 1000 por bucket en cada llamada.
  for (const [bucket, prefixes] of [[env.PRIVATE, [`e/${eid}/${uid}/`, `faces/${eid}/${uid}/`]], [env.PUBLIC, [`e/${eid}/${uid}/`]]]) {
    for (const prefix of prefixes) {
      for (let page = 0; page < 2; page++) {
        const r = await bucket.list({ prefix, limit: 1000 });
        if (!r.objects.length) break;
        await bucket.delete(r.objects.map(o => o.key));
        if (!r.truncated) break;
        if (page === 1) return json({ done: false });
      }
    }
  }
  // Fotos: hasta 3 tandas de 400.
  for (let round = 0; round < 3; round++) {
    const rows = await adminQuery(env, 'photos', { filters: [['eventId', '==', eid], ['photographerUid', '==', uid]], limit: 400, select: ['delivery'] });
    if (!rows.length) break;
    await adminCommit(env, rows.map(r => ({ del: `photos/${r.id}` })));
    if (rows.length === 400 && round === 2) return json({ done: false });
    if (rows.length < 400) break;
  }
  const ops = [{ del: `events/${eid}/sets/${uid}` }, { del: `events/${eid}` }];
  if (ev.deliverySlug) ops.push({ del: `deliveryAccess/${ev.deliverySlug}` });
  await adminCommit(env, ops);
  return json({ done: true });
}

// Álbum de venta público ↔ privado (con link y clave). Las fotos se pasan de a tandas: el panel llama hasta done: true.
// En privado todas las fotos van hidden (la base no las muestra a nadie) + priv; las que el fotógrafo había ocultado llevan off.
//   POST /events/{eid}/visibility   Bearer (dueño)  {private, after?}  -> { done, next, moved }
export async function setVisibility(req, env, eid) {
  if (!ID_RE.test(eid)) throw httpError(400, 'Evento inválido');
  const c = await requireUser(req, env);
  const [ev, st] = await adminGetMany(env, [`events/${eid}`, 'settings/platform']);
  if (!ev || ev.delivery) throw httpError(404, 'Álbum no encontrado');
  if (!isSuperadmin(c) && (ev.createdBy !== c.sub || ev.kind !== 'own')) throw httpError(403, 'Solo el creador del álbum puede cambiar esto');
  const b = await req.json().catch(() => ({}));
  const priv = !!b.private;
  const after = String(b.after || '');
  if (priv && !isSuperadmin(c)) {
    const fromStaging = /^https:\/\/prueba\.quieromisfotos\.com\.ar$/.test(req.headers.get('Origin') || '')
      || (!!env.FIREBASE_EMULATOR && /^http:\/\/localhost(:\d+)?$/.test(req.headers.get('Origin') || ''));
    if (!st?.privateAlbumsEnabled && !st?.deliveriesEnabled && !fromStaging) throw httpError(403, 'Los álbumes privados todavía no están disponibles.');
    if (ev.openToJoin || (ev.photographerUids || []).length > 1) throw httpError(409, 'Un álbum con otros fotógrafos no puede ser privado.');
  }
  if (!!ev.private !== priv || (priv ? ev.status === 'published' : ev.status === 'private')) {
    const status = ev.status === 'published' || ev.status === 'private' ? (priv ? 'private' : 'published') : ev.status;
    await adminUpdate(env, `events/${eid}`, { private: priv, status, updatedAt: new Date() });
  }
  // El dueño ve su álbum privado como cliente (galería) sin poner la clave.
  if (priv && !after) await adminCommit(env, [{ set: `privGrants/${ev.createdBy}_${eid}`, data: { uid: ev.createdBy, eid, exp: new Date(Date.now() + 400 * 86400_000), at: new Date() } }]);
  const rows = await adminQuery(env, 'photos', {
    filters: [['eventId', '==', eid]], orderBy: [['__name__', 'asc']], limit: 400, select: ['hidden', 'off', 'priv'],
    ...(ID_RE.test(after) ? { startAfter: [`photos/${after}`] } : {}),
  });
  const todo = rows.filter(p => !!p.priv !== priv);
  if (todo.length) {
    await adminCommit(env, todo.map(p => ({
      update: `photos/${p.id}`,
      data: priv ? { hidden: true, priv: true, off: !!p.hidden } : { hidden: !!p.off, priv: false, off: false },
      mask: ['hidden', 'priv', 'off'],
    })));
  }
  return json({ done: rows.length < 400, next: rows.at(-1)?.id || null, moved: todo.length });
}

// ---------------------------------------------------------------- lado del cliente / invitados
async function accessOf(env, slug) {
  if (!SLUG_RE.test(slug || '')) throw httpError(404, 'No encontramos este álbum. Revisá el link.');
  const acc = await adminGet(env, `deliveryAccess/${slug}`);
  if (!acc) throw httpError(404, 'No encontramos este álbum. Revisá el link.');
  return acc;
}

// ¿Se puede ver? Existe, no venció y el fotógrafo sigue teniendo un plan con entregas (el privado con venta va en todos
// los planes, pero tiene que estar publicado: status 'private').
async function stateOf(env, acc) {
  const [ev, set, user, st] = await adminGetMany(env, [`events/${acc.eventId}`, `events/${acc.eventId}/sets/${acc.uid}`, `users/${acc.uid}`, 'settings/platform']);
  if (!ev || !(ev.delivery || ev.private)) return { ev, set, user, state: 'missing' };
  const until = setAvailableUntil(set);
  if (set?.originalsDeleted || (until && until < Date.now())) return { ev, set, user, state: 'expired', until };
  if (!user || user.status === 'suspended' || (ev.delivery ? !(rulesFor(user, st || {}).deliveries > 0) : ev.status !== 'private')) return { ev, set, user, state: 'paused', until };
  return { ev, set, user, st, state: 'ok', until };
}
const STATE_MSG = {
  missing: 'Este álbum ya no existe.',
  expired: 'Este álbum ya no está disponible: venció el plazo de la entrega. Si lo necesitás, escribile al fotógrafo.',
  paused: 'Este álbum no está disponible por ahora. Escribile al fotógrafo.',
};

function albumInfo(ev, set, user, until) {
  return {
    name: ev.name || 'Álbum', date: ev.date || '', city: String(ev.city || '').split(',')[0],
    photographer: { name: user?.displayName || 'Fotógrafo', avatarUrl: user?.avatarUrl || '', slug: user?.slug || '' },
    photoCount: set?.photoCount || 0, until: until || null,
  };
}

export async function deliveryInfo(req, env, slug) {
  const acc = await accessOf(env, slug);
  const { ev, set, user, state, until } = await stateOf(env, acc);
  if (state === 'missing') throw httpError(404, STATE_MSG.missing);
  // Antes de la clave solo se muestra el nombre del álbum y del fotógrafo (nada de fotos ni portada).
  return json({ state, kind: ev.delivery ? 'delivery' : 'sale', message: STATE_MSG[state] || '', album: { name: ev.name || 'Álbum', photographer: albumInfo(ev, set, user, until).photographer } });
}

export async function deliveryLogin(req, env, slug) {
  const acc = await accessOf(env, slug);
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  const rk = new Request(`https://qmf-delivery.internal/fails/${slug}/${encodeURIComponent(ip)}`);
  const ipFails = Number(await (await caches.default.match(rk))?.text() || 0);
  if (ipFails >= IP_FAILS) throw httpError(429, 'Probaste muchas claves. Esperá 15 minutos y volvé a intentar.');
  const now = Date.now();
  if (acc.lockedUntil?.getTime?.() > now) throw httpError(429, 'Este álbum está bloqueado un rato por muchos intentos con clave equivocada. Probá en una hora o pedile el link directo al fotógrafo.');
  const { password } = await req.json().catch(() => ({}));
  const ok = typeof password === 'string' && password.length <= 40 && sameStr(await hashPass(env, acc.salt, password), acc.hash);
  if (!ok) {
    await caches.default.put(rk, new Response(String(ipFails + 1), { headers: { 'Cache-Control': `max-age=${IP_WINDOW}` } })).catch(() => {});
    const inWindow = (acc.failsAt?.getTime?.() || 0) > now - ALBUM_WINDOW;
    const fails = (inWindow ? acc.fails || 0 : 0) + 1;
    const lock = fails >= ALBUM_FAILS;
    await adminUpdate(env, `deliveryAccess/${slug}`, { fails: lock ? 0 : fails, failsAt: inWindow ? acc.failsAt : new Date(now), ...(lock ? { lockedUntil: new Date(now + ALBUM_WINDOW) } : {}) }).catch(() => {});
    if (lock) {
      await notifyUser(env, acc.uid, { title: '🔒 Bloqueamos el ingreso a una entrega', body: `Hubo muchos intentos con clave equivocada en ${shortUrl(env, slug).replace(/^https?:\/\//, '')}. Queda bloqueado 1 hora; si fue alguien probando, cambiá la clave.`, link: `${env.PANEL_URL || 'https://quieromisfotos.com.ar/panel.html'}#/evento/${acc.eventId}` }).catch(() => {});
    }
    throw httpError(401, 'La clave no es correcta.');
  }
  const { state } = await stateOf(env, acc);
  if (state !== 'ok') throw httpError(410, STATE_MSG[state]);
  const exp = Math.floor(now / 1000) + SESSION_DAYS * 86400;
  return json({ token: await directToken(env, acc.eventId, slug, acc.v, exp), exp });
}

// Permiso del cliente (de la clave o del link directo): válido, de este álbum y con la clave vigente.
export async function deliveryGate(req, env, slug, acc = null) {
  acc ||= await accessOf(env, slug);
  const t = await verifyToken(req.headers.get('X-Delivery-Token') || '', env.UPLOAD_SECRET, 'dv');
  if (!t || t.exp < Date.now() / 1000 || t.e !== acc.eventId || t.s !== slug || t.v !== acc.v) {
    throw httpError(401, 'Tu ingreso venció o el fotógrafo cambió la clave. Volvé a ingresarla.');
  }
  return acc;
}
// Álbum privado con venta: con el permiso de la clave, deja un permiso de lectura para la cuenta (o invitado) que entra.
export async function deliveryEnter(req, env, slug) {
  const c = await requireUser(req, env);
  const acc = await deliveryGate(req, env, slug);
  const { ev, state } = await stateOf(env, acc);
  if (state !== 'ok') throw httpError(410, STATE_MSG[state]);
  if (!ev.private) throw httpError(409, 'Este álbum es una entrega: se ve desde el link.');
  const exp = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await adminCommit(env, [{ set: `privGrants/${c.sub}_${acc.eventId}`, data: { uid: c.sub, eid: acc.eventId, exp, at: new Date() } }]);
  return json({ eventId: acc.eventId });
}

export async function deliveryPhotos(req, env, slug) {
  const acc = await deliveryGate(req, env, slug);
  const { ev, set, user, st, state, until } = await stateOf(env, acc);
  if (state !== 'ok') throw httpError(410, STATE_MSG[state]);
  if (!ev.delivery) throw httpError(409, 'Este álbum se ve en la galería.');
  const after = new URL(req.url).searchParams.get('after') || '';
  const m = /^(\d{10,16})_([A-Za-z0-9_-]{6,40})$/.exec(after);
  const rows = await adminQuery(env, 'photos', {
    filters: [['eventId', '==', acc.eventId], ['photographerUid', '==', acc.uid]],
    orderBy: [['takenAt', 'asc'], ['__name__', 'asc']], limit: PAGE,
    select: ['thumbUrl', 'previewUrl', 'width', 'height', 'takenAt', 'delivery', 'bytes', 'fileName'],
    ...(m ? { startAfter: [new Date(Number(m[1])), `photos/${m[2]}`] } : {}),
  });
  const photos = rows.filter(p => p.delivery).map(p => ({ id: p.id, t: p.thumbUrl, u: p.previewUrl, w: p.width, h: p.height, at: p.takenAt?.getTime?.() || 0, b: p.bytes || 0, n: String(p.fileName || '').slice(0, 80) }));
  const last = rows.at(-1);
  return json({
    ...(m ? {} : { album: { ...albumInfo(ev, set, user, until), coverUrl: ev.coverUrl || ev.autoCoverUrl || '', selfie: st?.selfieEnabled !== false && set?.selfie !== false && (set?.facesPhotos || 0) > 0, eventId: acc.eventId } }),
    photos, next: rows.length === PAGE && last ? `${last.takenAt?.getTime?.() || 0}_${last.id}` : null,
  });
}

export async function deliveryOriginal(req, env, slug, pid) {
  if (!ID_RE.test(pid)) throw httpError(400, 'Foto inválida');
  const acc = await deliveryGate(req, env, slug);
  const [{ state }, p] = await Promise.all([stateOf(env, acc), adminGet(env, `photos/${pid}`)]);
  if (state !== 'ok') throw httpError(410, STATE_MSG[state]);
  if (!p || p.eventId !== acc.eventId || p.photographerUid !== acc.uid || !p.delivery || p.priv) throw httpError(404, 'Foto no encontrada');
  if (p.originalDeleted) throw httpError(410, 'El original ya no está disponible');
  const exp = Math.floor(Date.now() / 1000) + LINK_TTL;
  const f = String(p.fileName || '').replace(/[^\w.\- ]+/g, '').slice(0, 80);
  const token = await signToken({ typ: 'dl', o: `dv${acc.eventId}`, e: acc.eventId, u: acc.uid, p: pid, n: 1, ...(f ? { f } : {}), exp }, env.UPLOAD_SECRET);
  return json({ url: `${apiUrl(env, req)}/dl/${token}` });
}

// "Descargar todas": links a los originales de muchas fotos juntas (el navegador las junta en ZIP por partes).
const MAX_BATCH = 200;
export async function deliveryOriginals(req, env, slug) {
  const acc = await deliveryGate(req, env, slug);
  const { ids } = await req.json().catch(() => ({}));
  const list = [...new Set(Array.isArray(ids) ? ids : [])].filter(id => ID_RE.test(id));
  if (!list.length || list.length > MAX_BATCH) throw httpError(400, 'Pedido inválido');
  const [{ state }, photos] = await Promise.all([stateOf(env, acc), adminGetMany(env, list.map(id => `photos/${id}`))]);
  if (state !== 'ok') throw httpError(410, STATE_MSG[state]);
  const exp = Math.floor(Date.now() / 1000) + LINK_TTL;
  const files = [];
  for (const p of photos) {
    if (!p || p.eventId !== acc.eventId || p.photographerUid !== acc.uid || !p.delivery || p.priv || p.originalDeleted) continue;
    const f = String(p.fileName || '').replace(/[^\w.\- ]+/g, '').slice(0, 80);
    const token = await signToken({ typ: 'dl', o: `dv${acc.eventId}`, e: acc.eventId, u: acc.uid, p: p.id, n: 1, ...(f ? { f } : {}), exp }, env.UPLOAD_SECRET);
    files.push({ id: p.id, url: `${apiUrl(env, req)}/dl/${token}`, name: f });
  }
  return json({ files });
}

// ver.quieromisfotos.com.ar/a/{slug}: lleva al álbum en el sitio (el permiso del link directo viaja en el hash, no en la URL del sitio).
export function deliveryRedirect(env, url, slug) {
  const k = url.searchParams.get('k') || '';
  const target = `${site(env)}#/a/${encodeURIComponent(slug)}${k ? `?k=${encodeURIComponent(k)}` : ''}`;
  return new Response(null, { status: 302, headers: { Location: target, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

