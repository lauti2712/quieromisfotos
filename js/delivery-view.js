// Entrega privada: lo que ve el cliente del fotógrafo en #/a/{slug} (llega desde ver.quieromisfotos.com.ar/a/{slug}).
// Pide la clave (o usa el permiso del link directo, ?k=), muestra las fotos sin marca de agua, descarga el original
// y busca con una selfie. Todo pasa por el Worker: la base no deja leer estas fotos a nadie más que al fotógrafo.
import { $, $$, esc, toast, errMsg, fmtDate } from './util.js';
import { API_BASE } from './api.js';

import { getTok, saveTok, dropTok as dropSaved, rememberPrv } from './private-album.js';

const setTok = (slug, token, exp) => { saveTok(slug, token, exp); mem[slug] = token; };
const dropTok = slug => { dropSaved(slug); delete mem[slug]; };
const mem = {};

async function api(path, { method = 'GET', token = '', body } = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { 'X-Delivery-Token': token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'No se pudo cargar. Probá de nuevo.'), { status: res.status });
  return data;
}

function noindex() {
  if (!document.querySelector('meta[name=robots][data-dlv]')) document.head.insertAdjacentHTML('beforeend', '<meta name="robots" content="noindex, nofollow" data-dlv>');
}

export async function renderDelivery(app, slug, query) {
  noindex();
  slug = String(slug || '').toLowerCase();
  // Link directo: el permiso viene en ?k=. Se guarda y se saca de la barra (no queda en el historial ni se comparte sin querer).
  const k = query?.get?.('k');
  if (k) {
    setTok(slug, k, Math.floor(Date.now() / 1000) + 365 * 86400);
    history.replaceState(null, '', `${location.pathname}${location.search}#/a/${slug}`);
  }
  app.innerHTML = '<div class="spinner"></div>';
  let info;
  try { info = await api(`/a/${encodeURIComponent(slug)}`); }
  catch (e) { return drawMsg(app, e.message); }
  if (info.state !== 'ok') return drawMsg(app, info.message, info.album);
  const open = info.kind === 'sale' ? enterSale : drawAlbum;
  const token = mem[slug] || getTok(slug);
  if (token) {
    try { return await open(app, slug, token); }
    catch (e) { if (e.status === 401) dropTok(slug); else return drawMsg(app, e.message); }
  }
  drawLogin(app, slug, info.album, open);
}

// Álbum privado con venta: con la clave, el Worker le da permiso a este dispositivo (cuenta o invitado) y se abre la
// galería de siempre, con carrito.
async function enterSale(app, slug, token) {
  const { buyerSession } = await import('./account.js');
  const user = await buyerSession();
  const res = await fetch(`${API_BASE}/a/${encodeURIComponent(slug)}/enter`, {
    method: 'POST', headers: { Authorization: `Bearer ${await user.getIdToken()}`, 'X-Delivery-Token': token },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'No se pudo abrir el álbum. Probá de nuevo.'), { status: res.status });
  rememberPrv(data.eventId, slug);
  location.replace(`${location.pathname}${location.search}#/evento/${data.eventId}`);
}

function drawMsg(app, msg, album = null) {
  app.innerHTML = `<div class="dv-gate card stack">
    ${album ? `<h1 style="margin:0">${esc(album.name)}</h1><p class="muted" style="margin:0">Fotos de ${esc(album.photographer?.name || 'tu fotógrafo')}</p>` : '<h1 style="margin:0">Álbum privado</h1>'}
    <p style="margin:0">${esc(msg || 'No encontramos este álbum.')}</p></div>`;
}

function drawLogin(app, slug, album, open = drawAlbum) {
  const ph = album?.photographer || {};
  app.innerHTML = `<form class="dv-gate card stack" id="dv-login">
    ${ph.avatarUrl ? `<img src="${esc(ph.avatarUrl)}" alt="" class="dv-avatar">` : ''}
    <p class="muted small" style="margin:0">🔒 Álbum privado de ${esc(ph.name || 'tu fotógrafo')}</p>
    <h1 style="margin:0">${esc(album?.name || 'Álbum')}</h1>
    <label class="field" style="margin:0">Clave<input type="password" id="dv-pass" autocomplete="current-password" autocapitalize="none" required maxlength="40" placeholder="La que te pasó el fotógrafo"></label>
    <button class="btn primary">Ver las fotos</button>
    <p class="muted small" style="margin:0">¿No tenés la clave? Pedísela a ${esc(ph.name || 'tu fotógrafo')}.</p>
  </form>`;
  $('#dv-pass').focus();
  $('#dv-login').onsubmit = async e => {
    e.preventDefault();
    const b = e.target.querySelector('button'); b.disabled = true; b.textContent = 'Entrando…';
    try {
      const r = await api(`/a/${encodeURIComponent(slug)}/login`, { method: 'POST', body: { password: $('#dv-pass').value } });
      setTok(slug, r.token, r.exp);
      await open(app, slug, r.token);
    } catch (err) { b.disabled = false; b.textContent = 'Ver las fotos'; toast(errMsg(err), 'error'); $('#dv-pass').select(); }
  };
}

