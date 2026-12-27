// Compras: checkout (preferencia de MP con comisión), aviso de pago (webhook), sincronización y descargas.
import { isGuest } from './guests.js';
import { computeTotals, splitPhotos } from '../../js/pricing.js';
import { adminGet, adminGetMany, adminSet, adminUpdate, adminQuery, adminCommit } from './admin.js';
import { requireUser, isSuperadmin } from './firebase.js';
import { sellerToken, mpFetch, siteUrl } from './mp.js';
import { signToken, verifyToken } from './tokens.js';
import { json, httpError, apiUrl } from './http.js';
import { extensionWebhook } from './extensions.js';
import { feePercentFor, mpPercentFor, bibFeeFor } from './plans.js';
import { subscriptionWebhook } from './subscriptions.js';
import { waDigits } from './whatsapp.js';
import { addAlert } from './alerts.js';
import { createTransferOrder, syncTransferOrder } from './transfers.js';
import { sendMail, mailLayout } from './mail.js';
import { setAvailableUntil, downloadUntil, commitOrderUpdate, orderKey, orderLinkUrl } from './order-core.js';
import { esc } from '../../js/text-core.js';
import { overLimit, clientIp } from './ratelimit.js';

const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const MAX_ITEMS = 300;
const LINK_TTL = 15 * 60;

const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 20);

// Foto que no se vende: oculta por el fotógrafo. En un álbum privado todas van ocultas (hidden) y la que sacó él lleva off.
const offSale = p => (p.priv ? !!p.off : !!p.hidden);

