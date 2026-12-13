// Sitio público: inicio con filtros, página de evento y perfil de fotógrafo.
import {
  db, collection, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter, Timestamp,
} from './fb.js';
import { API_BASE } from './api.js';
import {
  $, $$, esc, fmtDate, parseHash, queryWords, avatarHtml, coverHtml, SOCIALS, toast, errMsg, waLink, normalize, todayIso,
} from './util.js';
import { initTheme } from './theme.js';
import { loadTaxonomy, tagPills, loadSettings, isFeatured, portfolioLimit, rulesFor, GEAR_TYPES, GEAR_PLURAL, hasWeb, siteUrlOf } from './data.js';
import { openViewer } from './viewer.js';
import { renderCancel } from './cancel-view.js';
import { drawRecentBar, recentOrdersHtml, renderRecover } from './recent-orders.js';
import { mountGallery } from './gallery.js';
import { renderCart } from './cart-view.js';
import { renderAccount, useAccessLink } from './account.js';
import { renderOrder } from './order-view.js';
import { maybeShowIntro } from './intro.js';
import { initRefresh } from './refresh.js';
import { shareLink, eventUrl } from './share.js';
import { cart } from './cart.js';
import { renderCalendar } from './calendar.js';
import { renderPhotographerLanding } from './landing.js';
import { myFollows, toggleFollow } from './follows.js';
import { trackEventView, trackProfileView } from './stats.js';
import { auth } from './fb.js';
import { prvSlug } from './private-album.js';

const updateCartBadge = () => {
  const n = cart.count();
  const el = document.getElementById('cart-count');
  el.textContent = n;
  el.classList.toggle('hidden', !n);
};
window.addEventListener('cart:change', updateCartBadge);
updateCartBadge();

const app = $('#app');
const PAGE = 24;

maybeShowIntro();
initRefresh();
initTheme();
initWaNotice();

// Antes de abrir NUESTRO WhatsApp aclaramos que somos la plataforma, no los fotógrafos
// (la gente nos escribía pidiendo fotos como si las hubiéramos sacado nosotros).
function initWaNotice() {
  document.addEventListener('click', e => {
    const a = e.target.closest?.('a[href*="wa.me/5493424856528"]');
    if (!a || a.dataset.waOk) return;
    e.preventDefault();
    const dlg = document.createElement('dialog');
    dlg.className = 'wa-notice';
    dlg.innerHTML = `
      <div class="dlg-head"><h2>Antes de escribirnos</h2></div>
      <div class="dlg-body">
        <p style="margin:0"><strong>Quiero Mis Fotos es una plataforma intermediaria</strong> entre los fotógrafos y sus clientes. <strong>No somos los fotógrafos</strong>: no sacamos las fotos ni tenemos las de ningún evento.</p>
        <p style="margin:0">Si buscás tus fotos o querés pedirle algo a un fotógrafo, escribile directamente a él desde su perfil o el álbum del evento.</p>
        <p class="muted small" style="margin:0">Por WhatsApp te ayudamos con problemas de pago o descarga en la plataforma, o si querés dejarnos una sugerencia.</p>
      </div>
      <div class="dlg-foot"><button class="btn" data-x>Volver</button><a class="btn primary" target="_blank" rel="noopener" data-wa-ok="1" href="${esc(a.href)}">Entendido, escribir</a></div>`;
    document.body.appendChild(dlg);
    const close = () => { dlg.close(); dlg.remove(); };
    dlg.querySelector('[data-x]').onclick = close;
    dlg.querySelector('[data-wa-ok]').addEventListener('click', () => setTimeout(close, 0));
    dlg.addEventListener('cancel', e2 => { e2.preventDefault(); close(); });
    dlg.showModal();
  });
}
// El directorio de fotógrafos se muestra en el menú solo si el superadmin lo activa (Plataforma).
loadSettings().then(st => document.querySelectorAll('[data-dir-link]').forEach(a => { a.hidden = !st.showDirectory; })).catch(() => {});
window.addEventListener('hashchange', route);
// Al ingresar/salir se re-dibujan las vistas que dependen de la cuenta.
window.addEventListener('account:change', () => { const p = parseHash().parts[0]; if (p === 'cuenta' || p === 'carrito' || p === 'pedido') route(); });
route();

