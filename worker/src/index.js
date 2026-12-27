// API de Quiero Mis Fotos (Cloudflare Worker).
//
// Fase 2 — subida de fotos:
//   POST   /upload-session            {eventId?}  Bearer <Firebase ID token>  -> { token, exp, publicBase }
//   PUT    /upload/{kind}/{eid}/{pid}  X-Upload-Token                         kind: preview|thumb|original
//   PUT    /asset/{kind}               X-Upload-Token                         kind: avatar|logo|dlogo|cover|portfolio
//   DELETE /asset?key=u/{uid}/...      X-Upload-Token                         borra un asset propio
//   POST   /photos/{eid}/{pid}         X-Upload-Token                         registra la foto subida (contador, vencimiento)
//   POST   /photos/{eid}/delete        X-Upload-Token  {ids}                  borra fotos (las vendidas solo se ocultan)
//   DELETE /photo/{eid}/{pid}          X-Upload-Token                         (versión anterior del panel) borra los archivos
//   PUT    /bibs/{eid}/{pid}           X-Upload-Token  (jpeg sin marca)       lee los dorsales con IA -> { bibs }
//   POST   /faces/{eid}[/mine|/match]  búsqueda por selfie (faces.js)
//   GET|POST /faces/{eid}/boxes|tap     tocar una cara en el visor (faces.js)
//   POST   /events/{eid}/close         Bearer   cerrar álbum: borra originales, quedan 10 de muestra (samples.js)
//   POST   /events/{eid}/remove        Bearer   eliminar del historial un álbum cerrado o vacío (samples.js)
//   GET|POST /faces/me[/delete]        Bearer   cara guardada del comprador para avisarle (faces.js)
//   GET    /public/{key}                                                      sirve qmf-public (si no hay dominio público)
//
// Fase 4 — pagos (Mercado Pago marketplace):
//   POST   /mp/connect-url             Bearer (fotógrafo)                     -> { url } de autorización OAuth
//   GET    /mp/callback                ?code&state                            guarda tokens y vuelve al panel
//   POST   /mp/disconnect              Bearer (fotógrafo)
//   POST   /checkout                   Bearer (comprador) {eventId, photographerUid, photoIds}  -> { orderId, initPoint }
//   POST   /mp/webhook?o={orderId}     aviso de MP (se verifica consultando el pago)
//   POST   /orders/{id}/sync           Bearer (comprador) {paymentId?}        consulta el pago a MP
//   POST   /orders/{id}/checkout       Bearer (comprador)                     reintentar pago
//   POST   /orders/{id}/downloads      Bearer (comprador)                     -> links de 15 min
//   POST   /orders/{id}/mark-paid      Bearer (fotógrafo/superadmin)          transferencia recibida (a mano)
//   POST   /fees/report  {amount}      Bearer (fotógrafo)                     avisa que pagó su saldo de comisiones (transfers.js)
//   POST   /admin/fees/confirm         Bearer (superadmin)                    confirma/rechaza/registra un pago de comisiones
//   GET    /dl/{token}                                                        descarga del original
//   GET    /w/{slug}  ·  {slug}.quieromisfotos.com.ar  ·  dominio propio           web personal del fotógrafo (planes Web)
//   POST   /admin/storage/scan         Bearer (superadmin)                    recalcula el uso de R2 (también corre a diario)
//   PUT    /admin/protect/{eid}/{uid}/{pid}/{preview|thumb}, POST …/commit  (superadmin): migración a fotos protegidas (reprotect.js)
//   GET    /admin/costs[?fresh=1]      Bearer (superadmin)                    uso del mes y costo estimado (costs.js; aviso diario)
//   POST   /extensions/checkout        Bearer (fotógrafo) {eventId, planId}    extensión paga del plazo -> { initPoint }
//   POST   /extensions/{id}/sync       Bearer (fotógrafo)                     consulta el pago a MP
//   POST   /plans/subscribe · /plans/sync · /plans/cancel   Bearer (fotógrafo)   suscripción mensual a un plan (MP)
//   POST   /stats                      (sin login)                            visitas anónimas (una por persona cada 6 h)
//   POST   /team/invite · /team/join · /team/remove · /team/events   equipo del plan Empresas
//   GET    /domains/check · POST /domains/checkout · POST /domains/request · POST /admin/domains/activate|status   dominio propio (Premium)
//   POST   /tags                       Bearer (fotógrafo aprobado) {type, name}  alta de actividad/club/lugar sin duplicados
//
// Claves en R2:
//   qmf-public:  e/{eid}/{uid}/{pid}_p2.jpg (muestra)   e/{eid}/{uid}/{pid}_t2.jpg (miniatura), protegidas; _p/_t: las viejas
//                u/{uid}/{kind}-{rand}.jpg  (avatar/logo/portada)
//   qmf-private: e/{eid}/{uid}/{pid}        (original, nunca público)