// ------------------------------------------------------------------ POST /checkout
export async function checkout(req, env) {
  const claims = await requireUser(req, env);
  // Contra pedidos basura: por cuenta (también invitado) y por conexión (generoso: en un evento muchos comparten la IP del celular).
  if (await overLimit(`checkout/u/${claims.sub}`, 20, 3600) || await overLimit(`checkout/ip/${clientIp(req)}`, 150, 3600)) {
    throw httpError(429, 'Hiciste muchos intentos de pago seguidos. Esperá unos minutos y probá de nuevo.');
  }
  // Invitado (sin cuenta): paga con Mercado Pago o por transferencia; vuelve al pedido con el link con llave (k).
  const guest = isGuest(claims);
  const { eventId, photographerUid, photoIds, method, contact, src } = await req.json().catch(() => ({}));
  const source = ['whatsapp', 'instagram', 'facebook', 'google', 'link', 'sitio', 'directo'].includes(src) ? src : (src ? 'otro' : '');
  // Dónde mandarle las fotos (y avisarle si no termina de pagar): mail y/o WhatsApp, lo elige el comprador en el carrito.
  const cEmail = String(contact?.email || '').trim().toLowerCase().slice(0, 120);
  const contactEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cEmail) ? cEmail : '';
  const contactWa = waDigits(contact?.whatsapp);
  const waOptIn = !!(contactWa && contact?.waOk);
  const ids = [...new Set(Array.isArray(photoIds) ? photoIds : [])];
  if (!ID_RE.test(eventId || '') || !ID_RE.test(photographerUid || '') || !ids.length || ids.length > MAX_ITEMS || !ids.every(i => ID_RE.test(i))) {
    throw httpError(400, 'Pedido inválido');
  }

  const [ev, set, ph, settings] = await adminGetMany(env, [
    `events/${eventId}`, `events/${eventId}/sets/${photographerUid}`, `users/${photographerUid}`, 'settings/platform',
  ]);
  if (!ev || !(ev.photographerUids || []).includes(photographerUid)) throw httpError(404, 'El evento no está disponible');
  // Álbum privado con venta: solo con el permiso que deja la clave del álbum (privGrants, 30 días).
  if (ev.status === 'private') {
    const g = await adminGet(env, `privGrants/${claims.sub}_${eventId}`).catch(() => null);
    if (!(g?.exp?.getTime?.() > Date.now())) throw httpError(403, 'Volvé a entrar al álbum con su link y la clave.');
  } else if (ev.status !== 'published') throw httpError(404, 'El evento no está disponible');
  if (ev.demo) throw httpError(409, 'Es un evento de ejemplo: no se puede comprar');
  if (!set || !(set.price > 0)) throw httpError(409, 'Este fotógrafo todavía no definió precios');
  const until = setAvailableUntil(set);
  if (set.originalsDeleted || (until && until < Date.now())) throw httpError(409, 'Las fotos de este evento ya no están disponibles para compra');
  if (!ph || ph.status !== 'approved' || !ph.mpConnected) throw httpError(409, 'El fotógrafo todavía no puede recibir pagos');

  const photos = await adminGetMany(env, ids.map(id => `photos/${id}`));
  const bad = photos.findIndex(p => !p || p.eventId !== eventId || p.photographerUid !== photographerUid || offSale(p) || p.originalDeleted);
  if (bad >= 0) throw httpError(409, 'Alguna foto del carrito ya no está disponible. Quitala y probá de nuevo.');

  // Por transferencia no hay comisión de Mercado Pago: la tasa de servicio es solo la de la plataforma.
  const t = computeTotals({ ...splitPhotos(photos, set.price), price: set.price, packs: set.packs, feeMode: set.feeMode, feePercent: feePercentFor(ph, settings) + bibFeeFor(set, settings),
    mpPercent: method === 'transfer' ? 0 : mpPercentFor(ph, settings) });
  if (method === 'transfer') {
    const r = await createTransferOrder(env, { claims, ev, set, ph, settings, photos, t, ids, photographerUid, eventId, orderId: newId(),
      guest, source, buyerEmail: claims.email || contactEmail, buyerPhone: contactWa || claims.phone_number || '', waOptIn });
    return json({ ...r, k: await orderKey(env, r.orderId) });
  }
  // Mismo comprador, mismas fotos y mismo total con un pago todavía abierto: se reusa (evita pagar dos veces lo mismo).
  const key = [...ids].sort().join(',');
  const open = (await adminQuery(env, 'orders', { filters: [['buyerUid', '==', claims.sub], ['status', '==', 'pending']], limit: 30 }))
    .find(o => o.photographerUid === photographerUid && o.eventId === eventId && o.total === t.total && o.mpPreferenceId
      && (o.items || []).map(i => i.photoId).sort().join(',') === key
      && Date.now() - (o.mpPreferenceAt?.getTime?.() || o.createdAt?.getTime?.() || 0) < PREF_TTL - 10 * 60_000);
  if (open) {
    const pref = await mpFetch(await sellerToken(env, photographerUid), `/checkout/preferences/${open.mpPreferenceId}`);
    return json({ orderId: open.id, initPoint: pref.init_point, reused: true, k: await orderKey(env, open.id) });
  }
  const orderId = newId();
  const order = {
    // Sin nombre ni email del comprador: el fotógrafo lee el pedido. Esos datos van a orderPrivate (superadmin y comprador).
    buyerUid: claims.sub,
    photographerUid, photographerName: ph.displayName || '', eventId, eventName: ev.name || '', eventDate: ev.date || '',
    items: photos.map(p => ({ photoId: p.id, thumbUrl: p.thumbUrl || '', fileName: p.fileName || '', uploadedBy: p.uploadedBy || photographerUid })),
    count: ids.length, lines: t.lines, subtotal: t.subtotal, serviceFee: t.serviceFee, platformFee: t.platformFee,
    total: t.total, feeMode: t.feeMode, status: 'pending', createdAt: new Date(), ...(guest ? { buyerGuest: true } : {}), ...(source ? { src: source } : {}),
    ...(set.deliverLogo?.key ? { deliverLogo: true } : {}), // las fotos llevan el logo del fotógrafo (mail y página del pedido)
  };
  await adminSet(env, `orders/${orderId}`, order, { mustNotExist: true });
  const buyerEmail = claims.email || contactEmail;
  const buyerPhone = contactWa || claims.phone_number || '';
  await adminSet(env, `orderPrivate/${orderId}`, { buyerUid: claims.sub, buyerEmail, ...(buyerPhone ? { buyerPhone } : {}), ...(waOptIn ? { waOptIn: true } : {}), buyerName: claims.name || '', createdAt: order.createdAt });

  const pref = await createPreference(req, env, orderId, order, buyerEmail, 0);
  // k: llave del pedido, para que el comprador (también sin cuenta) guarde el link y vuelva desde cualquier navegador.
  return json({ orderId, initPoint: pref.init_point, k: await orderKey(env, orderId) });
}