function route() {
  const { parts } = parseHash();
  document.title = 'Quiero Mis Fotos';
  window.scrollTo(0, 0);
  // Si una pantalla falla (sin conexión, Firestore caído), se avisa con "Reintentar" en vez de quedar cargando.
  const run = fn => Promise.resolve().then(fn).catch(e => {
    console.error(e);
    app.innerHTML = `<div class="empty"><h2>No pudimos cargar esta página</h2><p class="muted">Revisá tu conexión y probá de nuevo.</p><button class="btn primary" id="retry-route">Reintentar</button></div>`;
    $('#retry-route').onclick = route;
  });
  drawRecentBar(parts[0]); // compras de este dispositivo que todavía no abrió pagadas
  if (parts[0] === 'evento' && parts[1]) return run(() => renderEvent(parts[1]));
  if (parts[0] === 'f' && parts[1]) return run(() => renderProfile(parts[1]));
  if (parts[0] === 'a' && parts[1]) return run(async () => (await import('./delivery-view.js')).renderDelivery(app, parts[1], parseHash().query));
  if (parts[0] === 'carrito') return run(() => renderCart(app));
  if (parts[0] === 'cuenta') return run(async () => { await renderAccount(app); app.insertAdjacentHTML('beforeend', recentOrdersHtml()); });
  if (parts[0] === 'recuperar') return run(() => renderRecover(app));
  if (parts[0] === 'acceso' && parts[1]) return run(() => useAccessLink(app, parts[1]));
  if (parts[0] === 'pedido' && parts[1]) return run(() => renderOrder(app, parts[1], parseHash().query));
  if (parts[0] === 'fotografos') return run(renderDirectory);
  if (parts[0] === 'calendario') return run(() => renderCalendar(app));
  if (parts[0] === 'soy-fotografo') return run(() => renderPhotographerLanding(app));
  if (parts[0] === 'arrepentimiento') return run(() => renderCancel(app));
  return run(renderHome);
}

// ---------------------------------------------------------------- inicio
const filters = { q: '', from: '', to: '', tags: {} }; // tags: { typeId: tagId }
let cursor = null;
let loading = false;

