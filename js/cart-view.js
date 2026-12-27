// Página del carrito: un bloque por fotógrafo + evento, con desglose de packs y comisión.
import { db, doc, getDoc } from './fb.js';
import { $, $$, esc, fmtMoney, fmtDate, toast, errMsg, waNumber } from './util.js';
import { cart } from './cart.js';
import { computeTotals, bestPrice, splitPhotos } from './pricing.js';
import { deliverLogoOf, posLabel } from './deliver-logo.js';
import { loadSettings, setForSale, feePercentFor, planOf, setUntil, GRACE_DAYS } from './data.js';
import { mpPercentFor, bibFeeFor, transferPlanOk } from './plans-core.js';
import { currentUser, buyerSession } from './account.js';
import { apiPost } from './api.js';
import { saveRecentOrder } from './recent-orders.js';
import { trackFunnel, sessionSource } from './stats.js';

// Contacto del comprador (dónde mandarle las fotos): queda en este dispositivo para la próxima compra.
const CONTACT_KEY = 'qmf.contact';
const loadContact = () => { try { return JSON.parse(localStorage.getItem(CONTACT_KEY) || '{}') || {}; } catch { return {}; } };
const saveContact = c => { try { localStorage.setItem(CONTACT_KEY, JSON.stringify(c)); } catch { /* modo privado */ } };

const cache = new Map();
function cachedGet(path) {
  if (!cache.has(path)) cache.set(path, getDoc(doc(db, path)).then(s => (s.exists() ? s.data() : null)).catch(() => null));
  return cache.get(path);
}