const PREF_TTL = 2 * 3600_000;

// Preferencia de pago de MP (cuenta del fotógrafo, con la comisión de la plataforma). Vence a las 2 horas.
async function createPreference(req, env, orderId, order, buyerEmail, attempt) {
  const api = apiUrl(env, req);
  // Si se compró desde el sitio de prueba, MP vuelve ahí.
  const fromStaging = req.headers.get('Origin') === 'https://prueba.quieromisfotos.com.ar';
  const back = `${fromStaging ? 'https://prueba.quieromisfotos.com.ar/' : siteUrl(env)}#/pedido/${orderId}${order.buyerGuest ? `?k=${await orderKey(env, orderId)}` : ''}`;
  const items = [{ id: orderId, title: `Fotos — ${order.eventName}`.slice(0, 250), description: `${order.count} foto(s) digitales`, quantity: 1, unit_price: order.subtotal, currency_id: 'ARS', category_id: 'art' }];
  if (order.serviceFee) items.push({ id: 'servicio', title: 'Tasa de servicio', quantity: 1, unit_price: order.serviceFee, currency_id: 'ARS' });
  const pref = await mpFetch(await sellerToken(env, order.photographerUid), '/checkout/preferences', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': attempt ? `${orderId}-${attempt}` : orderId },
    body: JSON.stringify({
      items,
      // MP_TEST_NO_FEE: solo para pruebas, cuando la app de MP es de una cuenta real y el vendedor es de prueba
      // (MP no permite mezclar). La comisión igual queda registrada en el pedido.
      ...(env.MP_TEST_NO_FEE === '1' ? {} : { marketplace_fee: order.platformFee }),
      external_reference: orderId,
      notification_url: `${api}/mp/webhook?o=${orderId}`,
      back_urls: { success: back, failure: back, pending: back },
      auto_return: 'approved',
      // Sin modo binario: se puede pagar en efectivo (Rapipago / Pago Fácil). El pedido queda pendiente hasta que MP
      // acredita el pago (lo avisa el webhook) y el comprador vuelve con el link guardado (recent-orders.js) o el mail.
      binary_mode: false,
      // En modo prueba no se manda el email: si es de una cuenta real, MP rechaza el pago por mezclar cuentas de prueba y reales.
      ...(env.MP_TEST_MODE === '1' || !buyerEmail ? {} : { payer: { email: buyerEmail } }),
      statement_descriptor: 'QUIEROMISFOTOS',
      metadata: { order_id: orderId },
      expires: true,
      expiration_date_to: new Date(Date.now() + PREF_TTL).toISOString(),
    }),
  });
  await adminUpdate(env, `orders/${orderId}`, { mpPreferenceId: pref.id, mpPreferenceAt: new Date(), mpPreferenceAttempt: attempt });
  return pref;
}

// ------------------------------------------------------------------ pago -> orden (idempotente)
const STATUS = { approved: 'approved', authorized: 'pending', pending: 'pending', in_process: 'pending', in_mediation: 'pending',
  rejected: 'rejected', cancelled: 'rejected', refunded: 'refunded', charged_back: 'refunded' };

