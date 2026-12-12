// Botón de arrepentimiento (Res. 424/2020): cualquiera lo puede enviar, sin cuenta. Antes se escribía directo en la base
// desde el navegador y no había forma de frenar el spam; ahora pasa por acá con un límite por persona.
//   POST /cancel  (Bearer opcional) {name, email, orderRef?, reason?} -> { id }
import { verifyIdToken } from './firebase.js';
import { adminSet } from './admin.js';
import { json, httpError } from './http.js';
import { overLimit, clientIp } from './ratelimit.js';

const PER_HOUR = 5;

export async function cancelRequest(req, env) {
  if (await overLimit(`cancel/${clientIp(req)}`, PER_HOUR, 3600)) throw httpError(429, 'Ya enviaste varios pedidos. Si necesitás algo más, escribinos por WhatsApp.');
  const b = await req.json().catch(() => ({}));
  const name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase();
  const orderRef = String(b.orderRef || '').trim(), reason = String(b.reason || '').trim();
  if (name.length < 2 || name.length > 100) throw httpError(400, 'Escribí tu nombre.');
  if (email.length > 120 || !/^[^@ ]+@[^@ ]+[.][^@ ]+$/.test(email)) throw httpError(400, 'Revisá el mail.');
  if (orderRef.length > 40 || reason.length > 1000) throw httpError(400, 'El texto es demasiado largo.');
  // Con cuenta (o invitado): se guarda quién es, para buscar sus compras. Un token inválido no frena el pedido.
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const claims = t ? await verifyIdToken(t, env).catch(() => null) : null;
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  await adminSet(env, `cancelRequests/${id}`, { name, email, orderRef, reason, uid: claims?.sub || '', createdAt: new Date() }, { mustNotExist: true });
  return json({ id });
}