export async function renderCart(app) {
  document.title = 'Carrito · Quiero Mis Fotos';
  app.innerHTML = '<div class="spinner"></div>';
  const groups = cart.groups();
  if (!groups.length) {
    app.innerHTML = `<div class="empty"><h2>Tu carrito está vacío</h2><p>Buscá tu evento y agregá las fotos que te gusten.</p><a class="btn primary" href="#/">Ver eventos</a></div>`;
    return;
  }
  const settings = await loadSettings();
  const data = await Promise.all(groups.map(async g => {
    const [ev, set, ph] = await Promise.all([
      cachedGet(`events/${g.eventId}`), cachedGet(`events/${g.eventId}/sets/${g.photographerUid}`), cachedGet(`users/${g.photographerUid}`),
    ]);
    // Precio propio o "fuera de packs" de cada foto (lo vuelve a calcular el Worker al pagar).
    const photos = await Promise.all(g.items.map(i => cachedGet(`photos/${i.photoId}`)));
    return { ...g, ev, set, ph, photos };
  }));

  trackFunnel('cart');
  const me = currentUser();
  const saved = loadContact();
  // WhatsApp solo cuando el bot está prendido (Plataforma → número del bot); mientras tanto las fotos llegan por mail.
  const waOn = !!settings.waBotNumber;
  const c0 = { mode: waOn ? (saved.mode || (me?.email ? 'email' : 'whatsapp')) : 'email', email: saved.email || me?.email || '', whatsapp: saved.whatsapp || '' };
  app.innerHTML = `
    <h1>Carrito</h1>
    ${groups.length > 1 ? '<p class="muted">Cada fotógrafo cobra por separado: vas a hacer un pago por cada bloque.</p>' : ''}
    ${me ? '' : '<div class="notice small">🛒 <strong>No hace falta crear una cuenta para comprar.</strong> Pagás y descargás tus fotos al instante.</div>'}
    <section class="card stack" id="ct-box">
      <h2 style="margin:0">¿Dónde te mandamos las fotos?</h2>
      <div class="row ${waOn ? '' : 'hidden'}" style="gap:6px">
        <button type="button" class="chip ${c0.mode === 'whatsapp' ? 'on' : ''}" data-ct="whatsapp">📱 WhatsApp</button>
        <button type="button" class="chip ${c0.mode === 'email' ? 'on' : ''}" data-ct="email">✉️ Mail</button>
      </div>
      <label class="field ${c0.mode === 'whatsapp' ? '' : 'hidden'}" data-ctf="whatsapp" style="margin:0">Tu WhatsApp<input type="tel" id="ct-wa" inputmode="tel" autocomplete="tel" placeholder="Ej: 342 555-1234" value="${esc(c0.whatsapp)}"></label>
      <label class="field ${c0.mode === 'email' ? '' : 'hidden'}" data-ctf="email" style="margin:0">Tu mail<input type="email" id="ct-email" autocomplete="email" placeholder="nombre@mail.com" value="${esc(c0.email)}" ${me?.email ? 'readonly' : ''}></label>
      <span class="muted small" style="margin:0" id="ct-hint">${c0.mode === 'whatsapp' ? 'Te mandamos el link de tus fotos y un aviso si el pago queda a mitad de camino.' : 'Apenas se acredita el pago te llega un mail con el link para descargarlas, desde cualquier celular.'}</span>
      <span class="muted small" style="margin:0">📩 Si no lo ves, revisá <strong>Spam</strong> o <strong>No deseado</strong>. ¿No te llegó? <a href="https://wa.me/5493424856528?text=Hola!%20Compr%C3%A9%20fotos%20y%20no%20me%20lleg%C3%B3%20el%20mail%20con%20el%20link" target="_blank" rel="noopener">Escribinos por WhatsApp</a>.</span>
    </section>
    ${data.map(g => groupHtml(g, settings)).join('')}`;
  let mode = c0.mode;
  $$('[data-ct]', app).forEach(b => b.onclick = () => {
    mode = b.dataset.ct;
    $$('[data-ct]', app).forEach(x => x.classList.toggle('on', x === b));
    $$('[data-ctf]', app).forEach(x => x.classList.toggle('hidden', x.dataset.ctf !== mode));
    $('#ct-hint', app).textContent = mode === 'whatsapp' ? 'Te mandamos el link de tus fotos y un aviso si el pago queda a mitad de camino.' : 'Apenas se acredita el pago te llega un mail con el link para descargarlas, desde cualquier celular.';
    $(mode === 'whatsapp' ? '#ct-wa' : '#ct-email', app).focus();
  });
  // Contacto obligatorio (uno de los dos): es por donde le llegan las fotos si cierra la página.
  const readContact = () => {
    const email = $('#ct-email', app).value.trim(), wa = $('#ct-wa', app).value.trim();
    if (mode === 'whatsapp') {
      const d = waNumber(wa);
      if (!/^\d{11,15}$/.test(d)) { toast('Escribí tu WhatsApp con código de área (ej: 342 555-1234).', 'error'); $('#ct-wa', app).focus(); return null; }
      saveContact({ mode, whatsapp: wa, email });
      return { whatsapp: d, waOk: true, ...(/@/.test(email) ? { email } : {}) };
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('Escribí tu mail para mandarte las fotos.', 'error'); $('#ct-email', app).focus(); return null; }
    saveContact({ mode, email, whatsapp: wa });
    return { email };
  };
  $('#ct-box', app).addEventListener('change', () => trackFunnel('contact'), { once: true });

  $$('[data-pay]', app).forEach(b => b.onclick = async () => {
    const g = groups.find(x => x.key === b.dataset.pay);
    const transfer = b.dataset.method === 'transfer';
    const contact = readContact();
    if (!contact) return;
    trackFunnel('pay');
    b.disabled = true; b.textContent = transfer ? 'Preparando…' : 'Preparando el pago…';
    try {
      await buyerSession(); // sin cuenta: compra como invitado
      const r = await apiPost('/checkout', {
        eventId: g.eventId, photographerUid: g.photographerUid, photoIds: g.items.map(i => i.photoId),
        ...(transfer ? { method: 'transfer' } : {}), contact, src: sessionSource(),
      });
      // El link del pedido queda guardado en este dispositivo: vuelve aunque cierre Mercado Pago o el pago tarde.
      saveRecentOrder({ id: r.orderId, k: r.k, ev: g.ev?.name || '', total: r.total || 0 });
      if (r.transfer) location.hash = `#/pedido/${r.orderId}${r.k && !currentUser() ? `?k=${r.k}` : ''}`;
      else location.href = r.initPoint;
    } catch (e) {
      b.disabled = false; b.textContent = 'Reintentar pago';
      toast(errMsg(e), 'error');
    }
  });
  $$('[data-rm]', app).forEach(b => b.onclick = () => { cart.remove(b.dataset.rm); renderCart(app); });
  $$('[data-rmg]', app).forEach(b => b.onclick = () => {
    const [eid, uid] = b.dataset.rmg.split('|');
    if (confirm('¿Quitar todas estas fotos del carrito?')) { cart.removeGroup(eid, uid); renderCart(app); }
  });
}