import { activatePhotographer, verifyAccount } from './approval.js';
import { verifyIdToken, getDocAsUser, requireUser, isSuperadmin } from './firebase.js';
import { adminGet, adminGetMany, adminQuery } from './admin.js';
import { isFree, setActive, activeAlbumLimit, rulesFor } from './plans.js';
import { albumLimitFor, fullMsg, isFull } from './quota.js';
import { signToken, verifyToken } from './tokens.js';
import { json, httpError, apiUrl } from './http.js';
import { connectUrl, callback, disconnect, mpAccount } from './mp.js';
import { checkout, webhook, syncOrder, retryCheckout, downloadLinks, download, reviewOriginal, guestOrder, orderLink, recoverOrders } from './orders.js';
import { createTag } from './tags.js';
import { scanBibsRequest } from './bibs.js';
import { dailySummary } from './daily.js';
import { addFaces, myFaces, matchFaces, myFace, faceBoxes, tapFace } from './faces.js';
import { commitPhoto, deletePhotos, orderDownloadUntil, pubKeysOf, suffixOf, repairPhoto } from './photos.js';
import { closeAlbum, forceDeleteAlbum, removeAlbum } from './samples.js';
import { incomeRequest } from './income.js';
import { planPaymentsRequest } from './planpay.js';
import { publishScheduled } from './scheduled-publish.js';
import { onboardingCron, isOnboardingTick, reactivatePhotographer, bajaPage } from './onboarding.js';
import { igPostedRequest } from './instagram.js';
import { waVerify, waWebhook, orderWaLink, orderShortRedirect } from './whatsapp.js';
import { remindPending } from './reminders.js';
import { resendPurchaseMail } from './purchase-mail.js';
import { setAccess, getDirect, deleteDelivery, deliveryInfo, deliveryLogin, deliveryEnter, deliveryPhotos, deliveryOriginal, deliveryOriginals, deliveryRedirect, setVisibility } from './delivery.js';
import { createLoginLink, useLoginLink, resetPasswordLink } from './loginlink.js';
import { claimOrders, convertGuests } from './guests.js';
import { statsHit } from './stats.js';
import { sharePage } from './share.js';
import { teamInvite, teamJoin, teamRemove, teamEvents, teamRefresh, canUploadForTeam } from './team.js';
import { checkDomains, requestDomain, domainCheckout, activateDomain, domainStatus, checkPendingDomains } from './domains.js';
import { renderSite } from './site.js';
import { scanRequest, scanStorage } from './storage.js';
import { protectPart, protectCommit } from './reprotect.js';
import { runBackup, backupRequest } from './backup.js';
import { costsRequest, checkCosts } from './costs.js';
import { mailTest, mailNews } from './mail.js';
import { weeklyRequest, weeklyCron, isWeeklyTick, activityRequest } from './weekly.js';
import { phWeeklyCron, PH_WEEKLY_EXTRA, isPhWeeklyTick, phWeeklyRequest, phWeeklyOffPage } from './ph-weekly.js';
import { markPaid, reportFeePayment, confirmFeePayment, matchPendingTransfers } from './transfers.js';
import { notifyFollowersOnce, drainPushQueue } from './push.js';
import { extensionCheckout, extensionSync } from './extensions.js';
import { overBudget } from './ratelimit.js';
import { cancelRequest } from './cancel.js';
import { directory } from './directory.js';
import { salesBackfill } from './sales-backfill.js';
import { subscribe, syncRequest, cancelSubscription, syncDueSubscriptions, changeSeats, platformAccount, adminSyncSubscription } from './subscriptions.js';

const MAX = { preview: 6e6, thumb: 1e6, original: 80e6, avatar: 3e6, logo: 2e6, dlogo: 6e6, cover: 6e6, portfolio: 6e6, pcover: 6e6 };
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const SESSION_TTL = 2 * 3600;
const BACKUP_CRON = '0 7 * * 1'; // lunes 04:00 (Argentina)
const PUSH_CRON = '*/5 * * * *'; // cola de avisos a seguidores
const DAILY_CRON = '0 2 * * *'; // 23:00 (Argentina): resumen del día al superadmin
const NOTIFY_AT_PHOTOS = 20; // aviso a seguidores cuando el álbum llega a esta cantidad de fotos

