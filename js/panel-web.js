// Panel: planes (Gratis / Pro / Premium) y configuración de la web personal del fotógrafo.
import { db, collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where, serverTimestamp } from './fb.js';
import { $, $$, esc, fmtMoney, fmtTs, toast, errMsg, parseHash } from './util.js';
import { apiPost, apiGet } from './api.js';
import { auth } from './fb.js';
import { PLANS, planOf, hasWeb, siteUrlOf, planSpec, planFeatures, TRANSFER_FEATURE } from './data.js';
import { shareLink } from './share.js';
import { plansCompareHtml as plansCompare, periodToggleHtml } from './plans-compare.js';

const TEMPLATES = [
  { id: 'clasica', name: 'Clásica', desc: 'Foto grande de portada, fondo claro.', bg: '#ffffff', fg: '#14161b' },
  { id: 'oscura', name: 'Oscura', desc: 'Fondo negro, ideal para deportes nocturnos.', bg: '#0d0f13', fg: '#f1f2f4' },
  { id: 'minimal', name: 'Minimal', desc: 'Sin portada: tus fotos son las protagonistas.', bg: '#ffffff', fg: '#14161b' },
];

// Planes que se ofrecen (el viejo "Portfolio Pro" ya no). Condiciones de cada uno: planSpec (editable en Plataforma).
const planInfo = st => {

  return ['free', 'lite', 'web', 'webdomain', 'empresa'].map(id => ({ id, items: planFeatures(id, st) }));
};

// Comparativa compartida con /soy-fotografo (js/plans-compare.js); acá el botón suscribe o cambia de plan.
const plansCompareHtml = (st, current) => plansCompare(st, {
  current,
  cta: id => (id === current ? '<span class="pill ok">Tu plan</span>' : id === 'free' ? '' : `<button class="btn sm ${id === 'web' ? 'primary' : ''}" data-sub="${id}">${current === 'free' ? 'Suscribirme' : 'Cambiar a este plan'}</button>`),
});

