// WhatsApp (plataforma de Meta, Cloud API): entrega de fotos y avisos de compra.
// Hasta que Lauti cargue las credenciales todo esto queda apagado solo (configured() = false) y no se manda nada.
//   Secretos del Worker:  WA_TOKEN (token permanente del usuario de sistema), WA_PHONE_ID (id del número),
//                         WA_APP_SECRET (firma de los avisos de Meta), WA_VERIFY_TOKEN (lo inventamos nosotros, para el alta del webhook)
//   GET  /wa/webhook   alta del webhook en Meta (devuelve hub.challenge)
//   POST /wa/webhook   mensajes que nos escriben: "Quiero mis fotos · pedido {id}.{código}" -> les mandamos las fotos
//   POST /orders/{id}/wa  (comprador o llave del pedido) -> { url } link de WhatsApp con el mensaje ya escrito
//
// Plantillas (las aprueba Meta; textos en tools/whatsapp-meta.md):
//   qmf_fotos_listas      (utilidad)   {{1}} evento            botón URL: https://ver.quieromisfotos.com.ar/p/{{1}}
//   qmf_compra_pendiente  (marketing)  {{1}} fotos, {{2}} evento  botón URL: https://ver.quieromisfotos.com.ar/p/{{1}}
import { adminGet, adminUpdate } from './admin.js';
import { signToken, verifyToken } from './tokens.js';
import { requireUser } from './firebase.js';
import { json, httpError, apiUrl } from './http.js';

const GRAPH = 'https://graph.facebook.com/v21.0';
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const MAX_DOCS = 10; // más fotos que esto: se manda el link de descarga (cada foto es un mensaje)
export const configured = env => !!(env.WA_TOKEN && env.WA_PHONE_ID);

// Número argentino en formato internacional de WhatsApp (549 + área + número), solo dígitos. '' si no parece válido.
export function waDigits(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  if (d.length === 12 && !d.startsWith('54')) { const k = [2, 3, 4].find(n => d.slice(n, n + 2) === '15'); if (k) d = d.slice(0, k) + d.slice(k + 2); }
  if (d.length === 10) d = `549${d}`;
  else if (d.startsWith('54') && !d.startsWith('549') && d.length === 12) d = `549${d.slice(2)}`;
  return /^\d{11,15}$/.test(d) ? d : '';
}