async function renderHome() {
  const tax = await loadTaxonomy();
  app.innerHTML = `
    <section style="margin-bottom:18px">
      <h1>Encontrá tus fotos</h1>
      <p class="muted">Buscá el evento donde participaste y comprá tus fotos en alta calidad.</p>
    </section>
    <div class="filters ${(Object.values(filters.tags).filter(Boolean).length + (filters.from ? 1 : 0) + (filters.to ? 1 : 0)) ? 'open' : ''}" id="home-filters">
      <input class="search" type="search" id="f-q" placeholder="Buscá tu evento, club o lugar" aria-label="Buscar evento" value="${esc(filters.q)}">
      <button type="button" class="btn more-filters" id="f-more" aria-expanded="false">⚙️ Filtros${(Object.values(filters.tags).filter(Boolean).length + (filters.from ? 1 : 0) + (filters.to ? 1 : 0)) ? ` (${(Object.values(filters.tags).filter(Boolean).length + (filters.from ? 1 : 0) + (filters.to ? 1 : 0))})` : ''}</button>
      ${tax.types.map(t => `
        <select data-type="${t.id}">
          <option value="">${esc(t.name)}: todos</option>
          ${tax.tags.filter(g => g.typeId === t.id).map(g =>
            `<option value="${g.id}" ${filters.tags[t.id] === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
        </select>`).join('')}
      <div class="dates">
        <input type="date" id="f-from" value="${filters.from}" title="Desde" aria-label="Desde">
        <input type="date" id="f-to" value="${filters.to}" title="Hasta" aria-label="Hasta">
      </div>
    </div>
    <section id="upcoming"></section>
    <div id="results" class="events-grid"></div>
    <div id="more" class="row" style="justify-content:center;margin-top:20px"></div>`;

  const reload = () => { cursor = null; $('#results').innerHTML = ''; loadEvents(tax); drawUpcoming(tax); };
  let t;
  $('#f-more').onclick = e => { const open = $('#home-filters').classList.toggle('open'); e.currentTarget.setAttribute('aria-expanded', open); };
  $('#f-q').addEventListener('input', e => { clearTimeout(t); t = setTimeout(() => { filters.q = e.target.value; reload(); }, 350); });
  $('#f-from').addEventListener('change', e => { filters.from = e.target.value; reload(); });
  $('#f-to').addEventListener('change', e => { filters.to = e.target.value; reload(); });
  app.querySelectorAll('select[data-type]').forEach(s => s.addEventListener('change', () => {
    if (s.value) filters.tags[s.dataset.type] = s.value; else delete filters.tags[s.dataset.type];
    reload();
  }));
  reload();
}

async function loadEvents(tax) {
  if (loading) return;
  loading = true;
  const results = $('#results');
  const more = $('#more');
  more.innerHTML = '<div class="spinner" style="margin:10px auto"></div>';

  const words = queryWords(filters.q);
  const tagIds = Object.values(filters.tags);
  const cons = [where('status', '==', 'published')];
  // Firestore admite un solo array-contains por consulta: el resto se filtra en el cliente.
  if (words.length) cons.push(where('searchTokens', 'array-contains', words[0]));
  else if (tagIds.length) cons.push(where('tagIds', 'array-contains', tagIds[0]));
  if (filters.from) cons.push(where('date', '>=', filters.from));
  if (filters.to) cons.push(where('date', '<=', filters.to));
  // Sin fechas elegidas, los eventos futuros van en "Próximos eventos" (arriba) y acá solo los que ya pasaron.
  else if (!filters.from) cons.push(where('date', '<=', todayIso()));
  cons.push(orderBy('date', 'desc'));
  if (cursor) cons.push(startAfter(cursor));
  cons.push(limit(PAGE));

  try {
    const snap = await getDocs(query(collection(db, 'events'), ...cons));
    cursor = snap.docs[snap.docs.length - 1] || cursor;
    // Los que ya pasaron y no tienen fotos no se listan (siguen entrando por su link y en el calendario).
    const evs = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(ev =>
      (ev.photoCount > 0 || (ev.date || '') >= todayIso()) &&
      tagIds.every(id => (ev.tagIds || []).includes(id)) &&
      words.every(w => (ev.searchTokens || []).includes(w)));
    results.insertAdjacentHTML('beforeend', evs.map(ev => eventCard(ev, tax)).join(''));
    if (!results.children.length && snap.docs.length < PAGE) {
      results.innerHTML = `<div class="empty" style="grid-column:1/-1">No encontramos eventos con esos filtros.</div>`;
    }
    more.innerHTML = snap.docs.length === PAGE ? '<button class="btn" id="load-more">Ver más eventos</button>' : '';
    $('#load-more')?.addEventListener('click', () => loadEvents(tax));
  } catch (e) {
    more.innerHTML = '';
    results.innerHTML = `<div class="empty" style="grid-column:1/-1">No se pudieron cargar los eventos.<br><span class="small">${esc(errMsg(e))}</span></div>`;
  } finally {
    loading = false;
  }
}

// Próximos eventos (fecha futura), solo con el buscador sin filtros.
async function drawUpcoming(tax) {
  const box = $('#upcoming');
  if (!box) return;
  const clean = !filters.q && !filters.from && !filters.to && !Object.keys(filters.tags).length;
  if (!clean) { box.innerHTML = ''; return; }
  try {
    const snap = await getDocs(query(collection(db, 'events'), where('status', '==', 'published'), where('date', '>', todayIso()), orderBy('date'), limit(8)));
    const evs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    box.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:10px">
        <h2 style="margin:0">📅 Próximos eventos</h2><a class="btn sm" href="#/calendario">Ver calendario</a></div>
      ${evs.length ? `<div class="upcoming-row">${evs.map(ev => eventCard(ev, tax)).join('')}</div>`
        : '<p class="muted small">Todavía no hay eventos próximos cargados. <a href="#/calendario">Ver el calendario</a></p>'}
      <h2 style="margin:22px 0 10px">Eventos con fotos</h2>`;
  } catch { box.innerHTML = ''; }
}

export const isUpcoming = ev => !!ev.date && ev.date > todayIso();

