// Resumen semanal para fotógrafos: los sábados a las 11 (Argentina) un mail a cada fotógrafo que vendió en los últimos
// 7 días (sábado a viernes) con fotos vendidas, lo que cobró (neto), compradores, álbumes subidos, visitas, su álbum
// estrella, la comparación con la semana anterior y un consejo según su caso. La idea: que vea que le rinde y siga subiendo.
//   GET  /admin/ph-weekly[?week=YYYY-MM-DD][&uid=…&format=html]  (superadmin) -> a quién le llega y con qué datos (o el mail)
//   POST /admin/ph-weekly/test {uid, week?}                        (superadmin) -> te manda a vos el mail de ese fotógrafo
//   GET/POST /photographers/resumen-off?t=…                        -> el fotógrafo deja de recibirlo (users.weeklyMailOff)
// Cada envío queda en adminStats/phWeekly-{sábado}: con reintentos no se le manda dos veces a nadie.
import { adminGet, adminSet, adminUpdate } from './admin.js';
import { requireUser, isSuperadmin } from './firebase.js';
import { fetchAll } from './weekly.js';
import { mailLayout, sendMail, sendMany } from './mail.js';
import { panelUrl } from './mp.js';
import { json, httpError } from './http.js';
import { signToken, verifyToken } from './tokens.js';
import { planOf, planSpec, mpPercentFor, PLAN_NAMES } from '../../js/plans-core.js';
import { esc } from '../../js/text-core.js';

const DAY = 86400000;
const AR = 3 * 3600000;
const TZ = 'America/Argentina/Buenos_Aires';
const money = n => `$${Math.round(n || 0).toLocaleString('es-AR')}`;
const num = n => Math.round(n || 0).toLocaleString('es-AR');
const ms = d => d?.getTime?.() || 0;
const apiBase = env => (env.API_URL || 'https://api.quieromisfotos.com.ar').replace(/\/$/, '');
const shortDay = t => { const d = new Date(t - AR); return `${['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`; };

// Envío extra (pedido el 08/12): resumen del miércoles 2/12 hasta hoy a las 21:30, en los tics de 21:35 a 22:05.
export const PH_WEEKLY_EXTRA = { from: Date.parse('2026-12-08T21:30:00-03:00'), to: Date.parse('2026-12-08T22:05:00-03:00'),
  range: { start: Date.parse('2026-12-02T00:00:00-03:00'), end: Date.parse('2026-12-08T21:30:00-03:00'), label: '2026-12-08-extra' } };

// Primer tic de las 14 UTC (11 de Argentina) de los sábados, con reintentos a las 12 y 13 si algo falló.
export const isPhWeeklyTick = t => { const d = new Date(t); return d.getUTCDay() === 6 && [14, 15, 16].includes(d.getUTCHours()) && d.getUTCMinutes() < 5; };

// Semana de sábado 00:00 a sábado 00:00 (Argentina). Sin `week`: la que terminó el último sábado. Con `week`: la que lo contiene.
export function satBounds(week, now = Date.now()) {
  const base = week ? Date.parse(`${week}T12:00:00-03:00`) : now;
  if (week && !/^\d{4}-\d{2}-\d{2}$/.test(week)) throw httpError(400, 'Semana inválida (usá YYYY-MM-DD)');
  const local = new Date(base - AR);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) + AR;
  const lastSat = midnight - ((local.getUTCDay() + 1) % 7) * DAY; // sábado 00:00 de esta semana (o hoy si es sábado)
  const start = week ? lastSat : lastSat - 7 * DAY;
  return { start, end: start + 7 * DAY, label: new Date(start - AR).toISOString().slice(0, 10) };
}

