// Notificaciones push (Firebase Cloud Messaging) a los dispositivos que el usuario activó (userPrivate/{uid}.fcmTokens).
import { sendPendingFaceHits } from './faces.js';
import { adminGet, adminUpdate, accessToken, adminQuery, adminDelete, adminGetMany, adminSet } from './admin.js';
import { sendMany, mailLayout, authEmails } from './mail.js';
import { esc } from '../../js/text-core.js';


export async function notifyUser(env, uid, { title, body, link }) {
  if (env.FIREBASE_EMULATOR) return;
  const priv = await adminGet(env, `userPrivate/${uid}`);
  const tokens = priv?.fcmTokens || [];
  if (!tokens.length) return;
  const at = await accessToken(env);
  const dead = [];
  await Promise.all(tokens.map(async token => {
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: {
        token,
        notification: { title, body },
        webpush: { fcm_options: { link }, notification: { icon: 'https://quieromisfotos.com.ar/assets/icon-192.png' } },
      } }),
    });
    if (!res.ok) {
      const t = await res.text();
      if (res.status === 404 || /UNREGISTERED|registration-token-not-registered/i.test(t)) dead.push(token);
      else console.error('fcm', res.status, t.slice(0, 200));
    }
  }));
  // Dispositivos que ya no existen (desinstalado, permiso quitado).
  if (dead.length) await adminUpdate(env, `userPrivate/${uid}`, { fcmTokens: tokens.filter(t => !dead.includes(t)) });
}

// ---------------------------------------------------------------- avisos a seguidores
// Cuando un álbum ya tiene fotos se encola un aviso para quienes siguen el evento o al fotógrafo (pushQueue/{eid}_{uid}).
// La cola se manda de a poco (cron cada 5 min) porque el plan gratis de Workers limita los pedidos por ejecución.

const SEND_PER_RUN = 30;

// Avisos para el superadmin: registros, membresías, álbumes publicados y ventas. Cada tipo se apaga en Plataforma
// (settings/platform.superPush.{tipo} = false). Le llegan a los dispositivos donde activó los avisos.
let superUid = '';
export async function notifySuper(env, kind, msg) {
  try {
    const st = await adminGet(env, 'settings/platform');
    if (st?.superPush?.[kind] === false) return;
    if (!superUid) superUid = (await adminQuery(env, 'users', { filters: [['role', '==', 'superadmin']], limit: 1 }))[0]?.id || '';
    if (superUid) await notifyUser(env, superUid, msg);
  } catch (e) { console.error('aviso superadmin', kind, e); }
}

// Aviso al superadmin para subir el álbum al Instagram de QMF: va por la cola (al celular si activó los avisos,
// si no por mail) y abre 📣 Instagram con ese álbum. Se apaga en Plataforma → Avisos para vos (superPush.ig).
async function queueIgNotice(env, eid, uid, ev, ph) {
  const st = await adminGet(env, 'settings/platform');
  if (st?.superPush?.ig === false || ph?.demo) return;
  if (!superUid) superUid = (await adminQuery(env, 'users', { filters: [['role', '==', 'superadmin']], limit: 1 }))[0]?.id || '';
  if (!superUid) return;
  const panel = env.PANEL_URL || 'https://quieromisfotos.com.ar/panel.html';
  await adminSet(env, `pushQueue/ig_${eid}_${uid}`, {
    title: `📁 Álbum nuevo: ${ev.name || 'Evento'}`,
    body: `${ph?.displayName || 'Un fotógrafo'} publicó un álbum. Armá el posteo para Instagram.`,
    link: `${panel}#/admin/instagram?a=${encodeURIComponent(`${eid}_${uid}`)}`, uids: [superUid], createdAt: new Date(),
    cta: '📣 Armar el posteo', foot: 'Aviso de álbumes nuevos para el Instagram de Quiero Mis Fotos (solo para el superadmin). Se apaga en Plataforma → Avisos para vos.',
  }, { mustNotExist: true }).catch(() => {}); // ya encolado
}

