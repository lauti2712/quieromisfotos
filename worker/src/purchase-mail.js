// Superadmin → Compras: reenviar el mail de una compra pagada al comprador, o mandármelo a mí para ver cómo llega.
//   POST /admin/orders/{id}/mail  Bearer superadmin  {toMe?: true} -> { ok, to }
import { requireUser, isSuperadmin, SUPER_EMAIL } from './firebase.js';
import { adminGet } from './admin.js';
import { mailDownloads } from './order-core.js';
import { json, httpError } from './http.js';

const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;

export async function resendPurchaseMail(req, env, orderId) {
  const c = await requireUser(req, env);
  if (!isSuperadmin(c)) throw httpError(403, 'Solo superadmin');
  if (!ID_RE.test(orderId)) throw httpError(400, 'Pedido inválido');
  const { toMe } = await req.json().catch(() => ({}));
  const order = await adminGet(env, `orders/${orderId}`);
  if (!order) throw httpError(404, 'Pedido no encontrado');
  if (order.status !== 'approved') throw httpError(409, 'El pedido no está pagado');
  const r = await mailDownloads(env, orderId, order, toMe ? { to: c.email || SUPER_EMAIL } : { resend: true });
  if (!r.ok) throw httpError(409, r.error || 'No se pudo enviar el mail');
  return json(r);
}