async function send(env, to, payload) {
  if (!configured(env)) return null;
  const res = await fetch(`${GRAPH}/${env.WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { console.error('whatsapp', res.status, JSON.stringify(data).slice(0, 300)); throw new Error(data?.error?.message || `WhatsApp ${res.status}`); }
  return data;
}
export const sendText = (env, to, body) => send(env, to, { type: 'text', text: { body, preview_url: true } });
const sendDocument = (env, to, link, filename) => send(env, to, { type: 'document', document: { link, filename } });
// Plantilla con parámetros en el cuerpo y, opcional, el sufijo del botón de link.
export const sendTemplate = (env, to, name, params, urlSuffix) => send(env, to, {
  type: 'template',
  template: {
    name, language: { code: env.WA_LANG || 'es_AR' },
    components: [
      ...(params.length ? [{ type: 'body', parameters: params.map(text => ({ type: 'text', text: String(text).slice(0, 60) })) }] : []),
      ...(urlSuffix ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: urlSuffix }] }] : []),
    ],
  },
});

// Código corto del pedido para el link de WhatsApp y del botón (ver.quieromisfotos.com.ar/p/{id}.{código}):
// prueba que quien lo manda recibió el link del pedido (sin él no se pueden pedir las fotos de otro).
export async function waCode(env, orderId) {
  const t = await signToken({ typ: 'wa', o: orderId }, env.UPLOAD_SECRET);
  return t.split('.')[1].replace(/[^A-Za-z0-9]/g, '').slice(0, 10);
}
async function checkCode(env, orderId, code) {
  return ID_RE.test(orderId) && typeof code === 'string' && code.length >= 8 && (await waCode(env, orderId)) === code;
}
export const orderShortSuffix = async (env, orderId) => `${orderId}.${await waCode(env, orderId)}`;

// ver.quieromisfotos.com.ar/p/{id}.{código} -> la página del pedido (con la llave, sirve también sin cuenta).
export async function orderShortRedirect(env, suffix) {
  const [id, code] = String(suffix || '').split('.');
  const site = (env.SITE_URL || 'https://quieromisfotos.com.ar/').replace(/\/?$/, '/');
  if (!(await checkCode(env, id, code))) return Response.redirect(site, 302);
  const k = await signToken({ typ: 'ord', o: id }, env.UPLOAD_SECRET);
  return new Response(null, { status: 302, headers: { Location: `${site}#/pedido/${id}?k=${k}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

// POST /orders/{id}/wa  {k?} -> link a nuestro WhatsApp con el pedido ya escrito (botón "Recibir por WhatsApp").
export async function orderWaLink(req, env, orderId) {
  if (!ID_RE.test(orderId)) throw httpError(400, 'Pedido inválido');
  const st = await adminGet(env, 'settings/platform');
  const number = waDigits(st?.waBotNumber);
  if (!number || !configured(env)) throw httpError(404, 'WhatsApp todavía no está disponible');
  const { k } = await req.json().catch(() => ({}));
  const t = k ? await verifyToken(k, env.UPLOAD_SECRET, 'ord') : null;
  if (!(t && t.o === orderId)) {
    const c = await requireUser(req, env);
    const o = await adminGet(env, `orders/${orderId}`);
    if (!o || o.buyerUid !== c.sub) throw httpError(404, 'Pedido no encontrado');
  }
  const text = `¡Hola! Quiero recibir mis fotos 📸 (pedido ${await orderShortSuffix(env, orderId)})`;
  return json({ url: `https://wa.me/${number}?text=${encodeURIComponent(text)}` });
}

// ---------------------------------------------------------------- webhook
export function waVerify(env, url) {
  const q = url.searchParams;
  if (q.get('hub.mode') === 'subscribe' && env.WA_VERIFY_TOKEN && q.get('hub.verify_token') === env.WA_VERIFY_TOKEN) {
    return new Response(q.get('hub.challenge') || '', { status: 200 });
  }
  return new Response('Forbidden', { status: 403 });
}

async function validSignature(env, raw, header) {
  if (!env.WA_APP_SECRET || !header?.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.WA_APP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const hex = [...sig].map(b => b.toString(16).padStart(2, '0')).join('');
  const got = header.slice(7);
  if (got.length !== hex.length) return false;
  let r = 0;
  for (let i = 0; i < hex.length; i++) r |= hex.charCodeAt(i) ^ got.charCodeAt(i);
  return r === 0;
}

export async function waWebhook(req, env, ctx) {
  const raw = await req.text();
  if (!(await validSignature(env, raw, req.headers.get('X-Hub-Signature-256')))) return new Response('Forbidden', { status: 403 });
  let body;
  try { body = JSON.parse(raw); } catch { return new Response('ok'); }
  const msgs = (body.entry || []).flatMap(e => (e.changes || []).flatMap(c => c.value?.messages || []));
  // Meta pide responder rápido: lo pesado sigue en segundo plano.
  ctx.waitUntil(Promise.all(msgs.slice(0, 5).map(m => handleMessage(env, m).catch(e => console.error('wa mensaje', e)))));
  return new Response('ok');
}

async function handleMessage(env, m) {
  const from = waDigits(m.from);
  if (!from) return;
  const text = m.type === 'text' ? String(m.text?.body || '') : m.type === 'button' ? String(m.button?.text || '') : '';
  const match = /pedido\s+([A-Za-z0-9_-]{6,40})\.([A-Za-z0-9]{8,12})/i.exec(text);
  if (!match) {
    return sendText(env, from, '¡Hola! 👋 Soy el asistente de Quiero Mis Fotos. Para recibir tus fotos por acá, tocá "Recibir por WhatsApp" en la página de tu compra. Si tenés otra consulta, escribinos y te respondemos a la brevedad.');
  }
  const [, orderId, code] = match;
  if (!(await checkCode(env, orderId, code))) return sendText(env, from, 'No encontramos ese pedido 🤔 Volvé a tocar "Recibir por WhatsApp" desde la página de tu compra.');
  const order = await adminGet(env, `orders/${orderId}`);
  if (!order) return sendText(env, from, 'No encontramos ese pedido 🤔');
  // Desde ahora lo podemos avisar por acá (nos escribió él).
  await adminUpdate(env, `orderPrivate/${orderId}`, { waFrom: from, waOptIn: true, waAt: new Date() }).catch(() => {});
  const link = `${(env.SHARE_URL || 'https://ver.quieromisfotos.com.ar').replace(/\/$/, '')}/p/${await orderShortSuffix(env, orderId)}`;
  if (order.status !== 'approved') {
    return sendText(env, from, `Tu compra de ${order.eventName || 'tu evento'} todavía no figura pagada. Apenas se acredite te mandamos las fotos por acá. Si no terminaste de pagar, podés hacerlo desde este link:\n${link}`);
  }
  const items = order.items || [];
  if (items.length > MAX_DOCS) {
    return sendText(env, from, `✅ ¡Listo! Tus ${items.length} fotos de ${order.eventName || 'tu evento'} en alta calidad, ${order.deliverLogo ? 'con el logo del fotógrafo' : 'sin marca de agua'}:\n${link}\n\nDesde ahí las descargás todas.`);
  }
  await sendText(env, from, `✅ ¡Acá van tus ${items.length === 1 ? 'foto' : `${items.length} fotos`} de ${order.eventName || 'tu evento'}! Van como archivo, en calidad original 📸`);
  const api = apiUrl(env, { url: env.API_URL || 'https://api.quieromisfotos.com.ar' });
  const exp = Math.floor(Date.now() / 1000) + 30 * 60;
  for (const [i, it] of items.entries()) {
    const t = await signToken({ typ: 'dl', o: orderId, e: order.eventId, u: order.photographerUid, p: it.photoId, n: i + 1, exp }, env.UPLOAD_SECRET);
    const name = (String(it.fileName || '').replace(/[^\w.\- ]+/g, '').replace(/\.[a-z0-9]{2,4}$/i, '') || `quieromisfotos-${String(i + 1).padStart(2, '0')}`) + '.jpg';
    await sendDocument(env, from, `${api}/dl/${t}`, name);
  }
  await sendText(env, from, `También las tenés acá, para descargarlas cuando quieras:\n${link}`);
}

// ---------------------------------------------------------------- avisos que mandamos nosotros (plantillas)
// Pago acreditado: si el comprador dejó su WhatsApp y aceptó recibir avisos.
export async function waOrderReady(env, orderId, order, priv) {
  const to = priv?.waOptIn ? waDigits(priv.buyerPhone || priv.waFrom) : '';
  if (!to || !configured(env)) return false;
  await sendTemplate(env, to, env.WA_TPL_READY || 'qmf_fotos_listas', [order.eventName || 'tu evento'], await orderShortSuffix(env, orderId));
  return true;
}
// Compra sin terminar.
export async function waOrderPending(env, orderId, order, priv) {
  const to = priv?.waOptIn ? waDigits(priv.buyerPhone || priv.waFrom) : '';
  if (!to || !configured(env)) return false;
  const n = order.count || (order.items || []).length;
  await sendTemplate(env, to, env.WA_TPL_PENDING || 'qmf_compra_pendiente', [String(n), order.eventName || 'tu evento'], await orderShortSuffix(env, orderId));
  return true;
}