export async function notifyFollowersOnce(env, eid, uid) {
  const [ev, ph] = await adminGetMany(env, [`events/${eid}`, `users/${uid}`]);
  if (!ev || ev.status !== 'published') return false; // en borrador: se reintenta en el escaneo diario
  await adminUpdate(env, `events/${eid}/sets/${uid}`, { followersNotifiedAt: new Date() });
  await sendPendingFaceHits(env, eid).catch(e => console.error('caras pendientes', e));
  const site0 = env.SITE_URL || 'https://quieromisfotos.com.ar/';
  await notifySuper(env, 'album', { title: '📸 Se publicó un álbum', body: `${ph?.displayName || 'Un fotógrafo'} · ${ev.name || 'Evento'}`, link: `${site0}#/evento/${eid}?f=${uid}` });
  await queueIgNotice(env, eid, uid, ev, ph).catch(e => console.error('aviso instagram', e));
  const [a, b] = await Promise.all([
    adminQuery(env, 'follows', { filters: [['events', 'array-contains', eid]], limit: 5000 }),
    adminQuery(env, 'follows', { filters: [['photographers', 'array-contains', uid]], limit: 5000 }),
  ]);
  const uids = [...new Set([...a, ...b].map(f => f.id))].filter(x => x !== uid);
  if (!uids.length) return true;
  const site = env.SITE_URL || 'https://quieromisfotos.com.ar/';
  await adminSet(env, `pushQueue/${eid}_${uid}`, {
    title: `📸 Ya están las fotos de ${ev.name || 'tu evento'}`,
    body: `${ph?.displayName || 'El fotógrafo'} subió las fotos. Buscate y descargalas.`,
    link: `${site}#/evento/${eid}?f=${uid}`, uids, createdAt: new Date(),
  }, { mustNotExist: true }).catch(() => {}); // ya encolado
  return true;
}

// Devuelve cuántos avisos mandó (el cron usa el resto de los pedidos de la ejecución para las suscripciones).
export async function drainPushQueue(env) {
  if (env.FIREBASE_EMULATOR) return 0;
  const [job] = await adminQuery(env, 'pushQueue', { limit: 1 });
  if (!job) return 0;
  const batch = job.uids.slice(0, 25), rest = job.uids.slice(25);
  const privs = await adminGetMany(env, batch.map(u => `userPrivate/${u}`));
  const tokens = privs.flatMap(p => p?.fcmTokens || []).slice(0, SEND_PER_RUN);
  // Sin notificaciones activas (iPhone sin la web instalada, permiso negado): el aviso les llega por mail.
  const noPush = batch.filter((u, i) => !(privs[i]?.fcmTokens || []).length);
  if (noPush.length && job.mail !== false) {
    const emails = await authEmails(env, noPush).catch(() => ({}));
    await sendMany(env, Object.values(emails).map(to => ({
      to, subject: job.title.replace(/^📸\s*/, '📸 '),
      html: mailLayout({ title: job.title.replace(/^📸\s*/, ''), intro: esc(job.body), cta: { label: job.cta || '📸 Ver las fotos', url: job.link },
        foot: job.foot || 'Te llega este mail porque tocaste 🔔 Avisarme en Quiero Mis Fotos. Para no recibir más avisos, tocá de nuevo 🔔 en el evento o en el perfil del fotógrafo.' }),
    }))).catch(e => console.error('mail seguidores', e));
  }
  const at = await accessToken(env);
  for (const token of tokens) {
    await fetch(`https://fcm.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token, notification: { title: job.title, body: job.body },
        webpush: { fcm_options: { link: job.link }, notification: { icon: 'https://quieromisfotos.com.ar/assets/icon-192.png' } } } }),
    }).catch(() => {});
  }
  if (rest.length) await adminUpdate(env, `pushQueue/${job.id}`, { uids: rest });
  else await adminDelete(env, `pushQueue/${job.id}`);
  return tokens.length;
}