export default {
  async fetch(req, env, ctx) {
    // Ingreso con Google desde nuestro dominio (quieromisfotos.com.ar/__/auth/…): se reenvía al handler de Firebase.
    // Así el celular no lo trata como otro sitio (Chrome en Android fallaba con "The requested action is invalid").
    const u0 = new URL(req.url);
    if (u0.pathname.startsWith('/__/') && /(^|\.)quieromisfotos\.com\.ar$/.test(u0.hostname)) {
      return fetch(new Request(`https://${env.FIREBASE_PROJECT_ID}.firebaseapp.com${u0.pathname}${u0.search}`, req));
    }
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      let res = await route(req, env, ctx);
      // Algunas respuestas (Response.redirect, objetos de cache) tienen headers inmutables: se copian.
      try { for (const [k, v] of Object.entries(cors)) res.headers.set(k, v); }
      catch { res = new Response(res.body, res); for (const [k, v] of Object.entries(cors)) res.headers.set(k, v); }
      return res;
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e);
      return json({ error: e.message || 'Error' }, status, cors);
    }
  },
  // Crons: diario (uso de R2, retención, limpieza), semanal (respaldo) y cada 5 minutos (avisos, suscripciones y, los lunes a las 6, el resumen semanal).
  async scheduled(event, env, ctx) {
    if (event.cron === BACKUP_CRON) { ctx.waitUntil(runBackup(env)); return; }
    if (event.cron === DAILY_CRON) { ctx.waitUntil(dailySummary(env).catch(e => console.error('resumen diario', e))); return; }
    // Cada 5 minutos: avisos a seguidores y suscripciones (de a pocas). Una tarea por vez para no pasar el límite de pedidos.
    if (event.cron === PUSH_CRON) {
      // Lunes 06:00 (Argentina): resumen semanal. Ese tic no manda avisos (quedan para el siguiente) para no pasar el límite de pedidos.
      if (isWeeklyTick(event.scheduledTime)) { ctx.waitUntil(weeklyCron(env).catch(e => console.error('resumen semanal', e))); return; }
      // Todos los días a las 10 (Argentina): recordatorios a fotógrafos sin álbum y pausa de cuentas que no se usan.
      // Sábados a las 7 (Argentina): resumen semanal a los fotógrafos que vendieron.
      if (event.scheduledTime >= PH_WEEKLY_EXTRA.from && event.scheduledTime < PH_WEEKLY_EXTRA.to) { ctx.waitUntil(phWeeklyCron(env, Date.now(), PH_WEEKLY_EXTRA.range).catch(e => console.error('resumen fotógrafos extra', e))); return; }
      if (isPhWeeklyTick(event.scheduledTime)) { ctx.waitUntil(phWeeklyCron(env).catch(e => console.error('resumen fotógrafos', e))); return; }
      // Todos los días a las 06:30 (Argentina): dominios pendientes y aviso de costos.
      { const d = new Date(event.scheduledTime); if (d.getUTCHours() === 9 && d.getUTCMinutes() >= 30 && d.getUTCMinutes() < 35) {
        ctx.waitUntil(Promise.all([checkPendingDomains(env).catch(e => console.error('dominios', e)), checkCosts(env).catch(e => console.error('costos', e))])); return; } }
      if (isOnboardingTick(event.scheduledTime)) { ctx.waitUntil(onboardingCron(env).catch(e => console.error('onboarding', e))); return; }
      ctx.waitUntil(matchPendingTransfers(env).catch(e => console.error('transferencias', e)));
      // Cada 15 minutos: recordatorio de compras sin terminar (mail y WhatsApp).
      if (new Date(event.scheduledTime).getUTCMinutes() % 15 === 5) ctx.waitUntil(remindPending(env).catch(e => console.error('recordatorios', e)));
      ctx.waitUntil(publishScheduled(env).catch(e => console.error('publicación programada', e)));
      ctx.waitUntil(convertGuests(env).catch(e => console.error('invitados', e)));
      ctx.waitUntil(drainPushQueue(env).catch(e => { console.error('push', e); return 99; })
        .then(sent => (sent > 5 ? null : syncDueSubscriptions(env))).catch(e => console.error('subs', e)));
      return;
    }
    // Solo el recálculo: los costos y los dominios van en otro tic (06:30) para no sumar pedidos a esta ejecución.
    ctx.waitUntil(scanStorage(env).catch(e => console.error('almacenamiento', e)));
  },
};