async function applyPayment(env, orderId, order, payment) {
  if (String(payment.external_reference) !== orderId) throw httpError(400, 'El pago no corresponde a este pedido');
  const status = STATUS[payment.status] || 'pending';
  // Ya pagado con otro pago: si este también se aprobó, es un cobro doble (se avisa para devolverlo; no se pisa el pedido).
  if (order.status === 'approved' && order.mpPaymentId && String(payment.id) !== order.mpPaymentId) {
    if (status === 'approved') {
      await addAlert(env, { type: 'pago-duplicado', ref: `${orderId}_${payment.id}`, text: `Cobro duplicado: el pedido ${orderId} (${order.eventName || ''}, ${order.photographerName || ''}) ya estaba pagado con el pago ${order.mpPaymentId} y entró otro pago aprobado ${payment.id} por $${payment.transaction_amount}. Devolverlo desde Mercado Pago (cuenta del fotógrafo).` });
    }
    return order;
  }
  const upd = { mpPaymentId: String(payment.id), mpStatus: payment.status, mpStatusDetail: payment.status_detail || '' };
  // Invitado: el email con el que pagó en Mercado Pago (para crearle la cuenta y guardar su compra).
  if (order.buyerGuest && payment.payer?.email) await adminUpdate(env, `orderPrivate/${orderId}`, { mpPayerEmail: String(payment.payer.email).slice(0, 120) }).catch(() => {});
  // Cuándo libera Mercado Pago este pago (y con él la comisión de la plataforma): lo usa Ingresos del superadmin.
  if (payment.money_release_date) upd.mpReleaseAt = new Date(payment.money_release_date);
  if (status === 'approved') {
    if (Number(payment.transaction_amount) + 1 < order.total) throw httpError(400, 'El monto pagado no coincide');
    if (order.status !== 'approved') {
      const paidAt = payment.date_approved ? new Date(payment.date_approved) : new Date();
      const set = await adminGet(env, `events/${order.eventId}/sets/${order.photographerUid}`).catch(() => null);
      Object.assign(upd, { status: 'approved', paidAt, downloadExpiresAt: new Date(downloadUntil(paidAt.getTime(), set)) });
    }
  } else if (status === 'refunded') {
    upd.status = 'refunded';
  } else if (order.status !== 'approved') {
    upd.status = status; // un pago rechazado no pisa uno aprobado
  }
  return commitOrderUpdate(env, orderId, order, upd);
}

// POST /mp/webhook?o={orderId}  — no se confía en el contenido: se consulta el pago a MP.
export async function webhook(req, env) {
  const url = new URL(req.url);
  const body = await req.json().catch(() => ({}));
  const type = body.type || body.topic || url.searchParams.get('type') || url.searchParams.get('topic');
  const paymentId = body.data?.id || url.searchParams.get('data.id') || (type === 'payment' ? url.searchParams.get('id') : null);
  const orderId = url.searchParams.get('o');
  if (type === 'payment' && url.searchParams.get('x')) return extensionWebhook(env, url.searchParams.get('x'), paymentId);
  // Suscripciones (configurado en la app de MP → Webhooks → "Planes y suscripciones").
  if (type === 'subscription_preapproval') return subscriptionWebhook(env, body.data?.id || url.searchParams.get('data.id'));
  if (type === 'subscription_authorized_payment') {
    const ap = await mpFetch(env.MP_ACCESS_TOKEN, `/authorized_payments/${encodeURIComponent(body.data?.id || url.searchParams.get('data.id'))}`).catch(() => null);
    return subscriptionWebhook(env, ap?.preapproval_id);
  }
  if (type !== 'payment' || !paymentId || !ID_RE.test(orderId || '')) return json({ ok: true, ignored: true });
  const order = await adminGet(env, `orders/${orderId}`);
  if (!order) return json({ ok: true, ignored: true });
  let token;
  try { token = await sellerToken(env, order.photographerUid); }
  catch (e) {
    // El fotógrafo desvinculó MP: el pago existe pero no lo podemos consultar. Queda para revisar a mano.
    await addAlert(env, { type: 'pago-sin-token', ref: orderId, text: `Aviso de pago ${paymentId} del pedido ${orderId} (${order.photographerName || order.photographerUid}, ${order.eventName || ''}): el fotógrafo no tiene Mercado Pago vinculado. Revisar el pago y aprobar el pedido a mano.` });
    return json({ ok: true, alert: true });
  }
  const payment = await mpFetch(token, `/v1/payments/${encodeURIComponent(paymentId)}`);
  await applyPayment(env, orderId, order, payment);
  return json({ ok: true });
}

// POST /orders/{id}/sync  (Bearer comprador) — al volver de MP, por si el webhook todavía no llegó.
export async function syncOrder(req, env, orderId) {
  const claims = await requireUser(req, env);
  const order = await adminGet(env, `orders/${orderId}`);
  if (!order || order.buyerUid !== claims.sub) throw httpError(404, 'Pedido no encontrado');
  if (order.status === 'approved') return json({ status: order.status });
  if (order.payMethod === 'transfer') return json({ status: (await syncTransferOrder(env, { ...order, id: orderId })).status });
  const { paymentId } = await req.json().catch(() => ({}));
  return json({ status: (await syncMpPayment(env, orderId, order, paymentId)).status });
}