// ------------------------------------------------------------------ cálculo
export async function buildPhWeekly(env, week, now = Date.now(), range = null) {
  const { start, end, label } = range || satBounds(week, now);
  const pStart = start - 7 * DAY;
  const inW = t => t >= start && t < end;
  const [users, privs, orders, setsAll, stats, settings] = await Promise.all([
    fetchAll(env, 'users', ['displayName', 'status', 'demo', 'plan', 'proUntil', 'trial', 'courtesy', 'socials', 'mpReleasePlan', 'weeklyMailOff'],
      { where: { fieldFilter: { field: { fieldPath: 'role' }, op: 'EQUAL', value: { stringValue: 'photographer' } } } }),
    fetchAll(env, 'userPrivate', ['email']),
    fetchAll(env, 'orders', ['status', 'paidAt', 'createdAt', 'buyerUid', 'photographerUid', 'eventId', 'eventName', 'count', 'total', 'subtotal', 'platformFee', 'payMethod']),
    fetchAll(env, 'sets', ['createdAt', 'photoCount'], { allDescendants: true }),
    fetchAll(env, 'stats', ['days']),
    adminGet(env, 'settings/platform'),
  ]);
  const st = settings || {};
  const emailOf = new Map(privs.map(p => [p.id, p.email]));
  const statsOf = new Map(stats.map(s => [s.id, s.days || {}]));
  // Visitas: los días se guardan por fecha UTC (YYYY-MM-DD); alcanza para una semana.
  const dayKeys = Array.from({ length: 7 }, (_, i) => new Date(start + i * DAY + 12 * 3600000).toISOString().slice(0, 10));
  const visitsOf = id => dayKeys.reduce((a, k) => a + (Number(statsOf.get(id)?.[k]) || 0), 0);

  const when = o => ms(o.paidAt) || ms(o.createdAt);
  const paid = orders.filter(o => o.status === 'approved');
  const firstBuyWith = new Map(); // comprador+fotógrafo -> primera compra
  for (const o of paid) if (o.buyerUid) { const k = `${o.buyerUid}|${o.photographerUid}`; firstBuyWith.set(k, Math.min(firstBuyWith.get(k) ?? Infinity, when(o))); }
  const soldBefore = new Set(paid.filter(o => when(o) < start).map(o => o.photographerUid));

  const setsOf = new Map();
  for (const s of setsAll) {
    if (!s.path.startsWith('events/')) continue;
    const eid = s.path.split('/')[1];
    (setsOf.get(s.id) || setsOf.set(s.id, []).get(s.id)).push({ eid, createdAt: ms(s.createdAt), photos: s.photoCount || 0 });
  }

  const out = [];
  for (const u of users) {
    if (u.demo || u.status !== 'approved') continue;
    const mine = paid.filter(o => o.photographerUid === u.id);
    const week = mine.filter(o => inW(when(o)));
    if (!week.length) continue;
    const prev = mine.filter(o => when(o) >= pStart && when(o) < start);
    const mpPct = mpPercentFor(u, st);
    const net = o => (o.total || 0) - (o.platformFee || 0) - (o.payMethod === 'transfer' ? 0 : Math.round(((o.total || 0) * mpPct) / 100));
    const sum = (l, f) => l.reduce((a, x) => a + (Number(f(x)) || 0), 0);
    const buyers = [...new Set(week.map(o => o.buyerUid).filter(Boolean))];
    const returning = buyers.filter(b => firstBuyWith.get(`${b}|${u.id}`) < start).length;
    const sets = setsOf.get(u.id) || [];
    const newSets = sets.filter(s => inW(s.createdAt));
    const visits = sets.reduce((a, s) => a + visitsOf(s.eid), 0) + visitsOf(`u_${u.id}`);
    // Álbum estrella: el evento con más plata vendida en la semana.
    const byEv = new Map();
    for (const o of week) { const e = byEv.get(o.eventId) || { name: o.eventName || 'Evento', photos: 0, total: 0 }; e.photos += o.count || 0; e.total += o.total || 0; byEv.set(o.eventId, e); }
    const star = [...byEv.values()].sort((a, b) => b.total - a.total)[0];
    const r = {
      uid: u.id, name: u.displayName || '', email: emailOf.get(u.id) || '', off: !!u.weeklyMailOff,
      photos: sum(week, o => o.count), orders: week.length, gross: sum(week, o => o.total), net: sum(week, net),
      prevNet: sum(prev, net),
      // ¿Su mejor semana? Se compara con las 26 semanas anteriores (bloques de 7 días hacia atrás).
      best: (() => { const n = sum(week, net); for (let k = 1; k <= 26; k++) { const a = start - k * 7 * DAY; if (sum(mine.filter(o => when(o) >= a && when(o) < a + 7 * DAY), net) >= n) return false; } return true; })(), buyers: buyers.length, returning, albums: newSets.length, albumPhotos: sum(newSets, s => s.photos),
      visits, star: byEv.size > 1 ? star : null, firstSales: !soldBefore.has(u.id),
    };
    r.tip = tipFor(u, st, week, newSets.length);
    out.push(r);
  }
  out.sort((a, b) => b.net - a.net);
  return { label, start, end, list: out };
}