// Días que le quedan a la venta del evento (ev.saleUntil lo mantiene el Worker): "Quedan 5 días", "Último día".
function saleLeftHtml(ev) {
  const until = ev.saleUntil?.toMillis?.() || 0;
  if (!until || !(ev.photoCount > 0)) return '';
  const days = Math.ceil((until - Date.now()) / 86400000);
  if (days <= 0) return '';
  return `<span class="muted small">⏳ ${days === 1 ? 'Último día para comprarlas' : `Quedan ${days} días para comprarlas`}</span>`;
}

function eventCard(ev, tax) {
  const tags = tagPills(ev.tagIds, tax, 3);
  return `
    <a class="event-card" href="#/evento/${ev.id}">
      ${coverHtml(ev, isUpcoming(ev) ? '📅 Próximamente' : '')}
      <div class="body">
        <span class="date">${esc(fmtDate(ev.date))}${ev.photoCount > 0 ? ` <span class="ev-count">· ${ev.photoCount.toLocaleString('es-AR')} foto${ev.photoCount === 1 ? '' : 's'}</span>` : ''}</span>
        <span class="name">${esc(ev.name)}</span>
        ${ev.location ? `<span class="muted small">📍 ${esc(ev.location)}</span>` : ''}
        ${(ev.photographerNames || []).length ? `<span class="muted small">📷 ${esc(ev.photographerNames.join(', '))}</span>` : ''}
        ${saleLeftHtml(ev)}
        ${tags.length ? `<div class="pills">${tags.map(t => `<span class="pill">${esc(t.name)}</span>`).join('')}</div>` : ''}
      </div>
    </a>`;
}

// ---------------------------------------------------------------- evento
async function renderEvent(id) {
  app.innerHTML = '<div class="spinner"></div>';
  let ev;
  // Álbum privado al que ya se entró en este dispositivo: el permiso es de la cuenta (o invitado), que tarda en cargar.
  const slug = prvSlug(id);
  if (slug) await auth.authStateReady().catch(() => {});
  try {
    const snap = await getDoc(doc(db, 'events', id));
    if (!snap.exists()) throw new Error('not-found');
    ev = { id, ...snap.data() };
  } catch (e) {
    // Sin permiso = borrador o inexistente. Otro error (conexión) lo muestra route() con "Reintentar".
    if (e.message !== 'not-found' && e.code !== 'permission-denied') throw e;
    // Privado: venció el permiso o cambió la cuenta → se vuelve a entrar con el link (pide la clave si hace falta).
    if (slug && e.code === 'permission-denied') { location.replace(`#/a/${encodeURIComponent(slug)}`); return; }
    app.innerHTML = `<div class="empty"><h2>Evento no encontrado</h2><p>Puede que todavía no esté publicado.</p><a class="btn" href="#/">Volver al inicio</a></div>`;
    return;
  }
  const [tax, setsSnap] = await Promise.all([
    loadTaxonomy(), getDocs(collection(db, 'events', id, 'sets')).catch(() => null),
  ]);
  const sets = new Map((setsSnap?.docs || []).map(d => [d.id, d.data()]));
  const photographers = await loadUsers(ev.photographerUids || [], sets);
  const tags = tagPills(ev.tagIds, tax);
  document.title = `${ev.name} · Quiero Mis Fotos`;
  if (!ev.demo) trackEventView(ev.id);
  const priv = ev.status === 'private';
  if (priv && !document.querySelector('meta[name=robots][data-dlv]')) document.head.insertAdjacentHTML('beforeend', '<meta name="robots" content="noindex, nofollow" data-dlv>');

  app.innerHTML = `
    ${priv ? '<span class="muted small">🔒 Álbum privado: solo entra quien tiene el link y la clave</span>' : '<a href="#/" class="muted small" style="text-decoration:none">← Todos los eventos</a>'}
    <div class="event-hero" style="margin-top:10px">
      <div class="cover">
        ${ev.coverUrl || ev.autoCoverUrl ? `<img src="${esc(ev.coverUrl || ev.autoCoverUrl)}" alt="">` : ''}
        <div class="hero-actions ${priv ? 'hidden' : ''}">
          <button class="btn sm hero-btn" id="ev-follow">🔔 Avisarme</button>
          <button class="btn sm hero-btn" id="ev-share">🔗 Compartir</button>
        </div>
        <div class="meta">
          <h1>${esc(ev.name)}</h1>
          <div>${esc(fmtDate(ev.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))}${ev.location ? ` · 📍 ${esc(ev.location)}` : ''}</div>
          ${photographers.some(p => !p.paused) ? `<div class="hero-people">${photographers.filter(p => !p.paused).map(p => `<a class="hero-person" href="#/f/${esc(p.slug)}" title="Ver perfil de ${esc(p.displayName)}">${avatarHtml(p)}<span><strong>${esc(p.displayName)}</strong>${p.zone ? `<small>${esc(p.zone)}</small>` : ''}</span></a>`).join('')}</div>` : ''}
        </div>
      </div>
    </div>
    ${tags.length ? `<div class="pills" style="margin-bottom:18px">${tags.map(t => `<span class="pill accent">${esc(t.name)}</span>`).join('')}</div>` : ''}
    ${ev.demo ? '<div class="notice warn">👀 <strong>Evento de ejemplo.</strong> Está para que veas cómo funciona la plataforma: podés ver las fotos y armar el carrito, pero no se pueden comprar.</div>' : ''}
    <section class="card gallery-card">
      <h2>Fotos</h2>
      <div id="gallery"></div>
    </section>`;
  mountGallery($('#gallery'), {
    ev, photographers, sets, initialUid: parseHash().query.get('f') || '', initialPhoto: parseHash().query.get('foto') || '', initialBib: parseHash().query.get('dorsal') || '',
    // Sin portada cargada: se usa la primera foto del álbum en vez del degradado.
    onFirstPhoto: p => {
      const c = $('.event-hero .cover');
      if (ev.coverUrl || !c || c.querySelector(':scope > img') || !p.previewUrl) return;
      c.insertAdjacentHTML('afterbegin', `<img src="${esc(p.previewUrl)}" alt="">`);
    },
  });
  $('#ev-share').onclick = () => shareLink({ title: ev.name, text: `📸 Fotos de ${ev.name} en Quiero Mis Fotos:`, url: eventUrl(ev.id) });
  // Aviso cuando suban las fotos.
  const fb = $('#ev-follow');
  const drawFollow = on => { fb.textContent = on ? '🔔 Te avisamos' : '🔔 Avisarme'; fb.classList.toggle('on', on); fb.title = on ? 'Te avisamos cuando suban fotos. Tocá para cancelar.' : 'Te avisamos cuando suban las fotos'; };
  myFollows().then(f => drawFollow(f.events.has(ev.id))).catch(() => {});
  fb.onclick = async () => { fb.disabled = true; drawFollow(await toggleFollow('events', ev.id, ev.name)); fb.disabled = false; };
}