export async function viewWeb(view, { uid, profile, settings }) {
  // Viene de elegir un plan en "Soy fotógrafo": se abre directo la suscripción.
  const elegir = parseHash().query.get('elegir');
  // Vuelve de pagar el dominio propio en Mercado Pago.
  const domPay = parseHash().query.get('dom');
  if (elegir || domPay) history.replaceState(null, '', '#/web');
  if (domPay) {
    try {
      const r = await apiPost(`/extensions/${encodeURIComponent(domPay)}/sync`);
      if (r.status === 'approved') {
        const fresh = (await getDoc(doc(db, 'users', uid))).data();
        if (fresh) Object.assign(profile, { domainPaid: fresh.domainPaid, site: fresh.site });
        toast('✅ Pago recibido. Registramos tu dominio y te avisamos cuando esté andando.');
      } else if (r.status === 'rejected') toast('El pago del dominio no se aprobó. Probá de nuevo.', 'error');
      else toast('Tu pago del dominio está pendiente: te avisamos cuando se acredite.');
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  // Vuelta de Mercado Pago después de suscribirse.
  if (parseHash().query.get('sub')) {
    history.replaceState(null, '', '#/web');
    try {
      const r = await apiPost('/plans/sync');
      if (r.status === 'authorized') {
        toast('🎉 ¡Suscripción activa! Ya tenés tu plan.');
        const fresh = await getDoc(doc(db, 'users', uid));
        Object.assign(profile, fresh.data());
        window.dispatchEvent(new Event('qmf-profile-refresh')); // arriba también (el cartel del plan)
      } else if (r.status === 'pending') {
        toast('Tu suscripción se está procesando. En cuanto Mercado Pago la confirme se activa sola (no hace falta que hagas nada).');
        // Mercado Pago suele confirmar en uno o dos minutos: se vuelve a consultar sola y el panel se actualiza.
        let tries = 0;
        const again = async () => {
          if (++tries > 12) return;
          const x = await apiPost('/plans/sync').catch(() => null);
          if (x?.status === 'authorized') { toast('🎉 ¡Suscripción activa! Ya tenés tu plan.'); window.dispatchEvent(new Event('qmf-profile-refresh')); }
          else setTimeout(again, 15000);
        };
        setTimeout(again, 15000);
      }
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  const plan = planOf(profile);
  const [reqSnap, subSnap] = await Promise.all([
    getDoc(doc(db, 'planRequests', uid)).catch(() => null),
    getDoc(doc(db, 'subscriptions', uid)).catch(() => null),
  ]);
  const pending = reqSnap?.exists() ? reqSnap.data() : null;
  const sub = subSnap?.exists() ? subSnap.data() : null;
  const subActive = sub?.status === 'authorized';
  // Sin planes nuevos: precios guardados en Plataforma, sin "primer mes" (se cobra el mensual).
  // El dominio de Premium se paga aparte (ver "Tu dominio propio"): la suscripción es siempre el abono.
  const first = () => 0;
  const price = id => (id === 'free' ? 'Gratis' : fmtMoney(planSpec(id, settings).price) + '/mes');

  view.innerHTML = `
    <h1>Planes y mi web</h1>
    <p class="muted">Con el plan Pro tenés más espacio, pagás menos comisión y tenés tu propia web con tus fotos, servicios y contacto.</p>
    ${periodToggleHtml(settings)}
    ${plansCompareHtml(settings, plan)}
    <p class="muted small" style="margin:6px 0 0">* A la comisión de la plataforma se suma la de Mercado Pago, que depende del plazo de cobro que elijas en tu cuenta de MP. Los planes se debitan con Mercado Pago y los cancelás cuando quieras.</p>
    ${plan !== 'free' ? `<p class="muted small">${profile.courtesy ? '🎁 Tenés este plan de cortesía, sin costo y sin vencimiento' : `${profile.trial ? '🎁 Estás usando la prueba gratis, hasta' : 'Tu plan está activo hasta'} el ${esc(fmtTs(profile.proUntil))}`}${subActive ? ` y se renueva solo ${sub.period === 'year' ? 'cada año' : sub.period === 'quarter' ? 'cada 3 meses' : 'cada mes'} con Mercado Pago` : profile.trial ? '. Suscribite antes para no perder tu web' : ''}.
      ${subActive ? '<button class="btn sm ghost" id="sub-cancel">Cancelar suscripción</button>' : ''}</p>` : ''}
    ${sub?.status === 'pending' ? `<div class="notice">Tu suscripción al plan <strong>${esc(PLANS[sub.plan]?.label)}</strong> está esperando la confirmación de Mercado Pago.</div>` : ''}
    ${sub?.pending?.plan ? `<div class="notice">Tu cambio al plan <strong>${esc(PLANS[sub.pending.plan]?.label)}</strong> está esperando la confirmación de Mercado Pago. Mientras tanto sigue tu plan actual; si no lo confirmás en 3 días, se descarta.</div>` : ''}
    ${pending && pending.plan !== plan && !sub ? `<div class="notice">Pediste el plan <strong>${esc(PLANS[pending.plan]?.label)}</strong>. Te vamos a contactar para activarlo. <button class="btn sm ghost" id="req-cancel">Cancelar pedido</button></div>` : ''}
    <div id="web-config"></div>`;

  $$('[data-sub]').forEach(b => b.onclick = () => subscribeDialog(b.dataset.sub));
  $$('[data-period]').forEach(b => b.onclick = () => {
    $$('[data-period]').forEach(x => x.classList.toggle('on', x === b));
    view.querySelector('.plans-wrap').dataset.period = b.dataset.period;
  });
  if (elegir && PLANS[elegir] && elegir !== 'free' && elegir !== plan && !subActive) subscribeDialog(elegir);
  $('#sub-cancel')?.addEventListener('click', async () => {
    if (!confirm(`¿Cancelar la suscripción? Tu plan sigue activo hasta el ${fmtTs(profile.proUntil)} y después vuelve a Gratis.`)) return;
    try { await apiPost('/plans/cancel'); toast('Suscripción cancelada'); viewWeb(view, { uid, profile, settings }); } catch (e) { toast(errMsg(e), 'error'); }
  });

  function subscribeDialog(want) {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `
      <div class="dlg-head"><h2>Plan ${esc(PLANS[want].label)}</h2><button class="btn ghost sm" data-close>✕</button></div>
      <div class="dlg-body stack">
        ${planSpec(want, settings).year || planSpec(want, settings).quarter ? `<div class="stack" style="gap:8px">
          <label class="check card" style="margin:0;padding:12px"><input type="radio" name="sub-period" value="month" checked>
            <span><strong>Mensual: ${price(want)}</strong>${first(want) ? `<br><span class="muted small">Primer mes ${fmtMoney(first(want))} (incluye el registro de tu dominio)</span>` : ''}</span></label>
          ${(q => (q ? `<label class="check card" style="margin:0;padding:12px"><input type="radio" name="sub-period" value="quarter">
            <span><strong>Trimestral: ${fmtMoney(q)} cada 3 meses</strong>${q < planSpec(want, settings).price * 3 ? ` · ahorrás ${fmtMoney(planSpec(want, settings).price * 3 - q)}` : ''}${first(want) ? `<br><span class="muted small">El primer pago suma ${fmtMoney(first(want) - planSpec(want, settings).price)} del registro del dominio</span>` : ''}</span></label>` : ''))(planSpec(want, settings).quarter)}
          ${planSpec(want, settings).year ? `<label class="check card" style="margin:0;padding:12px"><input type="radio" name="sub-period" value="year">
            <span><strong>Anual: ${fmtMoney(planSpec(want, settings).year)}/año</strong> · 2 meses gratis${first(want) ? `<br><span class="muted small">El primer pago suma ${fmtMoney(first(want) - planSpec(want, settings).price)} del registro del dominio</span>` : ''}</span></label>` : ''}
        </div>` : `<p style="margin:0">${first(want) ? `<strong>${fmtMoney(first(want))} el primer mes</strong> (incluye el registro de tu dominio) y después <strong>${price(want)}</strong>` : `<strong>${price(want)}</strong>`}</p>`}
        <p class="muted small" style="margin:0">Se debita automáticamente con Mercado Pago. Lo cancelás cuando quieras desde acá y el plan sigue hasta el final del período pagado.</p>
        <label class="field">Email de tu cuenta de Mercado Pago<input type="email" id="sub-email" value="${esc(auth.currentUser?.email || '')}" required>
          <span class="hint">Tiene que ser el mismo email con el que entrás a Mercado Pago para pagar.</span></label>
        ${plan !== 'free' ? '<p class="muted small" style="margin:0">Tu plan actual se cancela cuando se active el nuevo, y lo que no usaste de lo que ya pagaste se descuenta del primer pago del nuevo. En Mercado Pago vas a ver el monto final.</p>' : ''}
        ${profile.status === 'pending' ? '<p class="muted small" style="margin:0">Mientras revisamos tu cuenta ya podés armar tu perfil, tu portfolio y tus precios.</p>' : ''}
      </div>
      <div class="dlg-foot"><button class="btn primary" id="sub-go">Suscribirme con Mercado Pago</button></div>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    dlg.querySelector('[data-close]').onclick = () => dlg.close();
    dlg.showModal();
    dlg.querySelector('#sub-go').onclick = async e => {
      const btn = e.target; btn.disabled = true; btn.textContent = 'Abriendo Mercado Pago…';
      try {
        const period = dlg.querySelector('input[name="sub-period"]:checked')?.value || 'month';
        const { initPoint } = await apiPost('/plans/subscribe', { plan: want, payerEmail: dlg.querySelector('#sub-email').value, period });
        location.href = initPoint;
      } catch (err) { toast(errMsg(err), 'error'); btn.disabled = false; btn.textContent = 'Suscribirme con Mercado Pago'; }
    };
  }
  $('#req-cancel')?.addEventListener('click', async () => {
    try { await deleteDoc(doc(db, 'planRequests', uid)); viewWeb(view, { uid, profile, settings }); } catch (e) { toast(errMsg(e), 'error'); }
  });

  if (!hasWeb(profile)) return;
  await drawConfig($('#web-config'), { uid, profile, settings });
}

async function drawConfig(box, { uid, profile, settings }) {
  const site = { template: 'clasica', accent: '#ff5a1f', tagline: '', heroUrl: '', services: [], clean: false, showEvents: true, ...(profile.site || {}) };
  const snap = await getDocs(query(collection(db, 'portfolio'), where('photographerUid', '==', uid)));
  const photos = snap.docs.map(d => d.data()).sort((a, b) => (a.order || 0) - (b.order || 0) || a.slot - b.slot);
  const url = siteUrlOf(profile);
  let services = (site.services || []).map(s => ({ ...s }));

  box.innerHTML = `
    <div class="card stack">
      <div class="row" style="justify-content:space-between">
        <div><h2 style="margin:0">Tu web</h2><a href="${esc(url)}" target="_blank" class="small">${esc(url.replace(/^https:\/\//, ''))}</a></div>
        <div class="row"><a class="btn" id="web-open" href="${esc(url)}?v=${Date.now()}" target="_blank">Ver mi web</a><button class="btn" id="web-share">🔗 Compartir</button></div>
      </div>
      ${photos.length ? '' : '<div class="notice warn">Tu web muestra las fotos de tu <a href="#/portfolio">portfolio</a>: subí algunas para que se vea completa.</div>'}
    </div>
    <form class="card stack" id="web-form">
      <h2 style="margin:0">Diseño</h2>
      <div class="tpl-grid">${TEMPLATES.map(t => `
        <label class="tpl ${site.template === t.id ? 'on' : ''}">
          <input type="radio" name="tpl" value="${t.id}" ${site.template === t.id ? 'checked' : ''} hidden>
          <span class="tpl-prev" style="background:${t.bg};color:${t.fg}"><i style="background:var(--tpl-accent)"></i><b></b><b></b></span>
          <strong>${t.name}</strong><span class="muted small">${t.desc}</span>
        </label>`).join('')}</div>
      <div class="grid2">
        <label class="field">Color principal<input type="color" id="w-accent" value="${esc(site.accent)}" style="height:44px;padding:4px"></label>
        <label class="field">Frase de portada<input type="text" id="w-tagline" maxlength="90" value="${esc(site.tagline)}" placeholder="Ej: Fotografía deportiva en Santa Fe"></label>
      </div>
      <div class="field"><span>Foto de portada</span>
        <div class="hero-pick">${photos.length ? photos.map(p => `<button type="button" class="hp ${site.heroUrl === (site.clean && p.cleanUrl ? p.cleanUrl : p.url) || site.heroUrl === p.url || site.heroUrl === p.cleanUrl ? 'on' : ''}" data-url="${esc(p.url)}" data-clean="${esc(p.cleanUrl || '')}"><img src="${esc(p.thumbUrl)}" alt="" loading="lazy"></button>`).join('') : '<span class="muted small">Subí fotos a tu portfolio para elegir una.</span>'}</div>
        <span class="hint">Si no elegís, se usa la primera foto del portfolio.</span>
      </div>
      <label class="check"><input type="checkbox" id="w-clean" ${site.clean ? 'checked' : ''}> Mostrar mis fotos <strong>sin marca de agua</strong> en mi web</label>
      <p class="muted small" style="margin:0 0 0 26px">Aplica a las fotos que subas al portfolio desde ahora (las anteriores tienen la marca incluida; volvé a subirlas si las querés limpias).</p>
      <label class="check"><input type="checkbox" id="w-events" ${site.showEvents !== false ? 'checked' : ''}> Mostrar mis eventos con fotos a la venta</label>

      <h2 style="margin:10px 0 0">Servicios y precios</h2>
      <p class="muted small" style="margin:0">Precios de referencia que aparecen en tu web. Ej: "Book deportivo · 30 fotos editadas · $40.000".</p>
      <div id="w-services" class="stack"></div>
      <button type="button" class="btn sm" id="w-svc-add" style="justify-self:start">+ Agregar servicio</button>

      <div class="row end"><button class="btn primary" type="submit">Guardar mi web</button></div>
    </form>
    ${PLANS[planOf(profile)]?.domain ? domainHtml(profile, settings) : ''}`;

  box.style.setProperty('--tpl-accent', site.accent);
  $$('.tpl input', box).forEach(r => r.onchange = () => $$('.tpl', box).forEach(l => l.classList.toggle('on', l.querySelector('input').checked)));
  $('#w-accent').oninput = e => box.style.setProperty('--tpl-accent', e.target.value);
  $$('.hp', box).forEach(b => b.onclick = () => { $$('.hp', box).forEach(x => x.classList.remove('on')); b.classList.add('on'); });
  $('#web-share').onclick = () => shareLink({ title: profile.displayName, text: `📸 Mirá mi trabajo:`, url });

  const drawSvc = () => {
    $('#w-services').innerHTML = services.length ? services.map((s, i) => `
      <div class="svc-row">
        <input type="text" data-si="${i}" data-sk="name" maxlength="50" value="${esc(s.name || '')}" placeholder="Servicio (ej: Cobertura de partido)">
        <input type="text" data-si="${i}" data-sk="detail" maxlength="80" value="${esc(s.detail || '')}" placeholder="Detalle (ej: 2 horas, 80 fotos)">
        <input type="text" data-si="${i}" data-sk="price" maxlength="30" value="${esc(s.price || '')}" placeholder="Precio (ej: $35.000)">
        <button type="button" class="btn sm danger" data-srm="${i}" aria-label="Quitar">✕</button>
      </div>`).join('') : '<p class="muted small" style="margin:0">Sin servicios cargados.</p>';
    $$('[data-si]', box).forEach(inp => inp.oninput = () => { services[inp.dataset.si][inp.dataset.sk] = inp.value; });
    $$('[data-srm]', box).forEach(b => b.onclick = () => { services.splice(+b.dataset.srm, 1); drawSvc(); });
  };
  drawSvc();
  $('#w-svc-add').onclick = () => { if (services.length >= 12) return; services.push({ name: '', detail: '', price: '' }); drawSvc(); };

  $('#web-form').onsubmit = async e => {
    e.preventDefault();
    const clean = $('#w-clean').checked;
    const hp = $('.hp.on', box);
    const upd = {
      site: {
        template: $('input[name=tpl]:checked', box)?.value || 'clasica',
        accent: $('#w-accent').value,
        tagline: $('#w-tagline').value.trim(),
        heroUrl: hp ? (clean && hp.dataset.clean ? hp.dataset.clean : hp.dataset.url) : '',
        clean,
        showEvents: $('#w-events').checked,
        services: services.map(s => ({ name: (s.name || '').trim(), detail: (s.detail || '').trim(), price: (s.price || '').trim() })).filter(s => s.name),
        requestedDomain: profile.site?.requestedDomain || '',
      },
    };
    try {
      await updateDoc(doc(db, 'users', uid), upd);
      Object.assign(profile, upd);
      $('#web-open').href = `${url}?v=${Date.now()}`;
      toast('Web guardada. Los cambios se ven en tu web en unos minutos.');
    } catch (err) { toast(errMsg(err), 'error'); }
  };

  // Dominio propio (Premium, opcional): buscar disponibilidad, pagarlo una sola vez y pedirlo; lo registramos y conectamos nosotros.
  const setup = planSpec('webdomain', settings).setup || 0;
  $('#dom-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const name = $('#dom-input').value.trim();
    if (!name) return;
    const out = $('#dom-results');
    out.innerHTML = '<div class="spinner" style="margin:6px 0"></div>';
    try {
      const { results } = await apiGet(`/domains/check?name=${encodeURIComponent(name)}`);
      out.innerHTML = results.map(r => {
        const st = r.available === true ? '✅ Disponible' : r.available === 'probable' ? '✅ Parece disponible' : r.available === false ? '❌ Ya está registrado' : '❔ No pudimos consultarlo';
        const extra = r.tld === 'com' ? ' <span class="muted small">(costo extra: la diferencia del registro .com, ~US$ 12/año)</span>' : '';
        return `<div class="row" style="justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid var(--border)">
          <span><strong>${esc(r.domain)}</strong>${extra}<br><span class="small">${st}</span></span>
          ${r.available !== false ? `<button type="button" class="btn sm ${r.tld === 'com.ar' ? 'primary' : ''}" data-ask="${esc(r.domain)}">${profile.domainPaid ? 'Pedir este' : `Pagar ${fmtMoney(setup)} y pedirlo`}</button>` : ''}
        </div>`;
      }).join('') + '<p class="muted small" style="margin:6px 0 0">“Parece disponible”: no figura registrado; lo confirmamos al registrarlo en NIC Argentina.</p>';
      $$('[data-ask]', out).forEach(b => b.onclick = async () => {
        b.disabled = true;
        try {
          // Sin pagar todavía: se paga una sola vez con Mercado Pago y al volver queda pedido.
          if (!profile.domainPaid) {
            const { initPoint } = await apiPost('/domains/checkout', { domain: b.dataset.ask });
            location.href = initPoint;
            return;
          }
          const { domain } = await apiPost('/domains/request', { domain: b.dataset.ask });
          profile.site = { ...(profile.site || {}), requestedDomain: domain };
          toast(`Pediste ${domain}. Te avisamos cuando esté andando.`);
          drawConfig(box, { uid, profile, settings });
        } catch (err) { b.disabled = false; toast(errMsg(err), 'error'); }
      });
    } catch (err) { out.innerHTML = ''; toast(errMsg(err), 'error'); }
  });
  $('#dom-change')?.addEventListener('click', () => {
    profile.site = { ...(profile.site || {}), requestedDomain: '' };
    drawConfig(box, { uid, profile, settings });
  });
}

function domainHtml(profile, settings) {
  const req = profile.site?.requestedDomain || '';
  const active = profile.domainActive && profile.siteDomain;
  const ready = active && (!profile.domainSetup || profile.domainSetup.status === 'active');
  const note = '<p class="muted small" style="margin:0">El dominio lo registramos a nombre de Quiero Mis Fotos mientras tengas el plan Premium. Si das de baja el plan, te lo transferimos a tu nombre (desde ahí, las renovaciones van por tu cuenta).</p>';
  if (ready) return `<div class="card stack"><h2 style="margin:0">Tu dominio propio</h2>
    <div class="notice ok">✅ Tu web está en <a href="https://${esc(profile.siteDomain)}" target="_blank" rel="noopener">${esc(profile.siteDomain)}</a>.</div>${note}</div>`;
  if (active) return `<div class="card stack"><h2 style="margin:0">Tu dominio propio</h2>
    <div class="notice">⏳ Estamos conectando <strong>${esc(profile.siteDomain)}</strong>. Suele tardar unas horas (a veces hasta 24 h). Te avisamos cuando esté andando.</div>${note}</div>`;
  if (req) return `<div class="card stack"><h2 style="margin:0">Tu dominio propio</h2>
    <div class="notice">📝 Pediste <strong>${esc(req)}</strong>. Lo registramos y lo conectamos a tu web (24 a 48 h hábiles). Te avisamos cuando esté andando.</div>
    <div class="row"><button type="button" class="btn sm ghost" id="dom-change">Elegir otro nombre</button></div>${note}</div>`;
  return `
    <form class="card stack" id="dom-form">
      <h2 style="margin:0">Tu dominio propio</h2>
      <p class="muted" style="margin:0">${profile.domainPaid
        ? 'Tu dominio ya está pago: elegí el nombre de tu web. Nosotros lo registramos y lo conectamos.'
        : `Opcional: tu web en <strong>tunombre.com.ar</strong> en vez de tunombre.quieromisfotos.com.ar. Se paga una sola vez, <strong>${fmtMoney(planSpec('webdomain', settings).setup || 0)}</strong>, y lo registramos y conectamos nosotros (la renovación anual corre por nuestra cuenta mientras tengas Premium).`}</p>
      <div class="row"><input type="text" id="dom-input" placeholder="tunombre" autocomplete="off" autocapitalize="none" style="max-width:260px"><button class="btn primary">Buscar</button></div>
      <div id="dom-results"></div>
      ${note}
    </form>`;
}