function groupHtml(g, settings) {
  const available = g.ev && g.set && g.ph && g.ph.status === 'approved' && setForSale(g.set);
  const n = g.items.length;
  const head = `
    <div class="row" style="justify-content:space-between;align-items:flex-start">
      <div>
        <div class="muted small">${g.ev ? esc(fmtDate(g.ev.date)) : ''}</div>
        <h2 style="margin:0 0 2px">${g.ev ? `<a href="#/evento/${g.eventId}" style="text-decoration:none">${esc(g.ev.name)}</a>` : 'Evento no disponible'}</h2>
        <div class="muted">📷 ${g.ph ? `<a href="#/f/${esc(g.ph.slug)}">${esc(g.ph.displayName)}</a>` : 'Fotógrafo'}</div>
      </div>
      <button class="btn sm ghost danger" data-rmg="${g.key}">Quitar todo</button>
    </div>
    <div class="cart-thumbs">${g.items.map(i => `
      <div class="cart-thumb"><img src="${esc(i.thumbUrl)}" alt="" loading="lazy"><button data-rm="${i.photoId}" aria-label="Quitar">✕</button></div>`).join('')}
    </div>`;

  if (!available) {
    return `<section class="card stack">${head}<div class="notice warn">Estas fotos ya no están disponibles para compra.</div></section>`;
  }

  const split = splitPhotos(g.photos, g.set.price);
  const calc = mp => computeTotals({ ...split, price: g.set.price, packs: g.set.packs, feeMode: g.set.feeMode, feePercent: feePercentFor(g.ph, settings) + bibFeeFor(g.set, settings), mpPercent: mp });
  const t = calc(mpPercentFor(g.ph, settings));
  const tT = calc(0); // por transferencia (sin comisión de Mercado Pago)
  const tip = nextPackTip(split.count, g.set);
  const dl = deliverLogoOf(g.set);
  return `
    <section class="card stack">
      ${head}
      <div class="breakdown">
        ${t.lines.map(l => `<div class="bd-row"><span>${esc(l.label)}${l.times > 1 ? ` × ${l.times}` : ''}</span><span>${fmtMoney(l.amount)}</span></div>`).join('')}
        ${t.savings ? `<div class="bd-row ok"><span>Ahorro por packs</span><span>−${fmtMoney(t.savings)}</span></div>` : ''}
        <div class="bd-row"><span>Subtotal (${n} foto${n > 1 ? 's' : ''})</span><span>${fmtMoney(t.subtotal)}</span></div>
        ${t.serviceFee ? `<div class="bd-row muted"><span>Tasa de servicio</span><span>${fmtMoney(t.serviceFee)}</span></div>` : ''}
        <div class="bd-row total"><span>Total</span><span>${fmtMoney(t.total)}</span></div>
      </div>
      ${tip ? `<div class="notice small">💡 ${tip}</div>` : ''}
      <div class="cart-assure small">
        <span>⚡ Fotos en <strong>alta calidad${dl ? '' : ', sin marca de agua'}</strong>${availableUntil(g.set) ? `, para descargar hasta el ${esc(fmtDate(availableUntil(g.set)))}` : ''}.</span>
        ${dl ? `<span class="row" style="gap:10px;flex-wrap:nowrap"><img src="${esc(dl.url)}" alt="Logo que llevan las fotos" style="height:36px;max-width:110px;object-fit:contain;background:#3a3f4b;border-radius:8px;padding:4px"><span>🏷️ <strong>Las fotos se entregan con este logo</strong>, ${posLabel(dl.pos)}. No llevan las marcas de agua de la muestra.</span></span>` : ''}
      </div>
      ${g.ev.demo ? '<div class="notice warn small">👀 Son fotos de un evento de ejemplo: no se pueden comprar.</div>' : ''}
      ${g.ev.demo
        ? `<div class="row end"><button class="btn primary" disabled>Pagar ${fmtMoney(t.total)}</button></div>`
        : `<div class="pay-title">¿Cómo querés pagar?</div>
           <div class="pay-choice${transferOk(g.ph, settings) ? '' : ' one'}">
             <div class="pay-opt">
               <div class="pay-opt-head"><span class="pay-ico">💳</span><div><strong>Mercado Pago</strong><div class="muted small">Tarjeta de crédito, débito o dinero en cuenta</div></div></div>
               <ul class="pay-pts small">
                 <li>✅ <strong>No necesitás cuenta</strong> de Mercado Pago: elegís la tarjeta y completás los datos</li>
                 <li>⚡ Descargás las fotos <strong>al instante</strong></li>
                 <li>${MP_SECURE}</li>
               </ul>
               <button class="btn primary block" data-pay="${g.key}">Pagar ${fmtMoney(t.total)} con Mercado Pago</button>
             </div>
             ${transferOk(g.ph, settings) ? `<div class="pay-opt">
               <div class="pay-opt-head"><span class="pay-ico">🏦</span><div><strong>Transferencia bancaria</strong><div class="muted small">Desde cualquier banco o billetera virtual</div></div></div>
               <ul class="pay-pts small">
                 <li>📋 Te mostramos el <strong>alias</strong> y el monto exacto a transferir</li>
                 <li>⏱️ Las fotos se liberan <strong>cuando se acredita</strong> la transferencia</li>
                 ${tT.total < t.total ? `<li>💸 <strong>Pagás ${fmtMoney(t.total - tT.total)} menos</strong></li>` : ''}
               </ul>
               <button class="btn primary block" data-pay="${g.key}" data-method="transfer">Pagar ${fmtMoney(tT.total)} por transferencia</button>
             </div>` : ''}
           </div>
           <div class="muted small" style="text-align:center">Al pagar aceptás los <a href="terminos/" target="_blank">términos</a>.</div>`}
    </section>`;
}