// Plan Empresas: su equipo de fotógrafos (copia pública que mantiene el Worker).
function teamHtml(user, settings) {
  const team = (user.teamPublic || []).filter(m => m.name);
  if (!team.length || !rulesFor(user, settings).team) return '';
  return `
    <section class="card" style="margin-bottom:22px">
      <h2>👥 Nuestro equipo</h2>
      <div class="people">${team.map(m => {
        const inner = `${avatarHtml({ displayName: m.name, avatarUrl: m.avatarUrl })}<span>${esc(m.name)}</span>`;
        return m.linkable && m.slug ? `<a class="person" href="#/f/${esc(m.slug)}">${inner}</a>` : `<span class="person">${inner}</span>`;
      }).join('')}</div>
    </section>`;
}

function gearHtml(gear) {
  const items = (gear || []).filter(g => g.name);
  if (!items.length) return '';
  const groups = GEAR_TYPES.map(t => [t, items.filter(g => (GEAR_TYPES.includes(g.type) ? g.type : 'Otro') === t)]).filter(([, l]) => l.length);
  return `
    <section class="card" style="margin-bottom:22px">
      <h2>📷 Cámaras y equipo</h2>
      <div class="gear-list">${groups.map(([t, l]) => `
        <div><div class="muted small" style="font-weight:700;text-transform:uppercase;letter-spacing:.04em">${esc(l.length > 1 ? GEAR_PLURAL[t] : t)}</div>
          ${l.map(g => `<div>${esc(g.name)}</div>`).join('')}</div>`).join('')}
      </div>
    </section>`;
}