async function syncMpPayment(env, orderId, order, paymentId) {
  const token = await sellerToken(env, order.photographerUid);
  let payment = null;
  if (paymentId && /^\d{5,20}$/.test(String(paymentId))) {
    payment = await mpFetch(token, `/v1/payments/${paymentId}`).catch(() => null);
  }
  if (!payment) {
    const r = await mpFetch(token, `/v1/payments/search?external_reference=${orderId}&sort=date_created&criteria=desc`);
    payment = r.results?.[0] || null;
  }
  if (!payment) return order;
  return applyPayment(env, orderId, order, payment);
}

// POST /orders/{id}/checkout  (Bearer comprador) — reintentar el pago de un pedido pendiente/rechazado.
export async function retryCheckout(req, env, orderId) {
  // Con la llave del pedido (link del recordatorio o de Mercado Pago) se puede retomar sin cuenta y desde otro navegador.
  const { k } = await req.clone().json().catch(() => ({}));
  const byKey = k ? await verifyToken(k, env.UPLOAD_SECRET, 'ord') : null;
  const order = await adminGet(env, `orders/${orderId}`);
  let claims = {};
  if (!(byKey && byKey.o === orderId)) {
    claims = await requireUser(req, env);
    if (!order || order.buyerUid !== claims.sub) throw httpError(404, 'Pedido no encontrado');
  }
  if (!order) throw httpError(404, 'Pedido no encontrado');
  if (order.status === 'approved') throw httpError(409, 'Este pedido ya está pagado');
  if (!order.mpPreferenceId) throw httpError(409, 'No se puede reintentar este pedido');
  const age = Date.now() - (order.mpPreferenceAt?.getTime?.() || order.createdAt?.getTime?.() || 0);
  if (age < PREF_TTL - 10 * 60_000) {
    const pref = await mpFetch(await sellerToken(env, order.photographerUid), `/checkout/preferences/${order.mpPreferenceId}`);
    return json({ initPoint: pref.init_point });
  }
  // La preferencia venció: se arma otra (si las fotos se siguen vendiendo), con el mismo pedido y el mismo total.
  const [set, ph, ...photos] = await adminGetMany(env, [`events/${order.eventId}/sets/${order.photographerUid}`, `users/${order.photographerUid}`, ...(order.items || []).map(i => `photos/${i.photoId}`)]);
  const until = setAvailableUntil(set);
  if (!set || set.originalsDeleted || (until && until < Date.now())) throw httpError(409, 'Las fotos de este evento ya no están disponibles para compra');
  if (!ph?.mpConnected) throw httpError(409, 'El fotógrafo todavía no puede recibir pagos');
  if (photos.some(p => !p || offSale(p) || p.originalDeleted)) throw httpError(409, 'Alguna foto de este pedido ya no está disponible. Armá el carrito de nuevo.');
  const priv = await adminGet(env, `orderPrivate/${orderId}`).catch(() => null);
  const pref = await createPreference(req, env, orderId, order, claims.email || priv?.buyerEmail || '', (order.mpPreferenceAttempt || 0) + 1);
  if (order.status === 'rejected') await adminUpdate(env, `orders/${orderId}`, { status: 'pending' });
  return json({ initPoint: pref.init_point });
}

// ------------------------------------------------------------------ descargas
// POST /orders/{id}/downloads  (Bearer comprador) -> links firmados de 15 minutos
export async function downloadLinks(req, env, orderId) {
  const claims = await requireUser(req, env);
  const order = await adminGet(env, `orders/${orderId}`);
  // El comprador, y para revisar la calidad de lo que se entrega, el fotógrafo del pedido y el superadmin.
  const reviewer = order && (order.photographerUid === claims.sub || isSuperadmin(claims));
  if (!order || (order.buyerUid !== claims.sub && !reviewer)) throw httpError(404, 'Pedido no encontrado');
  return json(await linksFor(req, env, orderId, order));
}

