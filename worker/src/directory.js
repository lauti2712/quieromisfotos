// Directorio de fotógrafos (#/fotografos). Antes cada visita leía hasta 500 perfiles completos de la base; ahora el Worker
// arma la lista con los campos que usa la página y la guarda 10 minutos en la caché de Cloudflare.
//   GET /directory  (público) -> { users: [...] }
import { adminQuery } from './admin.js';
import { json } from './http.js';

const TTL = 600;
const FIELDS = ['role', 'displayName', 'slug', 'zone', 'workZones', 'specialties', 'services', 'demo', 'socials', 'avatarUrl', 'plan', 'proUntil'];

export async function directory(req, env, ctx) {
  const ck = new Request('https://qmf-directory.internal/v1');
  const hit = await caches.default.match(ck).catch(() => null);
  if (hit) return new Response(hit.body, hit);
  const rows = await adminQuery(env, 'users', { filters: [['status', '==', 'approved']], limit: 500, select: FIELDS });
  const users = rows.filter(u => u.role === 'photographer').map(u => ({
    uid: u.id, displayName: u.displayName || '', slug: u.slug || '', zone: u.zone || '', workZones: u.workZones || '',
    specialties: u.specialties || [], services: u.services || [], avatarUrl: u.avatarUrl || '',
    ...(u.demo ? { demo: true } : {}), ...(u.socials?.whatsapp ? { socials: { whatsapp: u.socials.whatsapp } } : {}),
    plan: u.plan || 'free', proUntilMs: u.proUntil?.getTime?.() || 0,
  }));
  const res = json({ users });
  res.headers.set('Cache-Control', `public, max-age=${TTL}`);
  ctx.waitUntil(caches.default.put(ck, res.clone()));
  return res;
}