async function loadPortfolio(user, settings) {
  const box = $('#p-portfolio');
  try {
    const snap = await getDocs(query(collection(db, 'portfolio'), where('photographerUid', '==', user.uid)));
    const max = portfolioLimit(user, settings);
    const items = snap.docs.map(d => d.data()).filter(p => p.slot < max)
      .sort((a, b) => (a.order || 0) - (b.order || 0) || a.slot - b.slot);
    if (!items.length) return;
    box.innerHTML = `<h2>Portfolio</h2><div class="gallery" style="margin-bottom:26px">${items.map((p, i) =>
      `<div class="g-item" data-i="${i}" role="button" tabindex="0"><img src="${esc(p.thumbUrl)}" alt="${esc(p.caption || '')}" loading="lazy"></div>`).join('')}</div>`;
    const open = i => openViewer({
      index: i, src: k => items[k].url, count: () => items.length,
      footer: (k, el) => { el.innerHTML = `<span class="small">${esc(items[k].caption || '')}</span><span class="muted small">Portfolio · no disponible para compra</span>`; },
    });
    $$('.g-item', box).forEach(el => {
      el.onclick = () => open(+el.dataset.i);
      el.onkeydown = e => { if (e.key === 'Enter') open(+el.dataset.i); };
    });
  } catch { /* sin portfolio */ }
}

// ---------------------------------------------------------------- directorio
// Lista de fotógrafos: la arma el Worker (cacheada 10 minutos) para no leer cientos de perfiles en cada visita.
// Si el Worker no responde, se lee de la base como antes.
async function loadDirectory() {
  try {
    const res = await fetch(`${API_BASE}/directory`);
    if (!res.ok) throw new Error(String(res.status));
    const { users } = await res.json();
    return users.map(u => ({ ...u, role: 'photographer', proUntil: u.proUntilMs ? Timestamp.fromMillis(u.proUntilMs) : null }));
  } catch {
    const snap = await getDocs(query(collection(db, 'users'), where('status', '==', 'approved'), limit(500))).catch(() => null);
    return (snap?.docs || []).map(d => ({ uid: d.id, ...d.data() })).filter(u => u.role === 'photographer');
  }
}

