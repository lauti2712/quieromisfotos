// Acceso de servidor a Firestore (cuenta de servicio, sin reglas). Solo para datos que el cliente no puede escribir:
// órdenes, tokens de Mercado Pago, estado de vinculación.
import { b64url } from './tokens.js';
import { decodeFields } from './firebase.js';
import { httpError } from './http.js';

const DEFAULT_SCOPE = 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging';
const cache = {}; // scope -> { token, exp }

export const accessToken = env => serviceToken(env, DEFAULT_SCOPE);

// Token de la cuenta de servicio para otra API de Google (ej. Cloud Monitoring, para el panel de costos).
export async function serviceToken(env, scope) {
  if (env.FIREBASE_EMULATOR) return 'owner';
  const cached = cache[scope];
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const sa = JSON.parse(env.FIREBASE_SA);
  const enc = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: sa.private_key_id })));
  const claims = b64url(enc.encode(JSON.stringify({
    iss: sa.client_email, scope,
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${header}.${claims}`));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${b64url(sig)}` }),
  });
  if (!res.ok) throw httpError(502, `Google OAuth ${res.status}`);
  const d = await res.json();
  cache[scope] = { token: d.access_token, exp: Date.now() + d.expires_in * 1000 };
  return d.access_token;
}

const root = env => `${env.FIREBASE_EMULATOR ? 'http://127.0.0.1:8085' : 'https://firestore.googleapis.com'}/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
const docName = (env, path) => `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/${path}`;

async function call(env, method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${await accessToken(env)}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw httpError(502, `Firestore ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? {} : res.json();
}

export function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === 'object') return { mapValue: { fields: encodeFields(v) } };
  throw new Error(`Tipo no soportado: ${typeof v}`);
}
const encodeFields = obj => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encodeValue(v)]));

export async function adminGet(env, path) {
  const d = await call(env, 'GET', `${root(env)}/${path}`);
  return d ? { id: path.split('/').pop(), ...decodeFields(d.fields || {}), _updateTime: d.updateTime } : null;
}

export async function adminGetMany(env, paths) {
  if (!paths.length) return [];
  const out = await call(env, 'POST', `${root(env)}:batchGet`, { documents: paths.map(p => docName(env, p)) });
  const byName = new Map((out || []).filter(r => r.found).map(r => [r.found.name.split('/documents/')[1], { id: r.found.name.split('/').pop(), ...decodeFields(r.found.fields || {}) }]));
  return paths.map(p => byName.get(p) || null);
}

// Crea o reemplaza el documento completo. mustNotExist: falla si ya existe.
export async function adminSet(env, path, data, { mustNotExist = false } = {}) {
  const q = mustNotExist ? '?currentDocument.exists=false' : '';
  return call(env, 'PATCH', `${root(env)}/${path}${q}`, { fields: encodeFields(data) });
}