async function route(req, env, ctx) {
  const url = new URL(req.url);
  const parts = url.pathname.split('/').filter(Boolean);
  const m = req.method;

  // Web personal del fotógrafo: {slug}.quieromisfotos.com.ar, dominio propio activado o /w/{slug} (vista previa).
  if (m === 'GET') {
    if (parts[0] === 'w' && parts[1] && parts.length === 2) return renderSite(req, env, ctx, { slug: parts[1].toLowerCase() });
    const host = url.hostname.toLowerCase();
    const sub = host.match(/^([a-z0-9-]+)\.quieromisfotos\.com\.ar$/)?.[1];
    const ours = /(^|\.)(quieromisfotos\.com\.ar|solucionescotidianas\.com\.ar|workers\.dev)$/.test(host) || host === 'localhost';
    // ver.quieromisfotos.com.ar: links para compartir con vista previa al instante (share.js).
    if (sub === 'ver' && parts[0] === 'a' && parts[1] && parts.length === 2) return deliveryRedirect(env, url, parts[1].toLowerCase());
    if (sub === 'ver' && parts[0] === 'p' && parts[1] && parts.length === 2) return orderShortRedirect(env, parts[1]);
    if (sub === 'ver') return sharePage(req, env, ctx);
    const isSite = (sub && !['api', 'fotos', 'www', 'prueba', 'ver'].includes(sub)) || !ours;
    if (isSite && url.pathname === '/robots.txt') {
      return new Response(`User-agent: *\nAllow: /\n\nSitemap: https://${host}/sitemap.xml\n`, { headers: { 'Content-Type': 'text/plain' } });
    }
    if (isSite && url.pathname === '/sitemap.xml') {
      return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://${host}/</loc></url></urlset>\n`, { headers: { 'Content-Type': 'application/xml' } });
    }
    if (url.pathname === '/' && sub && isSite) return renderSite(req, env, ctx, { slug: sub });
    if (url.pathname === '/' && !ours) return renderSite(req, env, ctx, { host: host.replace(/^www\./, '') });
  }
  if (m === 'GET' && parts[0] === 'public') return servePublic(req, env, ctx, parts.slice(1).join('/'));
  if (m === 'GET' && url.pathname === '/') return json({ ok: true, service: 'qmf-api' });
  if (m === 'GET' && url.pathname === '/directory') return directory(req, env, ctx);
  if (m === 'POST' && url.pathname === '/cancel') return cancelRequest(req, env);
  if (m === 'POST' && url.pathname === '/upload-session') return uploadSession(req, env);
  if (m === 'PUT' && parts[0] === 'upload' && parts.length === 4) return uploadPhotoPart(req, env, parts[1], parts[2], parts[3], ctx);
  if (m === 'POST' && parts[0] === 'photos' && parts.length === 3 && ID_RE.test(parts[1])) {
    const s = await session(req, env);
    if (parts[2] === 'delete') return deletePhotos(req, env, s, parts[1]);
    if (ID_RE.test(parts[2])) return commitPhoto(req, env, s, parts[1], parts[2], publicBase(req, env));
  }
  if (m === 'POST' && parts[0] === 'photos' && parts.length === 4 && ID_RE.test(parts[1]) && ID_RE.test(parts[2]) && parts[3] === 'repair') {
    return repairPhoto(req, env, await session(req, env), parts[1], parts[2]);
  }
  if (parts[0] === 'faces' && parts[1] === 'me') return myFace(req, env, parts[2]);
  if (m === 'POST' && parts[0] === 'events' && ID_RE.test(parts[1] || '') && parts[2] === 'close') return closeAlbum(req, env, parts[1]);
  if (m === 'POST' && parts[0] === 'events' && ID_RE.test(parts[1] || '') && parts[2] === 'remove') return removeAlbum(req, env, parts[1]);
  if (m === 'POST' && parts[0] === 'admin' && parts[1] === 'events' && ID_RE.test(parts[2] || '') && parts[3] === 'delete-album') return forceDeleteAlbum(req, env, parts[2]);
  if (parts[0] === 'faces' && ID_RE.test(parts[1] || '')) {
    if (m === 'POST' && parts.length === 2) return addFaces(req, env, await session(req, env), parts[1]);
    if (m === 'GET' && parts[2] === 'mine') return myFaces(req, env, await session(req, env), parts[1]);
    if (m === 'POST' && parts[2] === 'match') return matchFaces(req, env, ctx, parts[1]);
    if (m === 'GET' && parts[2] === 'boxes') return faceBoxes(req, env, ctx, parts[1]);
    if (m === 'POST' && parts[2] === 'tap') return tapFace(req, env, parts[1]);
  }
  if (m === 'PUT' && parts[0] === 'bibs' && parts.length === 3 && ID_RE.test(parts[1]) && ID_RE.test(parts[2])) {
    return scanBibsRequest(req, env, await session(req, env), parts[1], parts[2]);
  }
  if (m === 'PUT' && parts[0] === 'asset' && parts.length === 2) return uploadAsset(req, env, parts[1]);
  if (m === 'DELETE' && parts[0] === 'photo' && parts.length === 3) return deletePhoto(req, env, parts[1], parts[2]);
  if (m === 'DELETE' && url.pathname === '/asset') return deleteAsset(req, env, url.searchParams.get('key') || '');

  if (m === 'POST' && url.pathname === '/mp/connect-url') return connectUrl(req, env);
  if (m === 'GET' && url.pathname === '/mp/callback') return callback(req, env);
  if (m === 'POST' && url.pathname === '/mp/disconnect') return disconnect(req, env);
  if (m === 'GET' && url.pathname === '/mp/account') return mpAccount(req, env);
  if (m === 'POST' && url.pathname === '/mp/webhook') return webhook(req, env);
  if (url.pathname === '/wa/webhook') return m === 'GET' ? waVerify(env, url) : waWebhook(req, env, ctx);
  if (m === 'POST' && url.pathname === '/checkout') return checkout(req, env);
  if (m === 'POST' && url.pathname === '/orders/recover') return recoverOrders(req, env);
  if (m === 'POST' && url.pathname === '/tags') return createTag(req, env);
  if (m === 'POST' && url.pathname === '/stats') return statsHit(req, env, ctx);
  if (m === 'POST' && url.pathname === '/team/invite') return teamInvite(req, env);
  if (m === 'POST' && url.pathname === '/photographers/activate') return activatePhotographer(req, env);
  if (m === 'POST' && url.pathname === '/photographers/reactivate') return reactivatePhotographer(req, env);
  if ((m === 'GET' || m === 'POST') && url.pathname === '/photographers/baja') return bajaPage(req, env);
  if ((m === 'GET' || m === 'POST') && url.pathname === '/photographers/resumen-off') return phWeeklyOffPage(req, env);
  if (m === 'POST' && url.pathname === '/admin/users/verify') return verifyAccount(req, env);
  if (m === 'POST' && parts[0] === 'admin' && parts[1] === 'orders' && parts[3] === 'mail' && parts.length === 4) return resendPurchaseMail(req, env, parts[2]);
  if (m === 'POST' && url.pathname === '/admin/ig/posted') return igPostedRequest(req, env);
  if (m === 'POST' && url.pathname === '/admin/users/reset') return resetPasswordLink(req, env);
  if (m === 'POST' && url.pathname === '/team/join') return teamJoin(req, env);
  if (m === 'POST' && url.pathname === '/team/remove') return teamRemove(req, env);
  if (m === 'POST' && url.pathname === '/team/events') return teamEvents(req, env);
  if (m === 'POST' && url.pathname === '/team/refresh') return teamRefresh(req, env);
  if (m === 'POST' && url.pathname === '/team/seats') return changeSeats(req, env);
  if (m === 'GET' && url.pathname === '/domains/check') return checkDomains(req, env);
  if (m === 'POST' && url.pathname === '/domains/request') return requestDomain(req, env);
  if (m === 'POST' && url.pathname === '/domains/checkout') return domainCheckout(req, env);
  if (m === 'POST' && url.pathname === '/admin/domains/activate') return activateDomain(req, env);
  if (m === 'POST' && url.pathname === '/admin/domains/status') return domainStatus(req, env);
  if (m === 'POST' && url.pathname === '/admin/storage/scan') return scanRequest(req, env);
  if (m === 'POST' && url.pathname === '/admin/sales/backfill') return salesBackfill(req, env);
  if (parts[0] === 'admin' && parts[1] === 'protect' && parts.length === 6) {
    if (m === 'PUT') return protectPart(req, env, parts[2], parts[3], parts[4], parts[5]);
    if (m === 'POST' && parts[5] === 'commit') return protectCommit(req, env, ctx, parts[2], parts[3], parts[4]);
  }
  if (m === 'GET' && url.pathname === '/admin/costs') return costsRequest(req, env, ctx);
  if (m === 'GET' && url.pathname === '/admin/income') return incomeRequest(req, env);
  if (m === 'GET' && url.pathname === '/admin/plan-payments') return planPaymentsRequest(req, env);
  if (m === 'POST' && url.pathname === '/admin/users/activity') return activityRequest(req, env);
  if (m === 'POST' && url.pathname === '/admin/login-link') return createLoginLink(req, env);
  if (m === 'POST' && url.pathname === '/auth/link') return useLoginLink(req, env);
  if (m === 'POST' && url.pathname === '/orders/claim') return claimOrders(req, env);
  if ((m === 'GET' && url.pathname === '/admin/ph-weekly') || (m === 'POST' && url.pathname === '/admin/ph-weekly/test')) return phWeeklyRequest(req, env);
  if ((m === 'GET' && url.pathname === '/admin/weekly') || (m === 'POST' && url.pathname === '/admin/weekly/send')) return weeklyRequest(req, env);
  if (m === 'POST' && url.pathname === '/admin/mail/test') {
    const c = await requireUser(req, env);
    if (!isSuperadmin(c)) throw httpError(403, 'Solo superadmin');
    if (!env.RESEND_API_KEY) throw httpError(503, 'Falta la clave de Resend (RESEND_API_KEY)');
    if (!await mailTest(req, env, c)) throw httpError(502, 'Resend rechazó el envío: revisá que el dominio esté verificado');
    return json({ ok: true, to: c.email });
  }
  if (m === 'POST' && url.pathname === '/admin/mail/news') {
    const c = await requireUser(req, env);
    if (!isSuperadmin(c)) throw httpError(403, 'Solo superadmin');
    if (!env.RESEND_API_KEY) throw httpError(503, 'Falta la clave de Resend (RESEND_API_KEY)');
    return json(await mailNews(req, env, c));
  }
  if (m === 'POST' && url.pathname === '/fees/report') return reportFeePayment(req, env);
  if (m === 'POST' && url.pathname === '/admin/fees/confirm') return confirmFeePayment(req, env);
  if (m === 'POST' && url.pathname === '/admin/backup') return backupRequest(req, env);
  if (m === 'POST' && url.pathname === '/extensions/checkout') return extensionCheckout(req, env);
  if (m === 'POST' && url.pathname === '/plans/subscribe') return subscribe(req, env);
  if (m === 'POST' && url.pathname === '/plans/sync') return syncRequest(req, env);
  if (m === 'POST' && url.pathname === '/admin/mp/whoami') return platformAccount(req, env);
  if (m === 'POST' && url.pathname === '/admin/plans/sync') return adminSyncSubscription(req, env);
  if (m === 'POST' && url.pathname === '/plans/cancel') return cancelSubscription(req, env);
  if (m === 'POST' && parts[0] === 'extensions' && parts[2] === 'sync' && parts.length === 3 && ID_RE.test(parts[1])) return extensionSync(req, env, parts[1]);
  if (m === 'POST' && parts[0] === 'orders' && parts.length === 3 && ID_RE.test(parts[1])) {
    if (parts[2] === 'sync') return syncOrder(req, env, parts[1]);
    if (parts[2] === 'checkout') return retryCheckout(req, env, parts[1]);
    if (parts[2] === 'downloads') return downloadLinks(req, env, parts[1]);
    if (parts[2] === 'guest') return guestOrder(req, env, parts[1]);
    if (parts[2] === 'link') return orderLink(req, env, parts[1]);
    if (parts[2] === 'mark-paid') return markPaid(req, env, parts[1]);
    if (parts[2] === 'wa') return orderWaLink(req, env, parts[1]);
  }
  // Entregas privadas
  if (m === 'POST' && parts[0] === 'delivery' && ID_RE.test(parts[1] || '') && parts.length === 3) {
    if (parts[2] === 'access') return setAccess(req, env, parts[1]);
    if (parts[2] === 'direct') return getDirect(req, env, parts[1]);
    if (parts[2] === 'delete') return deleteDelivery(req, env, parts[1]);
  }
  if (m === 'POST' && parts[0] === 'events' && ID_RE.test(parts[1] || '') && parts[2] === 'visibility' && parts.length === 3) return setVisibility(req, env, parts[1]);
  if (parts[0] === 'a' && parts[1]) {
    const slug = parts[1].toLowerCase();
    if (m === 'GET' && parts.length === 2) return deliveryInfo(req, env, slug);
    if (m === 'POST' && parts[2] === 'login' && parts.length === 3) return deliveryLogin(req, env, slug);
    if (m === 'POST' && parts[2] === 'enter' && parts.length === 3) return deliveryEnter(req, env, slug);
    if (m === 'GET' && parts[2] === 'photos' && parts.length === 3) return deliveryPhotos(req, env, slug);
    if (m === 'POST' && parts[2] === 'original' && parts.length === 4) return deliveryOriginal(req, env, slug, parts[3]);
    if (m === 'POST' && parts[2] === 'originals' && parts.length === 3) return deliveryOriginals(req, env, slug);
  }
  if (m === 'GET' && parts[0] === 'dl' && parts.length === 2) return download(req, env, parts[1]);
  if (m === 'POST' && parts[0] === 'review' && parts[1] === 'original' && ID_RE.test(parts[2] || '')) return reviewOriginal(req, env, parts[2]);
  throw httpError(404, 'No encontrado');
}

