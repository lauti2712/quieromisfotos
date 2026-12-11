// Cliente de la API (Cloudflare Worker).
import { auth, isReadOnly, readOnlyError } from './fb.js';
const roCheck = () => { if (isReadOnly()) throw readOnlyError(); };

export const API_BASE = location.hostname === 'localhost'
  ? 'http://localhost:8787'
  : 'https://api.quieromisfotos.com.ar';

const sessions = new Map(); // eventId|'' -> { token, exp, publicBase }

// team: uid de la empresa cuando sube un colaborador del plan Empresas (sube al álbum de la empresa).
export async function uploadSession(eventId = null, team = '') {
  roCheck();
  const key = `${eventId || ''}|${team || ''}`;
  const s = sessions.get(key);
  if (s && s.exp - 300 > Date.now() / 1000) return s;
  const idToken = await auth.currentUser.getIdToken();
  const res = await fetch(`${API_BASE}/upload-session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId, ...(team ? { team } : {}) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  sessions.set(key, data);
  return data;
}

export function invalidateSession(eventId = null, team = '') {
  sessions.delete(`${eventId || ''}|${team || ''}`);
}

// PUT con progreso (fetch no informa progreso de subida).
export function putBlob(path, blob, token, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${API_BASE}${path}`);
    xhr.setRequestHeader('X-Upload-Token', token);
    if (blob.type) xhr.setRequestHeader('Content-Type', blob.type);
    xhr.upload.onprogress = e => e.lengthComputable && onProgress?.(e.loaded, e.total);
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* vacío */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(Object.assign(new Error(data.error || `Error ${xhr.status}`), { status: xhr.status }));
    };
    xhr.onerror = () => reject(new Error('Error de red'));
    xhr.send(blob);
  });
}

// POST JSON con el token de subida (registrar o borrar fotos de un álbum).
export async function postWithToken(path, body, token) {
  roCheck();
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'X-Upload-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status });
  return data;
}

export async function apiDelete(path, token) {
  roCheck();
  const res = await fetch(`${API_BASE}${path}`, { method: 'DELETE', headers: { 'X-Upload-Token': token } });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.error || `Error ${res.status}`);
  }
}

// Sube una imagen suelta (avatar, logo o portada). Devuelve { url, key }.
export async function uploadAsset(kind, blob, eventId = null) {
  const s = await uploadSession(eventId);
  return putBlob(`/asset/${kind}`, blob, s.token);
}

export async function deleteAsset(key) {
  const s = await uploadSession(null);
  await apiDelete(`/asset?key=${encodeURIComponent(key)}`, s.token);
}

// POST JSON autenticado con el usuario actual. Devuelve el JSON o lanza Error con el mensaje del servidor.
// En "ver como" solo pasan los pedidos que leen sin cambiar nada (link directo y clave del álbum privado).
const READ_ONLY_OK = /^\/delivery\/[A-Za-z0-9]+\/direct$/;
export async function apiPost(path, body = {}) {
  if (!READ_ONLY_OK.test(path)) roCheck();
  const idToken = await auth.currentUser.getIdToken();
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status });
  return data;
}

// GET autenticado con el usuario actual.
export async function apiGet(path) {
  const idToken = await auth.currentUser.getIdToken();
  const res = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${idToken}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status });
  return data;
}

// Carga el logo del fotógrafo como bitmap (vía la API, que agrega CORS).
export async function loadLogoBitmap(key) {
  const res = await fetch(`${API_BASE}/public/${key}`);
  if (!res.ok) throw new Error('No se pudo cargar el logo');
  return createImageBitmap(await res.blob());
}
