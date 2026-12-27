// Mail de la compra (worker/src/order-core.js → mailDownloads): a quién va, con qué link y que quede registrado.
// La base y Resend se simulan (fetch falso): se revisa exactamente lo que se mandaría.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mailDownloads } from '../worker/src/order-core.js';
import { verifyToken } from '../worker/src/tokens.js';

const env = { FIREBASE_EMULATOR: '1', FIREBASE_PROJECT_ID: 'demo', RESEND_API_KEY: 'x', UPLOAD_SECRET: 'secreto-de-prueba', SITE_URL: 'https://quieromisfotos.com.ar/' };
const order = { eventName: 'Talleres vs Empalme', photographerName: 'Mateo', count: 3, total: 7500, downloadExpiresAt: new Date('2026-12-10T12:00:00Z') };
let priv, mails, patches;
const enc = o => ({ fields: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { stringValue: v }])) });
beforeEach(() => {
  mails = []; patches = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.startsWith('https://api.resend.com')) { mails.push(JSON.parse(init.body)); return new Response('{"id":"m1"}', { status: 200 }); }
    if (init.method === 'PATCH') { patches.push({ url, body: JSON.parse(init.body) }); return new Response('{}', { status: 200 }); }
    if (url.includes('/orderPrivate/')) return priv ? new Response(JSON.stringify({ name: 'x', ...enc(priv) }), { status: 200 }) : new Response('{}', { status: 404 });
    return new Response('{}', { status: 200 });
  };
});

const linkOf = html => html.match(/href="([^"]+#\/pedido\/[^"]+)"/)[1].replace(/&amp;/g, '&');

test('invitado que dejó su mail en el carrito: le llega el mail con el link que abre sin cuenta', async () => {
  priv = { buyerEmail: 'ana@mail.com' };
  const r = await mailDownloads(env, 'PEDIDO12345', order);
  assert.equal(r.ok, true);
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, ['ana@mail.com']);
  assert.match(mails[0].subject, /Compra confirmada: fotos de Talleres vs Empalme/);
  const link = linkOf(mails[0].html);
  assert.match(link, /^https:\/\/quieromisfotos\.com\.ar\/#\/pedido\/PEDIDO12345\?k=/);
  const k = new URL(link.replace('#/', '')).searchParams.get('k');
  assert.equal((await verifyToken(k, env.UPLOAD_SECRET, 'ord')).o, 'PEDIDO12345'); // la llave abre ESE pedido
  assert.match(mails[0].html, /10 de diciembre de 2026/);                            // hasta cuándo se descargan
  // queda registrado para verlo en Compras
  const reg = patches.find(p => p.url.includes('/orderPrivate/PEDIDO12345'));
  assert.ok(reg && reg.body.fields.mailOk.booleanValue === true && reg.body.fields.mailTo.stringValue === 'ana@mail.com');
});

test('sin mail en el carrito: usa el mail con el que pagó en Mercado Pago', async () => {
  priv = { mpPayerEmail: 'pago@mail.com' };
  await mailDownloads(env, 'PEDIDO12345', order);
  assert.deepEqual(mails[0].to, ['pago@mail.com']);
});

test('sin ningún mail: no manda nada y queda anotado el motivo', async () => {
  priv = { buyerPhone: '5493425551234' };
  const r = await mailDownloads(env, 'PEDIDO12345', order);
  assert.equal(r.ok, false);
  assert.equal(mails.length, 0);
  assert.equal(patches.find(p => p.url.includes('/orderPrivate/')).body.fields.mailError.stringValue, 'sin mail');
});

test('"mandármelo a mí" (superadmin): va a otro mail y no toca el registro del comprador', async () => {
  priv = { buyerEmail: 'ana@mail.com' };
  await mailDownloads(env, 'PEDIDO12345', order, { to: 'yo@mail.com' });
  assert.deepEqual(mails[0].to, ['yo@mail.com']);
  assert.equal(patches.filter(p => p.url.includes('/orderPrivate/')).length, 0);
});

test('fotos con el logo del fotógrafo: el mail lo dice y no promete «sin marca de agua»', async () => {
  priv = { buyerEmail: 'ana@mail.com' };
  await mailDownloads(env, 'PEDIDO12345', { ...order, deliverLogo: true });
  assert.match(mails[0].html, /con el logo del fotógrafo/);
  assert.doesNotMatch(mails[0].html, /sin marca de agua/);
  await mailDownloads(env, 'PEDIDO12345', order);
  assert.match(mails[1].html, /sin marca de agua/);
});