async function renderDirectory() {
  document.title = 'Fotógrafos · Quiero Mis Fotos';
  app.innerHTML = '<div class="spinner"></div>';
  const [tax, snap, settings] = await Promise.all([
    loadTaxonomy(),
    loadDirectory(),
    loadSettings(),
  ]);
  const featured = u => isFeatured(u, settings);
  const all = snap;
  const sportType = tax.types.find(t => t.id === 'deporte') || tax.types.find(t => ['deporte', 'actividad'].includes(normalize(t.name)));
  const sports = sportType ? tax.tags.filter(g => g.typeId === sportType.id) : [];
  const f = { q: '', sport: '', service: '' };

  app.innerHTML = `
    <h1>Fotógrafos</h1>
    <p class="muted">Encontrá un fotógrafo para tu evento, partido o sesión y pedile presupuesto.</p>
    <div class="filters">
      <input class="search" type="text" id="d-q" placeholder="Buscar por nombre o zona…">
      ${sports.length ? `<select id="d-sport"><option value="">Actividad: todas</option>${sports.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select>` : ''}
      <select id="d-service"><option value="">Tipo de trabajo: todos</option>${['Deportes', 'Eventos sociales', 'Retratos / books', 'Institucional', 'Producto', 'Video'].map(v => `<option>${esc(v)}</option>`).join('')}</select>
    </div>
    <div id="d-list" class="dir-grid"></div>`;

  const draw = () => {
    const words = normalize(f.q).split(/\s+/).filter(Boolean);
    const list = all.filter(u =>
      (!f.sport || (u.specialties || []).includes(f.sport)) &&
      (!f.service || (u.services || []).includes(f.service)) &&
      words.every(w => normalize(`${u.displayName} ${u.zone} ${u.workZones || ''}`).includes(w)))
      .sort((a, b) => (featured(b) - featured(a)) || a.displayName.localeCompare(b.displayName, 'es'));
    $('#d-list').innerHTML = list.length ? list.map(u => {
      const sp = (u.specialties || []).map(id => tax.tagById.get(id)).filter(Boolean).slice(0, 4);
      return `
        <div class="dir-card ${featured(u) ? 'pro' : ''}">
          <a class="row" href="#/f/${esc(u.slug)}" style="text-decoration:none;flex-wrap:nowrap">${avatarHtml(u)}
            <span style="min-width:0"><strong>${esc(u.displayName)}</strong>${featured(u) ? ' <span class="pill accent">⭐ Destacado</span>' : ''}${u.demo ? ' <span class="pill warn">Ejemplo</span>' : ''}<br>
            <span class="muted small">${esc(u.zone || '')}</span></span></a>
          ${sp.length || u.services?.length ? `<div class="pills">${sp.map(t => `<span class="pill accent">${esc(t.name)}</span>`).join('')}${(u.services || []).slice(0, 3).map(v => `<span class="pill">${esc(v)}</span>`).join('')}</div>` : ''}
          <div class="row" style="margin-top:auto">
            <a class="btn sm" href="#/f/${esc(u.slug)}">Ver perfil</a>
            ${u.demo ? '<button class="btn sm primary" data-demo-quote>💬 Presupuesto</button>' : u.socials?.whatsapp ? `<a class="btn sm primary" target="_blank" rel="noopener" href="${esc(waLink(u.socials.whatsapp, `¡Hola ${u.displayName}! Te encontré en Quiero Mis Fotos y quería pedirte un presupuesto para `))}">💬 Presupuesto</a>` : ''}
          </div>
        </div>`;
    }).join('') : '<div class="empty" style="grid-column:1/-1">No encontramos fotógrafos con esos filtros.</div>';
    $$('[data-demo-quote]').forEach(b => b.onclick = () => toast('Es un perfil de ejemplo: en un perfil real este botón abre el WhatsApp del fotógrafo.'));
  };
  let t;
  $('#d-q').oninput = e => { clearTimeout(t); t = setTimeout(() => { f.q = e.target.value; draw(); }, 200); };
  $('#d-sport')?.addEventListener('change', e => { f.sport = e.target.value; draw(); });
  $('#d-service').onchange = e => { f.service = e.target.value; draw(); };
  draw();
}

// Fotógrafos de un evento. Los que tienen la cuenta pausada (su perfil ya no es público) no se listan, pero si dejaron
// fotos en el evento quedan como muestra, sin nombre ni link al perfil y sin venta (sets: los del evento).
async function loadUsers(uids, sets) {
  const out = await Promise.all(uids.map(uid =>
    getDoc(doc(db, 'users', uid)).then(s => (s.exists() ? { uid, ...s.data() } : null)).catch(() => null)));
  return uids.map((uid, i) => {
    const u = out[i];
    if (u && u.status === 'approved') return u;
    return sets && (sets.get(uid)?.photoCount || 0) > 0 ? { uid, displayName: 'Fotógrafo', paused: true } : null;
  }).filter(Boolean);
}

// ---------------------------------------------------------------- perfil
async function renderProfile(slug) {
  app.innerHTML = '<div class="spinner"></div>';
  let user;
  try {
    const s = await getDoc(doc(db, 'slugs', slug));
    if (!s.exists()) throw new Error('nf');
    const u = await getDoc(doc(db, 'users', s.data().uid));
    if (!u.exists()) throw new Error('nf');
    user = { uid: u.id, ...u.data() };
  } catch {
    app.innerHTML = `<div class="empty"><h2>Fotógrafo no encontrado</h2><a class="btn" href="#/">Volver al inicio</a></div>`;
    return;
  }
  document.title = `${user.displayName} · Quiero Mis Fotos`;
  if (!user.demo) trackProfileView(user.uid);
  const [tax, settings] = await Promise.all([loadTaxonomy(), loadSettings()]);
  const socials = SOCIALS.filter(s => user.socials?.[s.key] && s.key !== 'whatsapp');
  const sports = (user.specialties || []).map(id => tax.tagById.get(id)).filter(Boolean);
  const wa = user.socials?.whatsapp;
  const quoteMsg = `¡Hola ${user.displayName}! Te encontré en Quiero Mis Fotos y quería pedirte un presupuesto para `;
  app.innerHTML = `
    ${rulesFor(user, settings).profileCustom && user.profileCoverUrl ? `<div class="profile-cover" style="background-image:url('${esc(user.profileCoverUrl)}')"></div>` : ''}
    <div class="profile-head">
      ${avatarHtml(user, 'lg')}
      <div style="flex:1;min-width:220px">
        <h1 style="margin-bottom:4px">${esc(user.displayName)} ${isFeatured(user, settings) ? '<span class="pill accent" style="vertical-align:middle">⭐ Destacado</span>' : ''}</h1>
        ${user.zone ? `<div class="muted">📍 ${esc(user.zone)}${user.workZones ? ` · Trabaja en ${esc(user.workZones)}` : ''}</div>` : ''}
        ${user.bio ? `<p style="margin-top:8px;white-space:pre-line">${esc(user.bio)}</p>` : ''}
        ${(user.teamOf || []).length ? `<div class="muted small" style="margin-top:4px">🤝 Fotógrafo del equipo de ${user.teamOf.map(t => t.slug ? `<a href="#/f/${esc(t.slug)}">${esc(t.name)}</a>` : esc(t.name)).join(', ')}</div>` : ''}
        ${sports.length || user.services?.length ? `<div class="pills" style="margin-bottom:10px">
          ${sports.map(t => `<span class="pill accent">${esc(t.name)}</span>`).join('')}
          ${(user.services || []).map(v => `<span class="pill">${esc(v)}</span>`).join('')}</div>` : ''}
        <div class="row">
          ${user.demo ? '<button class="btn primary" data-demo-quote>💬 Pedir presupuesto</button>'
            : wa ? `<a class="btn primary" target="_blank" rel="noopener" href="${esc(waLink(wa, quoteMsg))}">💬 Pedir presupuesto</a>` : ''}
          ${hasWeb(user) && !user.demo ? `<a class="btn" target="_blank" rel="noopener" href="${esc(siteUrlOf(user))}">🌐 Ver su web</a>` : ''}
          ${user.demo ? '' : '<button class="btn" id="pf-follow">🔔 Seguir</button>'}
          ${socials.map(s => user.demo
            ? `<button class="btn sm" data-demo-quote>${s.label}</button>`
            : `<a class="btn sm" target="_blank" rel="noopener" href="${esc(s.url(user.socials[s.key]))}">${s.label}</a>`).join('')}
        </div>
      </div>
    </div>
    ${user.demo ? '<div class="notice warn">👀 <strong>Perfil de ejemplo.</strong> Así se ve el perfil de un fotógrafo: portfolio, especialidades, contacto y sus eventos.</div>' : ''}
    ${teamHtml(user, settings)}
    ${gearHtml(user.gear)}
    <section id="p-portfolio"></section>
    <h2>Eventos</h2>
    <div id="p-events" class="events-grid"><div class="spinner"></div></div>`;

  $$('[data-demo-quote]').forEach(b => b.addEventListener('click', () => toast('Es un perfil de ejemplo: en un perfil real este botón abre el contacto del fotógrafo.')));
  const pfb = $('#pf-follow');
  if (pfb) {
    const draw = on => { pfb.textContent = on ? '✓ Siguiendo' : '🔔 Seguir'; pfb.title = on ? 'Te avisamos cuando suba fotos nuevas. Tocá para dejar de seguir.' : 'Te avisamos cada vez que suba fotos'; };
    myFollows().then(f => draw(f.photographers.has(user.uid))).catch(() => {});
    pfb.onclick = async () => { pfb.disabled = true; draw(await toggleFollow('photographers', user.uid, user.displayName)); pfb.disabled = false; };
  }
  loadPortfolio(user, settings);
  try {
    const [snap] = await Promise.all([
      getDocs(query(collection(db, 'events'),
        where('photographerUids', 'array-contains', user.uid),
        where('status', '==', 'published'),
        orderBy('date', 'desc'), limit(60))),
    ]);
    const evs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    $('#p-events').innerHTML = evs.length
      ? evs.map(ev => eventCard(ev, tax)).join('')
      : '<div class="empty" style="grid-column:1/-1">Todavía no publicó eventos.</div>';
  } catch (e) {
    $('#p-events').innerHTML = '';
    toast(errMsg(e), 'error');
  }
}