// Actualiza solo los campos indicados (de primer nivel). El documento tiene que existir.
// ifUpdateTime: solo escribe si el documento no cambió desde esa lectura (devuelve false si otro lo cambió antes).
export async function adminUpdate(env, path, data, { ifUpdateTime } = {}) {
  const mask = Object.keys(data).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const pre = ifUpdateTime ? `currentDocument.updateTime=${encodeURIComponent(ifUpdateTime)}` : 'currentDocument.exists=true';
  const res = await fetch(`${root(env)}/${path}?${mask}&${pre}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${await accessToken(env)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: encodeFields(data) }),
  });
  if (ifUpdateTime && (res.status === 400 || res.status === 409)) {
    const t = await res.text();
    if (/FAILED_PRECONDITION|ABORTED|update_time|updateTime/i.test(t)) return false;
    throw httpError(502, `Firestore ${res.status}: ${t.slice(0, 200)}`);
  }
  if (!res.ok) throw httpError(502, `Firestore ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return true;
}

// Suma `by` a campos numéricos (atómico, no pisa otros campos). fields: { campo: número }
export async function adminIncrement(env, path, fields) {
  return call(env, 'POST', `${root(env)}:commit`, {
    writes: [{
      transform: {
        document: docName(env, path),
        fieldTransforms: Object.entries(fields).map(([fieldPath, n]) => ({ fieldPath, increment: encodeValue(n) })),
      },
      currentDocument: { exists: true },
    }],
  });
}

// Escritura atómica de varias operaciones (commit de Firestore). ops:
//   { set: path, data, mustNotExist? }  · { update: path, data, mask? } (mask: campos anidados, ej. 'site.requestedDomain')  · { upsert: path, data } (crea o actualiza esos campos)  · { del: path, mustExist? }  · { inc: path, fields: {campo: n} }
// Devuelve false si falló una precondición (el documento ya existía / ya no existía).
export async function adminCommit(env, ops) {
  const writes = ops.map(o => {
    if (o.set) return { update: { name: docName(env, o.set), fields: encodeFields(o.data) }, ...(o.mustNotExist ? { currentDocument: { exists: false } } : {}) };
    if (o.update) return { update: { name: docName(env, o.update), fields: encodeFields(o.data) }, updateMask: { fieldPaths: (o.mask || Object.keys(o.data)).map(fieldPath) }, currentDocument: { exists: true } };
    if (o.upsert) return { update: { name: docName(env, o.upsert), fields: encodeFields(o.data) }, updateMask: { fieldPaths: Object.keys(o.data).map(fieldPath) } };
    if (o.del) return { delete: docName(env, o.del), ...(o.mustExist ? { currentDocument: { exists: true } } : {}) };
    if (o.union || o.remove) {
      const path = o.union || o.remove;
      return { transform: { document: docName(env, path), fieldTransforms: [{ fieldPath: fieldPath(o.field), [o.union ? 'appendMissingElements' : 'removeAllFromArray']: { values: o.values.map(encodeValue) } }] } };
    }
    if (o.inc) return { transform: { document: docName(env, o.inc), fieldTransforms: Object.entries(o.fields).map(([f, n]) => ({ fieldPath: fieldPath(f), increment: encodeValue(n) })) } };
    throw new Error('Operación desconocida');
  });
  const res = await fetch(`${root(env)}:commit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken(env)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes }),
  });
  if (res.ok) return true;
  const t = await res.text();
  if ((res.status === 400 || res.status === 404 || res.status === 409) && /ALREADY_EXISTS|NOT_FOUND|FAILED_PRECONDITION/.test(t)) return false;
  throw httpError(502, `Firestore ${res.status}: ${t.slice(0, 200)}`);
}
// Ruta de campo con segmentos que no son identificadores simples (ej. hourCounts.1792000000000).
const fieldPath = f => f.split('.').map(seg => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(seg) ? seg : `\`${seg}\``)).join('.');

// Consulta simple: filters [[campo, op, valor]] con op '==' | 'array-contains'; orderBy [[campo, 'asc'|'desc']].
// select: solo esos campos (menos datos que decodificar). startAfter: valores del orderBy del último documento de la página
// anterior; para '__name__' va la ruta del documento (ej. 'photos/abc').
export async function adminQuery(env, collectionId, { filters = [], orderBy = [], limit = 100, select = null, startAfter = null } = {}) {
  const ops = { '==': 'EQUAL', 'array-contains': 'ARRAY_CONTAINS' };
  const ff = filters.map(([f, op, v]) => ({ fieldFilter: { field: { fieldPath: f }, op: ops[op], value: encodeValue(v) } }));
  const structuredQuery = {
    from: [{ collectionId }],
    ...(ff.length ? { where: ff.length === 1 ? ff[0] : { compositeFilter: { op: 'AND', filters: ff } } } : {}),
    ...(orderBy.length ? { orderBy: orderBy.map(([f, d]) => ({ field: { fieldPath: f }, direction: d === 'desc' ? 'DESCENDING' : 'ASCENDING' })) } : {}),
    ...(select ? { select: { fields: select.map(f => ({ fieldPath: f })) } } : {}),
    ...(startAfter ? { startAt: { before: false, values: startAfter.map((v, i) => (orderBy[i]?.[0] === '__name__' ? { referenceValue: docName(env, v) } : encodeValue(v))) } } : {}),
    limit,
  };
  const out = await call(env, 'POST', `${root(env)}:runQuery`, { structuredQuery });
  return (out || []).filter(r => r.document).map(r => ({ id: r.document.name.split('/').pop(), ...decodeFields(r.document.fields || {}) }));
}

export async function adminDelete(env, path) {
  return call(env, 'DELETE', `${root(env)}/${path}`);
}

// Actualiza varios documentos existentes en lotes (un solo pedido por cada 400). updates: [{ path, data }]
export async function adminUpdateMany(env, updates) {
  for (let i = 0; i < updates.length; i += 400) {
    await call(env, 'POST', `${root(env)}:commit`, {
      writes: updates.slice(i, i + 400).map(({ path, data }) => ({
        update: { name: docName(env, path), fields: encodeFields(data) },
        updateMask: { fieldPaths: Object.keys(data) },
        currentDocument: { exists: true },
      })),
    });
  }
}

// Exportación cruda de una colección (y sus homónimas anidadas, ej. events/*/sets) para respaldos.
export async function adminExportRaw(env, collectionId) {
  const res = await fetch(`${root(env)}:runQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken(env)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId, allDescendants: true }] } }),
  });
  if (!res.ok) throw httpError(502, `Firestore ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.arrayBuffer();
}