// Hasta cuándo se pueden descargar si compra hoy (mientras exista el original, mínimo 7 días; igual que el Worker).
function availableUntil(set) {
  const u = setUntil(set);
  if (!u) return '';
  return new Date(Math.max(Date.now() + 7 * 86400000, u + GRACE_DAYS * 86400000)).toISOString().slice(0, 10);
}
export const MP_SECURE = '<span class="mp-secure">🔒 Pago seguro con <strong>Mercado Pago</strong></span>';

// Cobro por transferencia: lo habilita el fotógrafo, su plan tiene que estar entre los elegidos en Plataforma (o lo conserva de antes,
// transferKeep) y el superadmin no se lo bloqueó. Misma regla que el servidor (transfers.js → transferAllowed).
function transferOk(ph, settings) {
  return !!(ph?.transferOn && ph.transferAlias && !ph.transferBlocked && transferPlanOk(ph, settings));
}

// Sugerencia: si agregando pocas fotos se llega a un pack que cuesta casi lo mismo.
function nextPackTip(n, set) {
  const packs = (set.packs || []).filter(p => p.qty > n).sort((a, b) => a.qty - b.qty);
  const now = bestPrice(n, set.price, set.packs).subtotal;
  for (const p of packs) {
    const extra = p.qty - n;
    if (extra > 3) break;
    const then = bestPrice(p.qty, set.price, set.packs).subtotal;
    if (then - now < set.price * extra) {
      return `Agregá ${extra} foto${extra > 1 ? 's' : ''} más y te llevás ${p.qty} por ${fmtMoney(then)} (solo ${fmtMoney(then - now)} más).`;
    }
  }
  return '';
}