// Un consejo por mail, el que más le sirva.
function tipFor(u, st, week, newAlbums) {
  const plan = planOf(u);
  // 1) Un plan con menos comisión le conviene (a este ritmo de ventas, ya descontado el abono).
  const next = plan === 'free' ? 'web' : plan === 'web' ? 'webdomain' : null;
  if (next && !u.courtesy) {
    const cur = planSpec(plan, st).fee, nx = planSpec(next, st);
    const fees = week.reduce((a, o) => a + (o.platformFee || 0), 0);
    const saveMonth = (fees * (1 - nx.fee / cur)) * 4.3 - nx.price;
    if (cur > nx.fee && saveMonth >= 1000) return `💡 A este ritmo, con el plan <strong>${esc(PLAN_NAMES[next])}</strong> (${nx.fee}% de comisión) te quedarían unos <strong>${money(saveMonth)} más por mes</strong>, ya descontado el abono. Lo ves en el panel, en ⭐ Planes y mi web.`;
  }
  // 2) Sin Instagram cargado.
  if (!String(u.socials?.instagram || '').trim()) return '💡 Cargá tu Instagram en 👤 Perfil y, en cada álbum, el de los clubes o el evento: cuando compartimos tus álbumes en @quieromisfotos.com.ar los etiquetamos y sus seguidores llegan a tus fotos.';
  // 3) No subió álbumes esta semana.
  if (!newAlbums) return '💡 Esta semana no subiste álbumes nuevos. Subí las fotos del finde y compartí el link en los grupos apenas termine: la gran mayoría de las visitas llega por links compartidos.';
  return '💡 Compartí el link de cada álbum en los grupos de WhatsApp del club o del evento: la gran mayoría de las visitas llega por links compartidos.';
}

const offUrl = async (env, uid) => `${apiBase(env)}/photographers/resumen-off?t=${await signToken({ typ: 'wmoff', u: uid }, env.UPLOAD_SECRET)}`;

export function phWeeklyMail(env, r, rep, off) {
  const first = (r.name || '').split(' ')[0];
  const delta = r.prevNet > 0 ? Math.round(((r.net - r.prevNet) / r.prevNet) * 100) : null;
  const badge = r.firstSales ? '🎉 <strong>¡Tus primeras ventas en Quiero Mis Fotos!</strong><br><br>'
    : r.best ? `🏆 <strong>¡Tu mejor semana desde que estás en Quiero Mis Fotos!</strong>${delta >= 10 ? (delta >= 200 ? ` Cobraste ${Math.round(r.net / r.prevNet)} veces más que la semana anterior.` : ` Cobraste ${delta}% más que la semana anterior.`) : ''}<br><br>`
    : delta !== null && delta >= 10 ? `📈 <strong>Cobraste ${delta >= 200 ? `${Math.round(r.net / r.prevNet)} veces` : `${delta}%`} más que la semana anterior.</strong> ¡Bien ahí!<br><br>` : '';
  const rows = [
    ['📸 Fotos vendidas', `${num(r.photos)} (en ${num(r.orders)} ${r.orders === 1 ? 'compra' : 'compras'})`],
    ['💰 Cobraste', `${money(r.net)} (neto)`],
    ['🙋 Compradores', `${num(r.buyers)}${r.returning ? ` (${num(r.returning)} ya te habían comprado)` : ''}`],
    ['📁 Álbumes subidos', r.albums ? `${num(r.albums)} (${num(r.albumPhotos)} fotos)` : '0'],
    ...(r.visits ? [['👀 Visitas', num(r.visits)]] : []),
    ...(r.star ? [['⭐ Álbum estrella', `${r.star.name} · ${money(r.star.total)}`]] : []),
  ];
  return {
    subject: `Tu semana: vendiste ${num(r.photos)} ${r.photos === 1 ? 'foto' : 'fotos'} 📸`,
    html: mailLayout({
      title: 'Tu semana en Quiero Mis Fotos',
      intro: `${first ? `Hola ${esc(first)}, ` : ''}esto es lo que pasó con tus fotos del ${shortDay(rep.start)} al ${shortDay(rep.end - 1)}:<br><br>${badge}`,
      rows,
      cta: { label: 'Ver mis ventas', url: panelUrl(env) },
      foot: `${r.tip}<br><br>«Cobraste» es lo que te queda después de la comisión de la plataforma y la de Mercado Pago.<br><a href="${esc(off)}" style="color:#9aa3b2">No quiero recibir este resumen</a>`,
    }),
  };
}

