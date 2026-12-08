// Superadmin → 📈 Crecimiento: no muestra solo qué pasó, sino qué hacer esta semana.
//   1. Números de la semana contra la anterior (vendido, nuestro ingreso, fijo por mes, quién vendió).
//   2. Listas para actuar con WhatsApp: en riesgo, listos para pasar de plan, nuevos trabados, sin Mercado Pago.
//   3. Compras sin terminar (plata que quedó en la mesa).
//   4. Embudos: fotógrafos por mes de alta y compradores (stats/funnel).
//   5. Concentración: cuánto depende de los que más venden.
//   6. Zonas y deportes: dónde se vende y dónde hay gente esperando fotos (🔔 en eventos sin fotos).
//   7. De dónde vienen las visitas y las ventas (orders.src se guarda desde dic-2026).
// Todo se calcula en el navegador con lo que ya hay en Firestore (los volúmenes son chicos).
import { db, collection, collectionGroup, getDocs, getDoc, doc, query, where, orderBy, limit } from './fb.js';
import { $, $$, esc, fmtMoney, waLink } from './util.js';
import { planOf, planSpec, PLANS } from './data.js';
import { setActive, loadTaxonomy, ACTIVITY_TYPE } from './data.js';

const DAY = 86400_000;
const ms = t => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === 'string' ? Date.parse(t) || 0 : 0);
const sum = (l, f) => l.reduce((a, x) => a + (Number(f(x)) || 0), 0);
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const first = n => String(n || '').trim().split(/\s+/)[0] || '';
const SRC_LABEL = { whatsapp: '💬 WhatsApp', instagram: '📸 Instagram', facebook: '📘 Facebook', google: '🔎 Google', link: '🔗 Link compartido', sitio: '🏠 Desde el sitio', directo: '⌨️ Directo', otro: '❔ Otro' };

let growthTab = 'actuar';