async function linksFor(req, env, orderId, order) {
  if (order.status !== 'approved') throw httpError(409, 'El pedido todavía no está pagado');
  if (order.downloadExpiresAt && order.downloadExpiresAt.getTime() < Date.now()) {
    // Si el fotógrafo extendió el álbum después de la compra, el plazo se corre con él.
    const set = await adminGet(env, `events/${order.eventId}/sets/${order.photographerUid}`).catch(() => null);
    const until = downloadUntil(order.paidAt?.getTime?.() || 0, set);
    if (until < Date.now()) throw httpError(410, 'El plazo de descarga venció');
    await adminUpdate(env, `orders/${orderId}`, { downloadExpiresAt: new Date(until) }).catch(() => {});
  }
  const api = apiUrl(env, req);
  const exp = Math.floor(Date.now() / 1000) + LINK_TTL;
  const links = await Promise.all(order.items.map(async (it, i) => ({
    photoId: it.photoId,
    url: `${api}/dl/${await signToken({ typ: 'dl', o: orderId, e: order.eventId, u: order.photographerUid, p: it.photoId, n: i + 1, exp }, env.UPLOAD_SECRET)}`,
  })));
  return { links, exp };
}

// ------------------------------------------------------------------ pedido con llave (sin cuenta)

// POST /orders/{id}/guest {k, paymentId?, links?}: estado del pedido (consulta el pago si sigue pendiente) y, si se pide,
// los links de descarga. Solo datos del pedido que ya ve el comprador.
export async function guestOrder(req, env, orderId) {
  const { k, paymentId, links } = await req.json().catch(() => ({}));
  const t = await verifyToken(k, env.UPLOAD_SECRET, 'ord');
  if (!t || t.o !== orderId) throw httpError(404, 'Pedido no encontrado');
  let order = await adminGet(env, `orders/${orderId}`);
  if (!order) throw httpError(404, 'Pedido no encontrado');
  if (order.status === 'pending' && order.payMethod !== 'transfer') order = await syncMpPayment(env, orderId, order, paymentId).catch(() => order);
  const iso = d => d?.toISOString?.() || null;
  const pick = ['status', 'payMethod', 'eventId', 'eventName', 'eventDate', 'photographerUid', 'photographerName', 'items', 'count', 'lines', 'subtotal', 'serviceFee', 'total', 'transferAmount', 'transferAlias', 'transferHolder', 'buyerGuest', 'deliverLogo'];
  const o = { id: orderId, ...Object.fromEntries(pick.filter(f => order[f] !== undefined).map(f => [f, order[f]])),
    createdAt: iso(order.createdAt), paidAt: iso(order.paidAt), downloadExpiresAt: iso(order.downloadExpiresAt), transferExpiresAt: iso(order.transferExpiresAt) };
  const priv = order.buyerGuest ? await adminGet(env, `orderPrivate/${orderId}`).catch(() => null) : null;
  return json({ order: o, payerEmail: priv?.mpPayerEmail || '', ...(links && order.status === 'approved' ? await linksFor(req, env, orderId, order) : {}) });
}

// POST /orders/recover {email} (público): "Pagué y no veo mis fotos". Busca las compras con ese mail (el de la cuenta
// o el que usó en Mercado Pago) y le manda por mail los links para abrirlas sin cuenta. Nunca dice si hay o no compras
// (no revela nada a quien no tiene acceso a ese mail). Una vez cada 10 minutos por mail.
export async function recoverOrders(req, env) {
  const { email: raw } = await req.json().catch(() => ({}));
  const email = String(raw || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 120) throw httpError(400, 'Revisá el mail');
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email)))].map(x => x.toString(16).padStart(2, '0')).join('');
  const key = `recoverRequests/${h.slice(0, 40)}`;
  const last = await adminGet(env, key).catch(() => null);
  if (last?.at && Date.now() - new Date(last.at).getTime() < 10 * 60_000) return json({ ok: true });
  await adminSet(env, key, { at: new Date() });
  const [a, b] = await Promise.all([
    adminQuery(env, 'orderPrivate', { filters: [['mpPayerEmail', '==', email]], limit: 30 }).catch(() => []),
    adminQuery(env, 'orderPrivate', { filters: [['buyerEmail', '==', email]], limit: 30 }).catch(() => []),
  ]);
  const ids = [...new Set([...a, ...b].map(x => x.id))];
  const orders = (await Promise.all(ids.map(id => adminGet(env, `orders/${id}`).then(o => (o ? { id, ...o } : null)).catch(() => null))))
    .filter(o => o && ['approved', 'pending'].includes(o.status))
    .sort((x, y) => (y.createdAt?.getTime?.() || 0) - (x.createdAt?.getTime?.() || 0)).slice(0, 10);
  if (!orders.length) return json({ ok: true });
  const rows = await Promise.all(orders.map(async o => [
    `${esc(o.eventName || 'Fotos')} · ${o.count || 0} foto${o.count === 1 ? '' : 's'}${o.status === 'pending' ? ' (pago pendiente)' : ''}`,
    `<a href="${await orderLinkUrl(env, o.id)}">Abrir mi compra</a>`]));
  await sendMail(env, {
    to: email,
    subject: '🧾 Tus compras en Quiero Mis Fotos',
    html: mailLayout({
      title: 'Tus compras',
      intro: 'Nos pediste los links de tus compras. Abrí cada una desde acá: funcionan en cualquier celular o computadora, sin cuenta.',
      rows,
      foot: 'Si no lo pediste vos, podés ignorar este mail.',
    }),
  }).catch(() => {});
  return json({ ok: true });
}