async function drawAlbum(app, slug, token) {
  const first = await api(`/a/${encodeURIComponent(slug)}/photos`, { token });
  const a = first.album;
  const all = [...first.photos];
  let shown = null; // selfie: ids encontrados (en orden de parecido); null = todas
  document.title = `${a.name} · Quiero Mis Fotos`;
  const until = a.until ? fmtDate(new Date(a.until).toISOString().slice(0, 10), { day: 'numeric', month: 'long', year: 'numeric' }) : '';
  app.innerHTML = `
    <section class="dv-hero" ${a.coverUrl ? `style="--dv-cover:url('${esc(a.coverUrl)}')"` : ''}>
      <div class="dv-hero-in">
        <p class="small" style="margin:0;opacity:.85">📷 ${esc(a.photographer.name)}</p>
        <h1 style="margin:2px 0 4px">${esc(a.name)}</h1>
        <p class="small" style="margin:0;opacity:.85">${[a.date ? fmtDate(a.date, { day: 'numeric', month: 'long', year: 'numeric' }) : '', a.city, `${(a.photoCount || all.length).toLocaleString('es-AR')} fotos`].filter(Boolean).map(esc).join(' · ')}</p>
      </div>
    </section>
    <div class="dv-bar">
      ${a.selfie ? '<button class="btn primary" id="dv-selfie">🤳 Buscarme con una selfie</button><input type="file" id="dv-selfie-in" accept="image/*" capture="user" hidden>' : ''}
      <span class="muted small" id="dv-count"></span>
      <button class="btn sm hidden" id="dv-all">Ver todas</button>
    </div>
    <div class="dv-grid" id="dv-grid"></div>
    <p class="muted small" style="text-align:center;margin:22px 0 6px">${until ? `Disponible hasta el ${esc(until)}. Descargá las que quieras antes de esa fecha.` : ''}</p>
    <p class="muted small" style="text-align:center;margin:0 0 30px">Entrega privada hecha con <a href="./">Quiero Mis Fotos</a></p>`;
  const grid = $('#dv-grid');
  const list = () => (shown ? shown.map(id => all.find(p => p.id === id)).filter(Boolean) : all);
  const draw = () => {
    const ps = list();
    grid.innerHTML = ps.map((p, i) => `<button type="button" class="dv-th" data-i="${i}" aria-label="Ver foto ${i + 1}"><img src="${esc(p.t)}" alt="" loading="lazy" decoding="async"></button>`).join('')
      || `<div class="empty" style="grid-column:1/-1">${shown ? 'No encontramos fotos tuyas con esa selfie. Probá con otra, de frente y con buena luz.' : 'Todavía no hay fotos.'}</div>`;
    $('#dv-count').textContent = shown ? `🤳 ${ps.length} foto${ps.length === 1 ? '' : 's'} donde parecés estar` : `${all.length.toLocaleString('es-AR')} fotos`;
    $('#dv-all').classList.toggle('hidden', !shown);
  };
  grid.onclick = e => { const b = e.target.closest('[data-i]'); if (b) lightbox(slug, token, list(), Number(b.dataset.i)); };
  $('#dv-all').onclick = () => { shown = null; draw(); };
  draw();
  // El resto de las páginas, en segundo plano.
  (async () => {
    let next = first.next;
    while (next && document.body.contains(grid)) {
      const r = await api(`/a/${encodeURIComponent(slug)}/photos?after=${encodeURIComponent(next)}`, { token }).catch(() => null);
      if (!r) break;
      all.push(...r.photos); next = r.next;
      if (!shown) draw(); else $('#dv-count').textContent = $('#dv-count').textContent;
    }
  })();
  if (a.selfie) bindSelfie(a.eventId, token, ids => { shown = ids; draw(); grid.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
}

function bindSelfie(eid, token, onFound) {
  const go = $('#dv-selfie'), input = $('#dv-selfie-in');
  go.onclick = () => {
    let ok = false;
    try { ok = localStorage.getItem('qmf-selfie-ok') === '1'; } catch { /* nada */ }
    if (ok) return input.click();
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `<div class="dlg-head"><h2>🤳 Buscarme con una selfie</h2><button class="btn ghost sm" data-close>✕</button></div>
      <div class="dlg-body stack">
        <p style="margin:0">Te sacás una selfie y te mostramos las fotos del álbum donde aparecés.</p>
        <ul class="small" style="margin:0;padding-left:18px">
          <li>Tu celular calcula una <strong>huella numérica de tu cara</strong>. <strong>La selfie no se sube ni se guarda.</strong></li>
          <li>Esa huella se compara con las caras de este álbum y <strong>no se guarda</strong> después de la búsqueda.</li>
          <li>Es un dato biométrico: lo usamos solo para esta búsqueda. Más info en <a href="privacidad/" target="_blank">Privacidad</a>.</li>
        </ul>
        <label class="check"><input type="checkbox" id="sf-ok"> Acepto que se use mi selfie para buscar mis fotos</label>
      </div>
      <div class="dlg-foot"><button class="btn primary" id="sf-go" disabled>Sacarme la selfie</button></div>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    dlg.querySelector('[data-close]').onclick = () => dlg.close();
    dlg.querySelector('#sf-ok').onchange = e => { dlg.querySelector('#sf-go').disabled = !e.target.checked; };
    dlg.querySelector('#sf-go').onclick = () => { try { localStorage.setItem('qmf-selfie-ok', '1'); } catch { /* nada */ } dlg.close(); input.click(); };
    dlg.showModal();
  };
  input.onchange = async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    go.disabled = true; go.textContent = '🤳 Buscando… (la primera vez tarda unos segundos)';
    try {
      const { selfieFace } = await import('./faces.js');
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const d = await selfieFace(bmp);
      bmp.close?.();
      if (!d) throw new Error('No encontramos una cara en la selfie. Probá de frente, con buena luz y sin anteojos de sol.');
      const res = await fetch(`${API_BASE}/faces/${eid}/match`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Delivery-Token': token }, body: JSON.stringify({ d: Array.from(d) }) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(r.error || 'No se pudo buscar. Probá de nuevo.');
      onFound((r.photos || []).map(x => x.p));
    } catch (err) { toast(errMsg(err), 'error'); }
    go.disabled = false; go.textContent = '🤳 Buscarme con una selfie';
  };
}

// Visor: foto grande, anterior/siguiente (flechas, deslizar) y descarga del original.
function lightbox(slug, token, ps, i) {
  const el = document.createElement('div');
  el.className = 'dv-lb';
  el.innerHTML = `<button class="dv-lb-x" aria-label="Cerrar">✕</button>
    <button class="dv-lb-nav prev" aria-label="Anterior">‹</button><img alt=""><button class="dv-lb-nav next" aria-label="Siguiente">›</button>
    <div class="dv-lb-bar"><span class="small" id="dv-lb-n"></span><button class="btn primary" id="dv-dl">⬇️ Descargar original</button></div>`;
  document.body.appendChild(el);
  document.body.style.overflow = 'hidden';
  const img = el.querySelector('img');
  const show = () => {
    const p = ps[i];
    img.src = p.u;
    el.querySelector('#dv-lb-n').textContent = `${i + 1} de ${ps.length}`;
    [ps[i + 1], ps[i - 1]].forEach(n => { if (n) new Image().src = n.u; }); // la siguiente ya cargada
  };
  const move = d => { if (ps[i + d]) { i += d; show(); } };
  const close = () => { el.remove(); document.body.style.overflow = ''; document.removeEventListener('keydown', key); };
  const key = e => { if (e.key === 'Escape') close(); if (e.key === 'ArrowRight') move(1); if (e.key === 'ArrowLeft') move(-1); };
  document.addEventListener('keydown', key);
  el.querySelector('.dv-lb-x').onclick = close;
  el.querySelector('.prev').onclick = () => move(-1);
  el.querySelector('.next').onclick = () => move(1);
  let x0 = null;
  img.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; }, { passive: true });
  img.addEventListener('touchend', e => { if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 50) move(dx < 0 ? 1 : -1); x0 = null; });
  el.querySelector('#dv-dl').onclick = async e => {
    const b = e.target; b.disabled = true; b.textContent = 'Preparando…';
    try {
      const r = await api(`/a/${encodeURIComponent(slug)}/original/${ps[i].id}`, { method: 'POST', token });
      const a = document.createElement('a'); a.href = r.url; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove();
    } catch (err) { toast(errMsg(err), 'error'); }
    b.disabled = false; b.textContent = '⬇️ Descargar original';
  };
  show();
}