// ------------------------------------------------------------------ sesión de subida
async function uploadSession(req, env) {
  const idToken = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!idToken) throw httpError(401, 'Falta autenticación');
  const claims = await verifyIdToken(idToken, env);
  const uid = claims.sub;
  const body = await req.json().catch(() => ({}));
  const eid = body.eventId || null;

  const user = await getDocAsUser(env, idToken, `users/${uid}`);
  if (!user) throw httpError(403, 'Perfil inexistente');
  const isSuper = isSuperadmin(claims);
  // Pendientes pueden subir avatar, logo y portfolio; para eventos hay que estar aprobado
  // (salvo como colaborador de una empresa: la empresa responde por su equipo).
  const team = typeof body.team === 'string' && body.team !== uid ? body.team : '';
  if (!isSuper && user.status === 'suspended') throw httpError(403, 'Tu cuenta está suspendida');
  if (!isSuper && eid && !team && user.status !== 'approved') throw httpError(403, 'Tu cuenta no está aprobada');
  if (!isSuper && !['approved', 'pending'].includes(user.status)) throw httpError(403, 'Tu cuenta no está habilitada');

  let role = 'profile';
  let owner = uid; // dueño del álbum (la empresa, si sube un colaborador)
  if (eid) {
    if (!ID_RE.test(eid)) throw httpError(400, 'Evento inválido');
    const ev = team ? await adminGet(env, `events/${eid}`) : await getDocAsUser(env, idToken, `events/${eid}`);
    if (!ev) throw httpError(404, 'Evento no encontrado');
    if (team) {
      // Colaborador del plan Empresas: sube al álbum de la empresa (los límites son los del plan de la empresa).
      if (!ID_RE.test(team)) throw httpError(400, 'Empresa inválida');
      await canUploadForTeam(env, uid, team, ev);
      role = 'member';
      owner = team;
    } else if (ev.delivery && (ev.photographerUids || []).includes(uid)) {
      // Entrega privada: cupo propio de entregas activas a la vez (no cuenta en los álbumes de venta).
      role = 'member';
      if (!isSuper) {
        const stP = await adminGet(env, 'settings/platform').catch(() => null) || {};
        const fromStaging = /^https:\/\/prueba\.quieromisfotos\.com\.ar$/.test(req.headers.get('Origin') || '');
        if (!stP.deliveriesEnabled && !fromStaging) throw httpError(403, 'Las entregas privadas todavía no están disponibles.');
        const r = rulesFor(user, stP);
        if (!(r.deliveries > 0)) throw httpError(403, 'Las entregas privadas están en el plan Premium. Pasate a Premium para subir fotos.');
        const evs = await adminQuery(env, 'events', { filters: [['photographerUids', 'array-contains', uid]], limit: 300 });
        const others = evs.filter(e => e.id !== eid && e.delivery);
        const sets = others.length ? await adminGetMany(env, others.map(e => `events/${e.id}/sets/${uid}`)) : [];
        const busy = others.filter((e, i) => setActive(sets[i]));
        const thisSet = await adminGet(env, `events/${eid}/sets/${uid}`).catch(() => null);
        if (!setActive(thisSet) && busy.length >= r.deliveries) throw httpError(403, `Tu plan permite ${r.deliveries} entrega${r.deliveries === 1 ? '' : 's'} activa${r.deliveries === 1 ? '' : 's'} a la vez y ya las tenés. Esperá a que venza alguna o pasate a un plan con más entregas.`);
      }
    } else if ((ev.photographerUids || []).includes(uid)) {
      role = 'member';
      // Álbumes activos a la vez (con fotos y originales guardados), según el plan (Plataforma), más los de prueba.
      const max = isSuper ? Infinity : activeAlbumLimit(user, await adminGet(env, 'settings/platform').catch(() => null) || {});
      if (Number.isFinite(max)) {
        const evs = await adminQuery(env, 'events', { filters: [['photographerUids', 'array-contains', uid]], limit: 300 });
        const others = evs.filter(e => e.id !== eid && !e.delivery);
        const sets = others.length ? await adminGetMany(env, others.map(e => `events/${e.id}/sets/${uid}`)) : [];
        const busy = others.filter((e, i) => setActive(sets[i]));
        if (busy.length >= max) throw httpError(403, max > 1
          ? `Llegaste a tus ${max} álbumes activos a la vez. Pasate a un plan con más álbumes o esperá a que venza alguno.`
          : `Tu plan permite 1 álbum activo a la vez y ya tenés "${busy[0].name}". Pasate a un plan con más álbumes o esperá a que venza.`);
      }
    } else if (isSuper || ev.createdBy === uid) role = 'editor';
    else throw httpError(403, 'No participás en este evento');
  }
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL;
  const dlv = !!(eid && role === 'member' && (await adminGet(env, `events/${eid}`).catch(() => null))?.delivery);
  // Tope de originales subidos por día (GB) según el plan de quien es dueño del álbum: frena que se llene el almacenamiento
  // con archivos que nunca se registran (esos no cuentan en el espacio del plan hasta que los borra la limpieza).
  const capOwner = owner === uid ? user : await adminGet(env, `users/${owner}`).catch(() => null);
  const capRules = rulesFor(capOwner || user, await adminGet(env, 'settings/platform').catch(() => null) || {});
  const cap = isSuper ? 0 : capRules.deliveries > 0 ? 200 : capRules.plan === 'free' ? 10 : 60;
  const token = await signToken({ typ: 'up', uid: owner, ...(owner !== uid ? { by: uid } : {}), eid, role, ...(dlv ? { dlv: 1 } : {}), ...(cap ? { cap } : {}), exp }, env.UPLOAD_SECRET);
  return json({ token, exp, publicBase: publicBase(req, env) });
}