// ------------------------------------------------------------------ envío
export async function phWeeklyCron(env, now = Date.now(), range = null) {
  const key0 = range && `adminStats/phWeekly-${range.label}`;
  if (key0 && (await adminGet(env, key0))?.complete) return 0;
  const rep = await buildPhWeekly(env, null, now, range);
  const key = `adminStats/phWeekly-${rep.label}`;
  const prevDoc = await adminGet(env, key);
  if (prevDoc?.complete) return 0;
  const done = new Set(prevDoc?.sent || []);
  const todo = rep.list.filter(r => r.email && !r.off && !done.has(r.uid)).slice(0, 80); // tope por el plan gratis de Resend
  if (!todo.length) { await adminSet(env, key, { ...(prevDoc || {}), complete: true }); return 0; }
  const mails = [];
  for (const r of todo) mails.push({ to: r.email, ...phWeeklyMail(env, r, rep, await offUrl(env, r.uid)) });
  await sendMany(env, mails);
  await adminSet(env, key, { sentAt: new Date(), sent: [...done, ...todo.map(r => r.uid)], count: done.size + todo.length });
  return todo.length;
}

export async function phWeeklyRequest(req, env) {
  const claims = await requireUser(req, env);
  if (!isSuperadmin(claims)) throw httpError(403, 'Solo superadmin');
  const url = new URL(req.url);
  if (req.method === 'POST') {
    const { uid, week } = await req.json().catch(() => ({}));
    const rep = await buildPhWeekly(env, week || null);
    const r = rep.list.find(x => x.uid === uid) || rep.list[0];
    if (!r) throw httpError(404, 'Nadie vendió esa semana');
    const m = phWeeklyMail(env, r, rep, await offUrl(env, r.uid));
    if (!await sendMail(env, { to: claims.email, subject: `[Prueba · ${r.name}] ${m.subject}`, html: m.html })) throw httpError(502, 'Resend rechazó el envío');
    return json({ ok: true, to: claims.email, uid: r.uid });
  }
  const rep = await buildPhWeekly(env, url.searchParams.get('week') || null);
  const uid = url.searchParams.get('uid');
  if (url.searchParams.get('format') === 'html') {
    const r = rep.list.find(x => x.uid === uid) || rep.list[0];
    if (!r) return new Response('Nadie vendió esa semana', { status: 404 });
    return new Response(phWeeklyMail(env, r, rep, '#').html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
  return json({ week: rep.label, list: rep.list.map(({ email, ...r }) => ({ ...r, hasEmail: !!email })) });
}

// GET/POST /photographers/resumen-off?t=… — el GET confirma (los lectores de mail abren links solos), el POST lo aplica.
export async function phWeeklyOffPage(req, env) {
  const tok = await verifyToken(new URL(req.url).searchParams.get('t') || '', env.UPLOAD_SECRET, 'wmoff');
  const page = (title, body) => new Response(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Quiero Mis Fotos</title></head>
<body style="margin:0;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#15181e"><div style="max-width:460px;margin:40px auto;background:#fff;border-radius:16px;padding:28px 24px">
<div style="color:#ff5a1f;font-weight:800;font-size:20px;margin-bottom:14px">quieromisfotos</div><h1 style="font-size:22px;margin:0 0 10px">${esc(title)}</h1>${body}</div></body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  if (!tok?.u) return page('Link inválido', '<p>Este link no es válido. Si no querés recibir el resumen, respondé el mail que te llegó.</p>');
  if (req.method === 'POST') {
    await adminUpdate(env, `users/${tok.u}`, { weeklyMailOff: true });
    return page('Listo', `<p>No te vamos a mandar más el resumen semanal. Tus ventas las seguís viendo en <a href="${esc(panelUrl(env))}">tu panel</a>.</p>`);
  }
  return page('¿Dejar de recibir el resumen semanal?', `<p>Es el mail de los sábados con tus ventas de la semana. Los demás avisos te siguen llegando.</p>
<form method="post"><button style="background:#ff5a1f;color:#fff;border:0;border-radius:12px;padding:13px 22px;font-size:16px;font-weight:700;cursor:pointer">Sí, no quiero recibirlo</button></form>`);
}