export async function viewAdminGrowth(S) {
  const view = $('#view');
  view.innerHTML = '<h1>Crecimiento</h1><div class="spinner"></div>';
  const now = Date.now();
  const [us, os, ss, es, xs, pps, fs, funnel, sts, tax] = await Promise.all([
    getDocs(query(collection(db, 'users'), where('role', '==', 'photographer'))),
    getDocs(query(collection(db, 'orders'), orderBy('createdAt', 'desc'), limit(5000))),
    getDocs(collectionGroup(db, 'sets')).catch(() => null),
    getDocs(collection(db, 'events')).catch(() => null),
    getDocs(query(collection(db, 'extensions'), where('status', '==', 'approved'))).catch(() => null),
    getDocs(collection(db, 'planPayments')).catch(() => null),
    getDocs(collection(db, 'follows')).catch(() => null),
    getDoc(doc(db, 'stats', 'funnel')).catch(() => null),
    getDocs(collection(db, 'stats')).catch(() => null),
    loadTaxonomy().catch(() => ({ tagById: new Map() })),
  ]);
  const users = us.docs.map(d => ({ uid: d.id, ...d.data() })).filter(u => !u.demo);
  const userBy = new Map(users.map(u => [u.uid, u]));
  const privs = new Map(await Promise.all(users.map(u => getDoc(doc(db, 'userPrivate', u.uid)).then(s => [u.uid, s.data() || {}]).catch(() => [u.uid, {}]))));
  const waOf = uid => privs.get(uid)?.whatsapp || userBy.get(uid)?.socials?.whatsapp || '';
  const allOrders = os.docs.map(d => ({ id: d.id, ...d.data() }));
  const paidAt = o => ms(o.paidAt) || ms(o.createdAt);
  const sales = allOrders.filter(o => o.status === 'approved');
  const pending = allOrders.filter(o => o.status === 'pending');
  const sets = (ss?.docs || []).map(d => ({ uid: d.id, eid: d.ref.parent.parent.id, ...d.data() }));
  const events = new Map((es?.docs || []).map(d => [d.id, d.data()]));
  const exts = (xs?.docs || []).map(d => d.data());
  const planPays = (pps?.docs || []).map(d => d.data());
  const follows = (fs?.docs || []).map(d => d.data());
  const stats = (sts?.docs || []).filter(d => d.id !== 'funnel').map(d => ({ id: d.id, ...d.data() }));
  const settings = S.settings || {};

  // Ventas por fotógrafo y última actividad (última subida o venta).
  const salesBy = new Map(), lastUpload = new Map(), firstSet = new Map(), firstSale = new Map();
  for (const o of sales) {
    (salesBy.get(o.photographerUid) || salesBy.set(o.photographerUid, []).get(o.photographerUid)).push(o);
    const t = paidAt(o);
    if (!firstSale.has(o.photographerUid) || t < firstSale.get(o.photographerUid)) firstSale.set(o.photographerUid, t);
  }
  for (const s of sets) {
    const t = ms(s.lastUploadAt) || ms(s.createdAt);
    if (t > (lastUpload.get(s.uid) || 0)) lastUpload.set(s.uid, t);
    const c = ms(s.createdAt) || t;
    if (c && (!firstSet.has(s.uid) || c < firstSet.get(s.uid))) firstSet.set(s.uid, c);
  }
  const gmvIn = (uid, from, to = now) => sum((salesBy.get(uid) || []).filter(o => paidAt(o) >= from && paidAt(o) < to), o => o.total);

  // ---------------------------------------------------------------- 1. la semana
  const wk = (from, to) => {
    const l = sales.filter(o => paidAt(o) >= from && paidAt(o) < to);
    const fee = sum(l, o => o.platformFee);
    const ext = sum(exts.filter(x => ms(x.paidAt) >= from && ms(x.paidAt) < to), x => x.price);
    const plans = sum(planPays.filter(p => ms(p.at) >= from && ms(p.at) < to), p => p.amount);
    const lost = pending.filter(o => ms(o.createdAt) >= from && ms(o.createdAt) < to);
    return { gmv: sum(l, o => o.total), n: l.length, photos: sum(l, o => o.count), income: fee + ext + plans, fee, ext, plans,
      sellers: new Set(l.map(o => o.photographerUid)).size, buyers: new Set(l.map(o => o.buyerUid)).size, lost: sum(lost, o => o.total),
      newPh: users.filter(u => ms(u.createdAt) >= from && ms(u.createdAt) < to).length };
  };
  const cur = wk(now - 7 * DAY, now), prev = wk(now - 14 * DAY, now - 7 * DAY);
  const isCourtesy = u => !!u.courtesy || ms(u.proUntil) > Date.parse('2090-01-01');
  const paying = users.filter(u => planOf(u) !== 'free' && !isCourtesy(u));
  const mrr = sum(paying, u => planSpec(planOf(u), settings).price);
  const delta = (a, b, money = true) => {
    if (!b && !a) return '<span class="muted small">igual</span>';
    if (!b) return '<span class="small" style="color:var(--ok)">▲ nuevo</span>';
    const d = Math.round(((a - b) / b) * 100);
    return `<span class="small" style="color:${d >= 0 ? 'var(--ok)' : 'var(--danger)'}">${d >= 0 ? '▲' : '▼'} ${Math.abs(d)}%</span> <span class="muted small">(antes ${money ? fmtMoney(b) : b})</span>`;
  };
  const statBox = (label, val, d, note = '') => `<div class="stat"><span class="muted small">${label}</span><strong>${val}</strong><span>${d}</span>${note ? `<span class="muted small">${note}</span>` : ''}</div>`;
  const weekHtml = `
    <div class="stats">
      ${statBox('Vendido por los fotógrafos', fmtMoney(cur.gmv), delta(cur.gmv, prev.gmv), `${cur.n} ventas · ${cur.photos} fotos`)}
      ${statBox('Nuestro ingreso', fmtMoney(cur.income), delta(cur.income, prev.income), `comisiones ${fmtMoney(cur.fee)} · planes ${fmtMoney(cur.plans)} · extras ${fmtMoney(cur.ext)}`)}
      ${statBox('Fijo por mes (planes)', fmtMoney(mrr), `<span class="muted small">${paying.length} plan${paying.length === 1 ? '' : 'es'} pago${paying.length === 1 ? '' : 's'}</span>`)}
      ${statBox('Fotógrafos que vendieron', cur.sellers, delta(cur.sellers, prev.sellers, false), `${cur.buyers} compradores`)}
      ${statBox('Fotógrafos nuevos', cur.newPh, delta(cur.newPh, prev.newPh, false))}
      ${statBox('Compras sin terminar', fmtMoney(cur.lost), delta(cur.lost, prev.lost), 'carritos que no se pagaron')}
    </div>
    <p class="muted small" style="margin:4px 0 0">Últimos 7 días contra los 7 anteriores.</p>`;

  // ---------------------------------------------------------------- 2. listas para actuar
  const approved = users.filter(u => u.status === 'approved');
  const row = (u, detail, msg) => {
    const wa = waOf(u.uid);
    return `<div class="item-row"><span class="grow"><strong>${esc(u.displayName || '—')}</strong> <span class="muted small">${u.zone ? `· ${esc(u.zone)}` : ''} · ${esc(PLANS[planOf(u)]?.label || 'Gratis')}</span><br><span class="muted small">${detail}</span></span>
      ${wa ? `<a class="btn sm ok" target="_blank" rel="noopener" href="${esc(waLink(wa, msg))}">💬 Escribirle</a>` : '<span class="muted small">sin WhatsApp</span>'}</div>`;
  };
  const daysAgo = t => Math.floor((now - t) / DAY);
  // En riesgo: vendieron en los últimos 90 días y hace 14+ días que no suben nada.
  const atRisk = approved.map(u => ({ u, last: lastUpload.get(u.uid) || 0, g90: gmvIn(u.uid, now - 90 * DAY) }))
    .filter(x => x.g90 > 0 && x.last && now - x.last >= 14 * DAY).sort((a, b) => b.g90 - a.g90);
  // Listos para pasar de plan: con lo vendido en 30 días, el plan de arriba ya les convenía.
  const upgrades = [];
  for (const u of approved) {
    const p = planOf(u);
    const next = p === 'free' ? 'web' : ['web', 'lite'].includes(p) ? 'webdomain' : null;
    if (!next || isCourtesy(u)) continue;
    const g30 = gmvIn(u.uid, now - 30 * DAY);
    const a = planSpec(p, settings), b = planSpec(next, settings);
    const save = g30 * ((a.fee - b.fee) / 100) - ((b.price || 0) - (p === 'free' ? 0 : a.price || 0));
    if (g30 > 0 && save > 0) upgrades.push({ u, next, g30, save });
  }
  upgrades.sort((a, b) => b.save - a.save);
  // Nuevos trabados: se registraron hace 3+ días y nunca crearon un álbum.
  const stuck = users.filter(u => ['approved', 'pending'].includes(u.status) && !firstSet.has(u.uid) && now - ms(u.createdAt) >= 3 * DAY)
    .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  // Con fotos a la venta pero sin Mercado Pago: no pueden cobrar.
  const noMp = approved.filter(u => !u.mpConnected && sets.some(s => s.uid === u.uid && setActive(s)));
  const list = (title, hint, items) => `<div class="card stack"><h2 style="margin:0">${title} <span class="pill">${items.length}</span></h2><p class="muted small" style="margin:0">${hint}</p>
    ${items.length ? items.slice(0, 15).join('') + (items.length > 15 ? `<p class="muted small">…y ${items.length - 15} más.</p>` : '') : '<p class="muted small" style="margin:0">Nadie por ahora 👌</p>'}</div>`;
  const actHtml = [
    list('🚨 En riesgo', 'Vendían y hace 14 días o más que no suben fotos. Un mensaje a tiempo los recupera.', atRisk.map(x => row(x.u,
      `Última subida hace ${daysAgo(x.last)} días · vendió ${fmtMoney(x.g90)} en 90 días`,
      `¡Hola ${first(x.u.displayName)}! ¿Cómo va? Vimos que hace unos días no subís fotos a Quiero Mis Fotos. ¿Tenés algún evento en puerta? Si necesitás una mano con algo, avisanos 📸`))),
    list('⭐ Listos para pasar de plan', 'Con lo que vendieron en los últimos 30 días, el plan de arriba ya les convenía (menos comisión).', upgrades.map(x => row(x.u,
      `Vendió ${fmtMoney(x.g30)} en 30 días · con ${esc(PLANS[x.next]?.label || x.next)} se ahorraba ${fmtMoney(x.save)}`,
      `¡Hola ${first(x.u.displayName)}! Te venimos viendo vender muy bien 🙌 Con lo que vendiste este mes, en el plan ${PLANS[x.next]?.label || ''} te hubieras ahorrado ${fmtMoney(x.save)} de comisión. ¿Te paso los detalles?`))),
    list('🧊 Nuevos trabados', 'Se registraron hace 3 días o más y nunca crearon un álbum.', stuck.map(u => row(u,
      `Se registró hace ${daysAgo(ms(u.createdAt))} días${u.mpConnected ? ' · ya vinculó Mercado Pago' : ''}`,
      `¡Hola ${first(u.displayName)}! Soy de Quiero Mis Fotos. Vi que te registraste: ¿te ayudo a subir tu primer álbum? Es rápido y te dejo todo listo para vender 📸`))),
    list('💳 Fotos a la venta sin Mercado Pago', 'Tienen álbumes con fotos pero no vincularon Mercado Pago: los compradores no pueden pagar.', noMp.map(u => row(u,
      'Tiene álbumes vigentes con fotos',
      `¡Hola ${first(u.displayName)}! Tus fotos ya están en Quiero Mis Fotos, pero falta vincular Mercado Pago para que las puedan comprar. Se hace en un minuto desde el panel, en 💳 Mercado Pago. ¿Te ayudo?`))),
  ].join('');

  // ---------------------------------------------------------------- 3. compras sin terminar
  const lost30 = pending.filter(o => ms(o.createdAt) >= now - 30 * DAY);
  const recovered30 = lost30.filter(o => sales.some(s => s.buyerUid === o.buyerUid && s.eventId === o.eventId && ms(s.createdAt) > ms(o.createdAt)));
  const lostByPh = new Map();
  for (const o of lost30) { const g = lostByPh.get(o.photographerUid) || { name: o.photographerName, n: 0, total: 0 }; g.n++; g.total += o.total || 0; lostByPh.set(o.photographerUid, g); }
  const lostHtml = `<div class="card stack"><h2 style="margin:0">🛒 Compras sin terminar (30 días)</h2>
    <div class="stats">
      ${statBox('Quedó sin pagar', fmtMoney(sum(lost30, o => o.total)), `<span class="muted small">${lost30.length} carritos</span>`)}
      ${statBox('Después compraron igual', recovered30.length, `<span class="muted small">${pct(recovered30.length, lost30.length)}% de los carritos</span>`)}
    </div>
    <p class="muted small" style="margin:0">A quien deja el carrito sin pagar le llega un recordatorio automático por mail. Por fotógrafo:</p>
    ${[...lostByPh.values()].sort((a, b) => b.total - a.total).slice(0, 10).map(g => `<div class="item-row small"><span class="grow">${esc(g.name || '—')}</span><span class="muted">${g.n} carrito${g.n === 1 ? '' : 's'}</span>&nbsp;<strong>${fmtMoney(g.total)}</strong></div>`).join('') || '<p class="muted small">Nada pendiente.</p>'}</div>`;

  // ---------------------------------------------------------------- 4. embudos
  const months = Array.from({ length: 6 }, (_, i) => { const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); d.setMonth(d.getMonth() - 5 + i); return d.getTime(); });
  const cohorts = months.map((from, i) => {
    const to = months[i + 1] || Infinity;
    const l = users.filter(u => ms(u.createdAt) >= from && ms(u.createdAt) < to);
    return {
      label: new Date(from).toLocaleDateString('es-AR', { month: 'short', year: '2-digit' }),
      reg: l.length,
      album: l.filter(u => firstSet.has(u.uid)).length,
      sale: l.filter(u => firstSale.has(u.uid)).length,
      active: l.filter(u => (lastUpload.get(u.uid) || 0) >= now - 30 * DAY || gmvIn(u.uid, now - 30 * DAY) > 0).length,
      paid: l.filter(u => planOf(u) !== 'free' && !isCourtesy(u)).length,
    };
  });
  const cell = (n, of) => `<td>${n}${of ? ` <span class="muted small">${pct(n, of)}%</span>` : ''}</td>`;
  const fDays = funnel?.exists() ? funnel.data().days || {} : {};
  // El embudo se mide desde fines de nov-2026: el período empieza en el primer día medido (máximo 30 días).
  const fStart = Math.max(now - 30 * DAY, Math.min(now, ...Object.keys(fDays).map(d => Date.parse(`${d}T00:00:00-03:00`))));
  const fDaysN = Math.max(1, Math.round((now - fStart) / DAY));
  const fSum = step => Object.entries(fDays).filter(([d]) => Date.parse(`${d}T12:00:00-03:00`) >= fStart).reduce((a, [, v]) => a + (v[step] || 0), 0);
  // Compradores distintos que pagaron (un carrito con varios fotógrafos genera varios pedidos).
  const paid30 = new Set(sales.filter(o => paidAt(o) >= fStart).map(o => o.buyerUid)).size;
  const bStep = (label, n, base) => `<div class="item-row"><span class="grow">${label}</span><strong>${n}</strong>&nbsp;<span class="muted small" style="min-width:42px;text-align:right">${base ? pct(n, base) + '%' : ''}</span></div>`;
  const cart30 = fSum('cart');
  const funnelHtml = `
    <div class="card stack"><h2 style="margin:0">📸 Fotógrafos por mes de alta</h2>
      <p class="muted small" style="margin:0">De cada mes de registro: cuántos crearon un álbum, vendieron, siguen activos (subieron o vendieron en 30 días) y pagan plan. Ahí se ve dónde se pierden.</p>
      <div class="table-wrap"><table class="list"><tr><th>Alta</th><th>Registrados</th><th>Primer álbum</th><th>Primera venta</th><th>Activos hoy</th><th>Plan pago</th></tr>
      ${cohorts.slice(Math.max(0, cohorts.findIndex(c => c.reg > 0))).map(c => `<tr><td>${esc(c.label)}</td><td>${c.reg}</td>${cell(c.album, c.reg)}${cell(c.sale, c.reg)}${cell(c.active, c.reg)}${cell(c.paid, c.reg)}</tr>`).join('')}</table></div></div>
    <div class="card stack"><h2 style="margin:0">🛍️ Compradores (últimos ${fDaysN} días)</h2>
      <p class="muted small" style="margin:0">Personas (una vez cada 6 horas) en cada paso de la compra. Se mide desde fines de noviembre de 2026.</p>
      ${bStep('Abrieron el carrito', cart30, 0)}
      ${bStep('Dejaron su contacto', fSum('contact'), cart30)}
      ${bStep('Tocaron Pagar', fSum('pay'), cart30)}
      ${bStep('Volvieron de Mercado Pago sin pagar', fSum('back'), cart30)}
      ${bStep('Compradores que pagaron', paid30, cart30)}
    </div>`;

  // ---------------------------------------------------------------- 5. concentración
  const conc = days => {
    const by = new Map();
    for (const o of sales.filter(o => paidAt(o) >= now - days * DAY)) by.set(o.photographerUid, (by.get(o.photographerUid) || 0) + (o.total || 0));
    const arr = [...by.entries()].sort((a, b) => b[1] - a[1]);
    const total = sum(arr, x => x[1]);
    let acc = 0, n80 = 0;
    for (const [, v] of arr) { if (acc >= total * 0.8) break; acc += v; n80++; }
    return { total, sellers: arr.length, top3: pct(sum(arr.slice(0, 3), x => x[1]), total), n80, top: arr.slice(0, 5) };
  };
  const c30 = conc(30), c90 = conc(90);
  const concHtml = `<div class="card stack"><h2 style="margin:0">⚖️ Concentración</h2>
    <p class="muted small" style="margin:0">Cuánto de lo vendido depende de los que más venden. Si baja, la base crece y el negocio depende menos de pocos.</p>
    <div class="stats">
      ${statBox('Top 3 · 30 días', `${c30.top3}%`, `<span class="muted small">de ${fmtMoney(c30.total)} · ${c30.sellers} vendieron</span>`)}
      ${statBox('Top 3 · 90 días', `${c90.top3}%`, `<span class="muted small">de ${fmtMoney(c90.total)} · ${c90.sellers} vendieron</span>`)}
      ${statBox('Hacen el 80% (90 días)', c90.n80, `<span class="muted small">fotógrafo${c90.n80 === 1 ? '' : 's'}</span>`)}
    </div>
    ${c90.top.map(([uid, v]) => `<div class="item-row small"><span class="grow">${esc(userBy.get(uid)?.displayName || uid)}</span><span class="muted">${pct(v, c90.total)}%</span>&nbsp;<strong>${fmtMoney(v)}</strong></div>`).join('')}</div>`;

  // ---------------------------------------------------------------- 6. zonas y deportes
  const followersBy = new Map();
  for (const f of follows) for (const eid of f.events || []) followersBy.set(eid, (followersBy.get(eid) || 0) + 1);
  const viewsBy = new Map(stats.map(s => [s.id, s.views || 0]));
  const sports = tag => tag?.typeId === ACTIVITY_TYPE;
  const sportOf = ev => (ev?.tagIds || []).map(id => tax.tagById?.get(id)).find(sports)?.name || 'Sin actividad';
  const cityOf = ev => String(ev?.city || '').trim() || 'Sin ciudad';
  const sales90 = sales.filter(o => paidAt(o) >= now - 90 * DAY);
  const agg = keyOf => {
    const m = new Map();
    const g = k => m.get(k) || m.set(k, { k, gmv: 0, n: 0, events: new Set(), waiting: 0 }).get(k);
    for (const o of sales90) { const x = g(keyOf(events.get(o.eventId))); x.gmv += o.total || 0; x.n++; x.events.add(o.eventId); }
    for (const [eid, ev] of events) if ((ev.photoCount || 0) === 0 && followersBy.get(eid)) g(keyOf(ev)).waiting += followersBy.get(eid);
    return [...m.values()].sort((a, b) => b.gmv - a.gmv || b.waiting - a.waiting);
  };
  const phByCity = new Map();
  for (const u of approved) { const c = String(u.zone || '').trim() || 'Sin ciudad'; phByCity.set(c, (phByCity.get(c) || 0) + 1); }
  const aggTable = (rows, first, withPh) => `<div class="table-wrap"><table class="list"><tr><th>${first}</th><th>Vendido (90 d)</th><th>Ventas</th><th>Eventos con ventas</th>${withPh ? '<th>Fotógrafos</th>' : ''}<th title="Personas que tocaron 🔔 en eventos todavía sin fotos">🔔 Esperando fotos</th></tr>
    ${rows.slice(0, 15).map(r => `<tr><td>${esc(r.k)}</td><td>${fmtMoney(r.gmv)}</td><td>${r.n}</td><td>${r.events.size}</td>${withPh ? `<td>${phByCity.get(r.k) || 0}</td>` : ''}<td>${r.waiting ? `<strong>${r.waiting}</strong>` : '0'}</td></tr>`).join('')}</table></div>`;
  const waitingEvents = [...events.entries()].filter(([eid, ev]) => (ev.photoCount || 0) === 0 && (followersBy.get(eid) || viewsBy.get(eid)))
    .map(([eid, ev]) => ({ eid, ev, f: followersBy.get(eid) || 0, v: viewsBy.get(eid) || 0 })).sort((a, b) => b.f - a.f || b.v - a.v).slice(0, 10);
  const mapHtml = `
    <div class="card stack"><h2 style="margin:0">📍 Por ciudad</h2>${aggTable(agg(cityOf), 'Ciudad', true)}</div>
    <div class="card stack"><h2 style="margin:0">🏅 Por actividad</h2>${aggTable(agg(sportOf), 'Actividad', false)}</div>
    <div class="card stack"><h2 style="margin:0">⏳ Eventos con gente esperando y sin fotos</h2>
      <p class="muted small" style="margin:0">Demanda sin cubrir: hay que conseguir un fotógrafo o empujar al que lo tiene.</p>
      ${waitingEvents.length ? waitingEvents.map(x => `<div class="item-row small"><span class="grow"><a target="_blank" href="index.html#/evento/${esc(x.eid)}">${esc(x.ev.name || x.eid)}</a> <span class="muted">· ${esc(cityOf(x.ev))} · ${esc(sportOf(x.ev))}</span></span><span>🔔 ${x.f} · 👁️ ${x.v}</span></div>`).join('') : '<p class="muted small">Ninguno por ahora.</p>'}</div>`;

  // ---------------------------------------------------------------- 7. origen
  const visitsSrc = new Map();
  for (const s of stats) for (const [k, v] of Object.entries(s.src || {})) visitsSrc.set(k, (visitsSrc.get(k) || 0) + (v || 0));
  const visitsTotal = sum([...visitsSrc.values()], x => x);
  const salesSrc = new Map();
  const tracked = sales.filter(o => o.src);
  for (const o of tracked) { const g = salesSrc.get(o.src) || { n: 0, gmv: 0 }; g.n++; g.gmv += o.total || 0; salesSrc.set(o.src, g); }
  const trackedGmv = sum(tracked, o => o.total);
  const bar = (label, v, total, extra = '') => `<div class="stack" style="gap:2px"><div class="row small" style="justify-content:space-between"><span>${label}</span><span>${extra}<strong>${pct(v, total)}%</strong></span></div><div class="meter"><span style="width:${pct(v, total)}%"></span></div></div>`;
  const srcHtml = `
    <div class="card stack"><h2 style="margin:0">💰 Ventas por origen</h2>
      ${tracked.length ? [...salesSrc.entries()].sort((a, b) => b[1].gmv - a[1].gmv).map(([k, g]) => bar(SRC_LABEL[k] || k, g.gmv, trackedGmv, `<span class="muted">${g.n} · ${fmtMoney(g.gmv)}</span> · `)).join('')
        : '<p class="muted small" style="margin:0">Se empezó a registrar el origen de cada compra en diciembre de 2026: en unos días se va llenando.</p>'}</div>
    <div class="card stack"><h2 style="margin:0">👁️ Visitas a eventos por origen (desde siempre)</h2>
      <p class="muted small" style="margin:0">${visitsTotal.toLocaleString('es-AR')} visitas. "Link compartido" es cuando el fotógrafo comparte su link (WhatsApp casi nunca dice de dónde viene).</p>
      ${[...visitsSrc.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => bar(SRC_LABEL[k] || k, v, visitsTotal, `<span class="muted">${v.toLocaleString('es-AR')}</span> · `)).join('')}</div>`;

  // ---------------------------------------------------------------- pantalla
  const tabs = [['actuar', `🎯 Para hacer (${atRisk.length + upgrades.length + stuck.length + noMp.length})`], ['embudo', '🔻 Embudos'], ['mapa', '📍 Zonas y deportes'], ['origen', '📣 Origen'], ['concentracion', '⚖️ Concentración']];
  const bodies = { actuar: actHtml + lostHtml, embudo: funnelHtml, mapa: mapHtml, origen: srcHtml, concentracion: concHtml };
  if (!bodies[growthTab]) growthTab = 'actuar';
  view.innerHTML = `
    <h1 style="margin-bottom:6px">📈 Crecimiento</h1>
    <p class="muted small" style="margin:0 0 12px">Qué está pasando y, sobre todo, qué hacer esta semana.</p>
    <div class="card stack"><h2 style="margin:0">Esta semana</h2>${weekHtml}</div>
    <div class="tabs" style="flex-wrap:wrap;margin:14px 0">${tabs.map(([k, l]) => `<button class="chip ${growthTab === k ? 'on' : ''}" data-gtab="${k}">${l}</button>`).join('')}</div>
    <div class="stack" id="g-body">${bodies[growthTab]}</div>`;
  // Cambiar de pestaña no vuelve a leer todo: ya está calculado.
  $$('[data-gtab]').forEach(b => b.onclick = () => {
    growthTab = b.dataset.gtab;
    $$('[data-gtab]').forEach(x => x.classList.toggle('on', x === b));
    $('#g-body').innerHTML = bodies[growthTab];
  });
}