async function session(req, env) {
  const t = req.headers.get('X-Upload-Token');
  if (!t) throw httpError(401, 'Falta token de subida');
  const s = await verifyToken(t, env.UPLOAD_SECRET, 'up');
  if (!s || s.exp < Date.now() / 1000) throw httpError(401, 'Token de subida inválido o vencido');
  return s;
}

function checkSize(req, kind) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (!len) throw httpError(411, 'Falta Content-Length');
  if (len > MAX[kind]) throw httpError(413, 'Archivo demasiado grande');
}

// ------------------------------------------------------------------ fotos
async function uploadPhotoPart(req, env, kind, eid, pid, ctx) {
  if (!['preview', 'thumb', 'original'].includes(kind)) throw httpError(400, 'Tipo inválido');
  if (!ID_RE.test(eid) || !ID_RE.test(pid)) throw httpError(400, 'Id inválido');
  const s = await session(req, env);
  if (s.eid !== eid || s.role !== 'member') throw httpError(403, 'Token no válido para este evento');
  checkSize(req, kind);

  const base = `e/${eid}/${s.uid}/${pid}`;
  // Espacio de la cuenta (según el plan + packs comprados): se controla al empezar cada foto.
  if (kind === 'preview' && s.dlv) {
    const [set, st, user] = await adminGetMany(env, [`events/${eid}/sets/${s.uid}`, 'settings/platform', `users/${s.uid}`]);
    const max = rulesFor(user, st || {}).deliveryPhotos;
    if (max > 0 && (set?.photoCount || 0) >= max) throw httpError(402, `Llegaste al tope de ${max.toLocaleString('es-AR')} fotos por entrega de tu plan.`);
  } else if (kind === 'preview') {
    const [set, st, user] = await adminGetMany(env, [`events/${eid}/sets/${s.uid}`, 'settings/platform', `users/${s.uid}`]);
    const maxBytes = set ? await albumLimitFor(env, s.uid, eid, set, st, user) : 0;
    if (isFull(set, maxBytes)) throw httpError(402, fullMsg(maxBytes, isFree(user)));
    // Avisar a los seguidores del evento y del fotógrafo cuando el álbum ya tiene fotos.
    if (set && !set.followersNotifiedAt && (set.photoCount || 0) >= NOTIFY_AT_PHOTOS) {
      ctx.waitUntil(notifyFollowersOnce(env, eid, s.uid).catch(e => console.error('seguidores', e)));
    }
  }
  if (kind === 'original') {
    // Tope diario por cuenta (los tokens viejos, sin cap, usan 60 GB). El superadmin no tiene tope.
    const capGB = s.cap ?? 60;
    if (capGB > 0 && await overBudget(`up/${s.uid}/${new Date().toISOString().slice(0, 10)}`, Number(req.headers.get('Content-Length') || 0), capGB * 1024 ** 3, 86400)) {
      throw httpError(429, `Llegaste al máximo de ${capGB} GB de fotos subidas por hoy. Si necesitás subir más, escribinos por WhatsApp y lo ampliamos.`);
    }
    const type = req.headers.get('Content-Type') || 'application/octet-stream';
    await env.PRIVATE.put(base, req.body, { httpMetadata: { contentType: type }, customMetadata: { uid: s.uid } });
    return json({ ok: true });
  }
  // ?v=2: versión protegida (desenfoque real); se guarda con otro nombre (_p2/_t2).
  const key = base + suffixOf(kind, Number(new URL(req.url).searchParams.get('v')) || 1);
  await env.PUBLIC.put(key, req.body, { httpMetadata: { contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000, immutable' } });
  return json({ ok: true, key, url: `${publicBase(req, env)}/${key}` });
}

async function deletePhoto(req, env, eid, pid) {
  if (!ID_RE.test(eid) || !ID_RE.test(pid)) throw httpError(400, 'Id inválido');
  const s = await session(req, env);
  if (s.eid !== eid || s.role !== 'member' || s.by) throw httpError(403, 'Token no válido para este evento');
  // Una foto vendida con descarga vigente no se borra: el comprador la tiene que poder bajar.
  const orders = await adminQuery(env, 'orders', { filters: [['photographerUid', '==', s.uid], ['eventId', '==', eid], ['status', '==', 'approved']], limit: 2000 });
  if (orders.some(o => orderDownloadUntil(o) > Date.now() && (o.items || []).some(i => i.photoId === pid))) {
    throw httpError(409, 'Esta foto ya fue vendida: no se puede borrar hasta que venza la descarga del comprador. Podés ocultarla.');
  }
  const base = `e/${eid}/${s.uid}/${pid}`;
  await Promise.all([env.PUBLIC.delete(pubKeysOf(base)), env.PRIVATE.delete(base)]);
  return json({ ok: true });
}

// ------------------------------------------------------------------ avatar / logo / portada
async function uploadAsset(req, env, kind) {
  if (!['avatar', 'logo', 'dlogo', 'cover', 'portfolio', 'pcover'].includes(kind)) throw httpError(400, 'Tipo inválido');
  const s = await session(req, env);
  if (kind === 'cover' && !s.eid) throw httpError(400, 'La portada requiere un evento');
  checkSize(req, kind);
  const type = req.headers.get('Content-Type') || '';
  if (!/^image\/(jpeg|png|webp)$/.test(type)) throw httpError(415, 'Formato no soportado');
  const ext = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
  const rand = crypto.randomUUID().slice(0, 8);
  const key = kind === 'cover' ? `e/${s.eid}/cover-${rand}.${ext}`
    : kind === 'portfolio' ? `u/${s.uid}/pf/${rand}.${ext}`
    : `u/${s.uid}/${kind}-${rand}.${ext}`;
  await env.PUBLIC.put(key, req.body, { httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000, immutable' } });
  return json({ ok: true, key, url: `${publicBase(req, env)}/${key}` });
}

async function deleteAsset(req, env, key) {
  const s = await session(req, env);
  if (!key.startsWith(`u/${s.uid}/`) || key.includes('..')) throw httpError(403, 'No podés borrar este archivo');
  await env.PUBLIC.delete(key);
  return json({ ok: true });
}

// ------------------------------------------------------------------ lectura pública (fallback / dev)
async function servePublic(req, env, ctx, key) {
  if (!key || key.includes('..')) throw httpError(404, 'No encontrado');
  const cache = caches.default;
  const hit = await cache.match(req);
  if (hit) return new Response(hit.body, hit);
  const obj = await env.PUBLIC.get(key);
  if (!obj) throw httpError(404, 'No encontrado');
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('ETag', obj.httpEtag);
  if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'public, max-age=86400');
  const res = new Response(obj.body, { headers });
  ctx.waitUntil(cache.put(req, res.clone()));
  return res;
}

// ------------------------------------------------------------------ helpers
function publicBase(req, env) {
  return (env.PUBLIC_BASE_URL || `${apiUrl(env, req)}/public`).replace(/\/$/, '');
}

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
  // localhost solo en desarrollo (ALLOW_LOCALHOST=1 en .dev.vars).
  const ok = allowed.includes(origin) || (env.ALLOW_LOCALHOST === '1' && /^http:\/\/localhost:\d+$/.test(origin));
  return ok ? {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Upload-Token, X-Delivery-Token',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  } : { Vary: 'Origin' };
}