// POST /orders/{id}/link (superadmin o el fotógrafo del pedido): link con llave para mandarle al comprador.
export async function orderLink(req, env, orderId) {
  const claims = await requireUser(req, env);
  const order = await adminGet(env, `orders/${orderId}`);
  const ok = order && (order.photographerUid === claims.sub || isSuperadmin(claims));
  if (!ok) throw httpError(404, 'Pedido no encontrado');
  return json({ url: await orderLinkUrl(env, orderId) });
}

// POST /review/original/{photoId}  (superadmin o el fotógrafo de la foto) -> link de 15 min al original, para revisar la calidad.
export async function reviewOriginal(req, env, pid) {
  const claims = await requireUser(req, env);
  const p = await adminGet(env, `photos/${pid}`);
  const isSuper = isSuperadmin(claims);
  if (!p || (!isSuper && p.photographerUid !== claims.sub && p.uploadedBy !== claims.sub)) throw httpError(404, 'Foto no encontrada');
  if (p.originalDeleted) throw httpError(410, 'El original ya se borró (el álbum venció)');
  const exp = Math.floor(Date.now() / 1000) + LINK_TTL;
  const token = await signToken({ typ: 'dl', o: `rev${pid}`, e: p.eventId, u: p.photographerUid, p: pid, n: 1, exp }, env.UPLOAD_SECRET);
  return json({ url: `${apiUrl(env, req)}/dl/${token}`, bytes: p.bytes || 0, fileBytes: p.fileBytes || 0, width: p.width, height: p.height });
}

// GET /dl/{token} -> el original, como descarga
export async function download(req, env, token) {
  const t = await verifyToken(token, env.UPLOAD_SECRET, 'dl');
  if (!t || !t.o || t.exp < Date.now() / 1000) throw httpError(401, 'El link de descarga venció. Volvé a tu pedido para generar uno nuevo.');
  const obj = await env.PRIVATE.get(`e/${t.e}/${t.u}/${t.p}`);
  if (!obj) throw httpError(410, 'El original ya no está disponible');
  const type = obj.httpMetadata?.contentType || 'image/jpeg';
  const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
  const headers = new Headers({
    'Content-Type': type,
    'Content-Disposition': `attachment; filename="${t.f ? t.f.replace(/\.[a-z0-9]{2,4}$/i, '') : `quieromisfotos-${t.o.slice(0, 6)}-${String(t.n).padStart(3, '0')}`}.${ext}"`,
    'Cache-Control': 'private, no-store',
  });
  if (obj.size) headers.set('Content-Length', String(obj.size));
  // Historial de compras: cuántas fotos se bajaron y cuándo fue la última (no corta la descarga si falla).
  if (!/^(dv|rev)/.test(t.o)) await adminCommit(env, [{ inc: `orders/${t.o}`, fields: { downloads: 1 } }, { update: `orders/${t.o}`, data: { lastDownloadAt: new Date() }, mask: ['lastDownloadAt'] }]).catch(() => {});
  return new Response(obj.body, { headers });
}
