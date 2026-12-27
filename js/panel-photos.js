// Panel: subida masiva y gestión de fotos del set de un fotógrafo en un evento.
import {
  db, collection, doc, getDoc, getDocs, query, where, orderBy, limit, startAfter, writeBatch, Timestamp,
} from './fb.js';
import { $, $$, esc, toast, errMsg, fmtBytes, setBytes, fmtMoney } from './util.js';
import { createUploader, fileKey, interruptedUpload, clearInterrupted } from './uploader.js';
import { uploadSession, postWithToken, loadLogoBitmap, putBlob } from './api.js';
import { processFile } from './image-proc.js';
import { DEFAULT_WATERMARK, wantsLogo } from './watermark.js';
import { protectOf } from './protect.js';
import { deliverLogoOf, posLabel } from './deliver-logo.js';
import { albumBytesLimit } from './data.js';
import { fmtGB, LEGACY_PHOTO_BYTES } from './plans-core.js';

const PAGE = 120;
let activeUploader = null;

window.addEventListener('beforeunload', e => {
  if (activeUploader?.busy()) { e.preventDefault(); e.returnValue = ''; }
});

// Foto sacada de la venta: oculta (álbum público) u off (álbum privado, donde todas van hidden).
const isOff = p => (p.priv ? !!p.off : !!p.hidden);

export function uploadsInProgress() {
  return !!activeUploader?.busy();
}

// team: modo colaborador del plan Empresas (uid = la empresa, me = el colaborador): sube al álbum de la empresa y ve solo sus fotos.
export async function mountPhotos(box, { ev, set, uid, profile, settings, bibs = false, team = '', me = '', others = () => [] }) {
  const subs = (set.subalbums || []).slice().sort((a, b) => a.order - b.order);
  const subName = id => subs.find(s => s.id === id)?.name || 'Sin sub-álbum';
  const dlv = !!ev.delivery; // entrega privada: sin marca de agua, sin precios ni dorsales, fotos siempre ocultas al público
  const dl = dlv ? null : deliverLogoOf(set); // el original que descarga el comprador lleva el logo del fotógrafo
  const subOptions = (sel = '') => `<option value="">Sin sub-álbum</option>${subs.map(s => `<option value="${s.id}" ${s.id === sel ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}`;

  box.innerHTML = `
    <div class="card stack">
      <div class="row" style="justify-content:space-between">
        <h2 style="margin:0">Subir fotos</h2>
        <label class="row small">Destino <select id="up-sub" style="width:auto">${subOptions()}</select></label>
      </div>
      <label class="dropzone" id="dz">
        <input type="file" id="up-files" multiple accept="image/jpeg,image/png,image/webp" hidden>
        <strong>Arrastrá las fotos acá</strong>
        <span class="muted small">o tocá para elegirlas · JPG, PNG o WEBP · ${dlv ? 'sin marca de agua: es una entrega privada' : 'la marca de agua se aplica en tu dispositivo'}</span>
      </label>
      ${/Android/i.test(navigator.userAgent) ? `<div class="notice small" style="margin:0">📱 La galería de Android deja elegir <strong>hasta 100 fotos</strong> por vez. ¿Son más? <a href="#" id="up-files-all"><strong>Elegilas desde Archivos</strong></a>: abrí la carpeta de las fotos (por ejemplo DCIM › Camera) y tocá «Seleccionar todo».
        <input type="file" id="up-files2" multiple hidden></div>` : ''}
      ${dlv ? `<div class="notice small stack" style="margin:0;gap:4px">
        <span>🔒 <strong>Entrega privada.</strong> Las fotos no aparecen en el sitio ni en Google: las ve solo quien tenga el link y la clave. Se ven sin marca de agua y se descargan en su calidad original.</span>
        <span>💾 <strong>No borres los originales de tu computadora o disco.</strong> La entrega se borra sola cuando vence.</span>
      </div>` : `<div class="notice small stack" style="margin:0;gap:4px">
        <span>🛡️ <strong>Tus fotos no corren riesgo.</strong> Los compradores solo ven una <strong>vista previa</strong>: más chica, de menor calidad y con marca de agua. El original queda guardado en privado y solo lo descarga quien la compra, <strong>${dl ? `con el logo que elegiste (${esc(posLabel(dl.pos))})` : 'tal cual lo subiste'}</strong>.</span>
        <span>💾 <strong>No borres los originales de tu computadora o disco.</strong> Los guardamos para vender y entregar las fotos mientras el álbum está a la venta, pero no garantizamos que queden guardados para siempre (se borran cuando el álbum se cierra o vence).</span>
      </div>`}
      <div id="up-cut"></div>
      <div id="up-fix"></div>
      <p class="muted small mobile-only" style="margin:6px 0 0">📱 Desde el celular: dejá esta pantalla abierta mientras sube (si bloqueás el celular o cambiás de app, se pausa). Si se corta la conexión o volvés después, sigue sola desde donde quedó.</p>
      <div id="up-big" class="up-big hidden"></div>
      <div id="up-status" class="hidden">
        <div class="row" style="justify-content:space-between">
          <span id="up-summary" class="small"></span>
          <span class="row"><button class="btn sm primary hidden" id="up-full">➕ Comprar más espacio</button><button class="btn sm hidden" id="up-retry">Reintentar fallidas</button><button class="btn sm" id="up-clear">Limpiar terminadas</button></span>
        </div>
        <div class="progress"><span id="up-bar"></span></div>
        <div id="up-notime"></div>
        <div id="up-list" class="up-list"></div>
      </div>
    </div>
    <div class="card stack">
      <div class="row" style="justify-content:space-between">
        <h2 style="margin:0">Mis fotos <span class="muted small" id="ph-count"></span></h2>
        <span class="row"><select id="ph-by" class="hidden" style="width:auto" aria-label="Fotógrafo"></select>
        <select id="ph-filter" style="width:auto"><option value="*">Todas</option>${subOptions()}</select></span>
      </div>
      <div class="row toolbar" id="ph-tools">
        <label class="check small"><input type="checkbox" id="ph-all"> Seleccionar todas</label>
        <span class="muted small" id="ph-sel"></span>
        <span class="spacer" style="flex:1"></span>
        <select id="ph-move" style="width:auto" disabled><option value="-">Mover a…</option>${subOptions().replace('value=""', 'value="__none"')}</select>
        ${team || dlv ? '' : '<button class="btn sm" id="ph-price" disabled title="Precio distinto o fuera de packs para las fotos elegidas">💲 Precio</button>'}
        <button class="btn sm ${dlv ? 'hidden' : ''}" id="ph-bibs" disabled title="Corregir los dorsales de la foto seleccionada">🔢 Dorsales</button>
        <button class="btn sm ${dlv ? 'hidden' : ''}" id="ph-hide" disabled>Ocultar</button>
        <button class="btn sm ${dlv ? 'hidden' : ''}" id="ph-show" disabled>Mostrar</button>
        <button class="btn sm danger" id="ph-del" disabled>Borrar</button>
      </div>
      <div id="ph-grid" class="photo-grid"></div>
      <div class="row" style="justify-content:center"><button class="btn hidden" id="ph-more">Cargar más</button></div>
    </div>
    <button type="button" class="up-fab hidden" id="up-fab">📤 Subir fotos</button>`;
  // Celular: botón fijo para subir mientras la zona de subida no está a la vista.
  $('#up-fab', box).onclick = () => $('#up-files').click();
  new IntersectionObserver(([en], obs) => {
    if (!document.body.contains(box)) return obs.disconnect();
    $('#up-fab', box).classList.toggle('hidden', en.isIntersecting);
  }).observe($('#dz', box));

  // ------------------------------------------------ listado
  // Plan Empresas (vista de la empresa): quién sacó cada foto y filtro por fotógrafo.
  let names = null;
  if (!team) {
    const t = (await getDoc(doc(db, 'teams', uid)).catch(() => null))?.data();
    if ((t?.members || []).length) {
      names = { [uid]: 'Vos', ...Object.fromEntries(t.members.map(m => [m, t.memberInfo?.[m]?.name || 'Fotógrafo'])) };
      $('#ph-by').innerHTML = `<option value="*">Todos los fotógrafos</option>${Object.entries(names).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('')}`;
      $('#ph-by').classList.remove('hidden');
    }
  }
  let photos = [];
  let cursor = null;
  const selected = new Set();

  async function load(reset) {
    if (reset) { photos = []; cursor = null; selected.clear(); }
    const f = $('#ph-filter').value;
    const cons = [where('eventId', '==', ev.id), where('photographerUid', '==', uid)];
    if (team) cons.push(where('uploadedBy', '==', me));
    else if (names && $('#ph-by').value !== '*') cons.push(where('uploadedBy', '==', $('#ph-by').value));
    if (f !== '*') cons.push(where('subalbumId', '==', f));
    cons.push(orderBy('takenAt'), limit(PAGE));
    if (cursor) cons.push(startAfter(cursor));
    const snap = await getDocs(query(collection(db, 'photos'), ...cons));
    cursor = snap.docs.at(-1) || cursor;
    // Las fotos recién subidas ya pueden estar en la lista: no repetirlas.
    const have = new Set(photos.map(p => p.id));
    photos.push(...snap.docs.filter(d => !have.has(d.id)).map(d => ({ id: d.id, ...d.data() })));
    $('#ph-more').classList.toggle('hidden', snap.docs.length < PAGE);
    draw();
  }

  function draw() {
    $('#ph-count').textContent = `(${set.photoCount || 0} · ${fmtBytes(setBytes(set))})`;
    $('#ph-grid').innerHTML = photos.length ? photos.map(p => `
      <label class="ph ${isOff(p) && !dlv ? 'is-hidden' : ''} ${selected.has(p.id) ? 'sel' : ''}" data-id="${p.id}">
        <img src="${esc(p.thumbUrl)}" alt="" loading="lazy">
        <input type="checkbox" ${selected.has(p.id) ? 'checked' : ''}>
        <span class="ph-meta">${isOff(p) && !dlv ? '<span class="pill warn">Oculta</span>' : ''}${subs.length ? `<span class="pill">${esc(subName(p.subalbumId))}</span>` : ''}${names && p.uploadedBy && p.uploadedBy !== uid ? `<span class="pill" title="La sacó">📷 ${esc(names[p.uploadedBy] || 'Ex miembro')}</span>` : ''}${p.price > 0 ? `<span class="pill accent" title="Precio especial, fuera de packs">💲 ${fmtMoney(p.price)}</span>` : p.noPack ? '<span class="pill accent">Fuera de packs</span>' : ''}${(p.bibs || []).length ? `<span class="pill ok" title="Dorsales">#${p.bibs.map(esc).join(' #')}</span>` : ''}</span>
      </label>`).join('') : '<div class="empty" style="grid-column:1/-1">Todavía no subiste fotos a este evento.</div>';
    $$('#ph-grid .ph input').forEach(cb => cb.onchange = () => {
      const id = cb.closest('.ph').dataset.id;
      cb.checked ? selected.add(id) : selected.delete(id);
      cb.closest('.ph').classList.toggle('sel', cb.checked);
      tools();
    });
    tools();
  }

  function tools() {
    const n = selected.size;
    $('#ph-sel').textContent = n ? `${n} seleccionada${n > 1 ? 's' : ''}` : '';
    ['ph-move', 'ph-hide', 'ph-show', 'ph-del', 'ph-price'].forEach(id => { if ($('#' + id)) $('#' + id).disabled = !n; });
    $('#ph-bibs').disabled = n !== 1;
    $('#ph-all').checked = n > 0 && n === photos.length;
  }

  // Fotógrafo y sub-álbum no se combinan (cada combinación necesitaría su propio índice).
  $('#ph-filter').onchange = () => { $('#ph-by').value = '*'; load(true).catch(e => toast(errMsg(e), 'error')); };
  $('#ph-by').onchange = () => { $('#ph-filter').value = '*'; load(true).catch(e => toast(errMsg(e), 'error')); };
  $('#ph-more').onclick = () => load(false).catch(e => toast(errMsg(e), 'error'));
  $('#ph-all').onchange = e => { selected.clear(); if (e.target.checked) photos.forEach(p => selected.add(p.id)); draw(); };

  async function bulkUpdate(data, msg) {
    const ids = [...selected];
    try {
      for (let i = 0; i < ids.length; i += 400) {
        const b = writeBatch(db);
        ids.slice(i, i + 400).forEach(id => b.update(doc(db, 'photos', id), data));
        await b.commit();
      }
      photos.forEach(p => { if (selected.has(p.id)) Object.assign(p, data); });
      selected.clear();
      if ('subalbumId' in data && $('#ph-filter').value !== '*') photos = photos.filter(p => p.subalbumId === $('#ph-filter').value);
      draw();
      toast(msg);
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  $('#ph-move').onchange = e => {
    const v = e.target.value;
    e.target.value = '-';
    if (v === '-') return;
    bulkUpdate({ subalbumId: v === '__none' ? '' : v }, 'Fotos movidas');
  };
  // Corregir dorsales a mano (la lectura automática puede fallar si el número está tapado o movido).
  $('#ph-bibs').onclick = () => {
    const p = photos.find(x => selected.has(x.id));
    if (!p) return;
    const v = prompt('Dorsales de esta foto, separados por coma (vacío = ninguno):', (p.bibs || []).join(', '));
    if (v === null) return;
    const list = [...new Set((v.match(/\d{1,6}/g) || []).map(n => String(parseInt(n, 10))).filter(n => n !== '0'))].slice(0, 20);
    bulkUpdate({ bibs: list }, list.length ? `Dorsales: ${list.join(', ')}` : 'Dorsales borrados');
  };
  // Precio especial por foto: se cobra aparte del álbum y nunca entra en packs. Sin precio = el del álbum.
  $('#ph-price')?.addEventListener('click', () => {
    const first = photos.find(x => selected.has(x.id)) || {};
    const n = selected.size;
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `
      <div class="dlg-head"><h2>Precio de ${n} foto${n > 1 ? 's' : ''}</h2><button class="btn ghost sm" data-close>✕</button></div>
      <form class="dlg-body stack" id="pp-form">
        <p class="muted small" style="margin:0">Para fotos que valen más que el resto (ej: la del equipo completo, un festejo, una foto premiada). Le ponés un precio propio a ${n > 1 ? 'estas fotos' : 'esta foto'}; las demás siguen con el precio del álbum${set.price ? ` (${fmtMoney(set.price)})` : ''}.</p>
        <label class="field">Precio especial por foto<input type="number" id="pp-price" min="0" step="100" inputmode="numeric" value="${first.price > 0 ? first.price : ''}" placeholder="${set.price ? `Vacío = precio del álbum (${set.price})` : ''}">
          <span class="hint">⚠️ Una foto con precio especial <strong>no entra en los packs</strong> de fotos: se cobra aparte, siempre a este precio. Dejalo vacío para volver al precio del álbum.</span></label>
        <label class="check"><input type="checkbox" id="pp-nopack" ${first.noPack || first.price > 0 ? 'checked' : ''}> <span>Sacarla de los packs igual <span class="muted small">(con el precio del álbum, pero sin descuento de pack)</span></span></label>
        <div class="row end"><button class="btn primary" type="submit">Guardar</button></div>
      </form>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => dlg.remove());
    dlg.querySelector('[data-close]').onclick = () => dlg.close();
    const price = dlg.querySelector('#pp-price'), nopack = dlg.querySelector('#pp-nopack');
    const sync = () => { const has = Number(price.value) > 0; if (has) nopack.checked = true; nopack.disabled = has; };
    price.oninput = sync; sync();
    dlg.querySelector('#pp-form').onsubmit = e => {
      e.preventDefault();
      const v = Math.max(0, Math.round(Number(price.value) || 0));
      dlg.close();
      bulkUpdate({ price: v, noPack: v > 0 || nopack.checked },
        v > 0 ? `Precio especial: ${fmtMoney(v)}` : nopack.checked ? 'Fuera de packs, con el precio del álbum' : 'Vuelven al precio del álbum');
    };
    dlg.showModal();
  });
  // Álbum privado: las fotos van siempre ocultas para la base; la que el fotógrafo saca de la venta lleva off.
  $('#ph-hide').onclick = () => bulkUpdate(ev.private ? { off: true } : { hidden: true }, 'Fotos ocultas');
  $('#ph-show').onclick = () => bulkUpdate(ev.private ? { off: false } : { hidden: false }, 'Fotos visibles');
  $('#ph-del').onclick = async () => {
    const ids = [...selected];
    if (!confirm(`¿Borrar ${ids.length} foto${ids.length > 1 ? 's' : ''}? Se eliminan también los originales.`)) return;
    const btn = $('#ph-del'); btn.disabled = true; btn.textContent = 'Borrando…';
    let gone = 0, kept = 0;
    try {
      const s = await uploadSession(ev.id, team);
      for (let i = 0; i < ids.length; i += 100) {
        // El Worker borra y descuenta del álbum; las fotos vendidas con descarga vigente solo se ocultan.
        const r = await postWithToken(`/photos/${ev.id}/delete`, { ids: ids.slice(i, i + 100) }, s.token);
        for (const id of r.deleted || []) {
          const p = photos.find(x => x.id === id);
          if (p) {
            uploadedKeys?.delete(`${p.fileName}|${p.fileBytes || p.bytes}`);
            set.photoCount = Math.max(0, (set.photoCount || 0) - 1);
            set.bytesOriginal = Math.max(0, (set.bytesOriginal || 0) - (p.bytes || 0));
            set.bytesPublic = Math.max(0, (set.bytesPublic || 0) - (p.bytesPublic || 0));
          }
          photos = photos.filter(x => x.id !== id);
          selected.delete(id);
          gone++;
        }
        for (const id of r.hidden || []) {
          const p = photos.find(x => x.id === id);
          if (p) { p.hidden = true; if (p.priv) p.off = true; }
          selected.delete(id);
          kept++;
        }
      }
      if (gone) toast(`${gone} foto${gone > 1 ? 's' : ''} borrada${gone > 1 ? 's' : ''}`);
      if (kept) toast(`${kept} foto${kept > 1 ? 's' : ''} ya ${kept > 1 ? 'fueron vendidas' : 'fue vendida'}: quedan ocultas y se borran cuando vence la descarga del comprador.`);
    } catch (e) { toast(errMsg(e), 'error'); }
    btn.textContent = 'Borrar';
    draw();
  };

  // ------------------------------------------------ subida
  const wm = { ...DEFAULT_WATERMARK, ...(profile.watermark || {}), name: profile.displayName || '' };
  let logo = null;
  if (wantsLogo(wm)) {
    try { logo = await loadLogoBitmap(wm.logoKey); }
    catch { toast('No se pudo cargar tu logo; en el centro va la marca del sitio.', 'error'); }
  }

  // Logo en la foto que se entrega: si no carga, no se sube nada (quedarían fotos sin el logo en un álbum que lo promete).
  let deliver = null, deliverErr = '';
  const loadDeliver = async () => {
    if (!dl || deliver) return;
    try { deliver = { logo: await loadLogoBitmap(dl.key), pos: dl.pos, size: dl.size }; deliverErr = ''; }
    catch { deliverErr = 'No se pudo cargar el logo que va en las fotos de este álbum. Revisá la conexión y recargá la página.'; }
  };
  await loadDeliver();
  if (deliverErr) toast(deliverErr, 'error');

  if (activeUploader && !activeUploader.busy()) activeUploader.destroy();
  // Si volvió al evento mientras se sigue subiendo, se reutiliza la misma cola (no se arma otra).
  const handlers = {
    onChange: renderQueue,
    onPhoto: (p, expiresAt) => {
      set.photoCount = (set.photoCount || 0) + 1;
      set.bytesOriginal = (set.bytesOriginal || 0) + (p.bytes || 0);
      set.bytesPublic = (set.bytesPublic || 0) + (p.bytesPublic || 0);
      // El vencimiento lo fija el Worker con la primera foto.
      if (expiresAt && !set.expiresAt) set.expiresAt = Timestamp.fromMillis(expiresAt);
      const f = $('#ph-filter')?.value;
      if ((f === '*' || f === p.subalbumId) && !photos.some(x => x.id === p.id)) { photos.push(p); photos.sort((a, b) => a.takenAt.toMillis() - b.takenAt.toMillis()); }
      scheduleDraw();
    },
    onBibs: (id, list) => {
      const p = photos.find(x => x.id === id);
      if (p) { p.bibs = list; scheduleDraw(); }
      if (list.length) set.bibPhotos = (set.bibPhotos || 0) + 1;
    },
  };
  // Subida cortada (se cerró la pestaña): las ya subidas se saltean solas al volver a elegirlas.
  const cut = !(activeUploader?.busy() && activeUploader.eventId === ev.id) && interruptedUpload(ev.id);
  if (cut) {
    $('#up-cut').innerHTML = `<div class="notice warn small" style="margin:8px 0 0">⚠️ Se cortó una subida: quedaron <strong>${cut.left} de ${cut.total}</strong> fotos sin subir.
      Elegí las mismas fotos de nuevo: las que ya se subieron se saltean solas. <button type="button" class="btn sm ghost" id="up-cut-x">Entendido</button></div>`;
    $('#up-cut-x').onclick = () => { clearInterrupted(ev.id); $('#up-cut').innerHTML = ''; };
  }
  let up;
  if (activeUploader?.busy() && activeUploader.eventId === ev.id && (activeUploader.team || '') === team) { up = activeUploader; up.setHandlers(handlers); }
  else if (dlv) up = activeUploader = createUploader({ eventId: ev.id, uid, team, wm: null, logo: null, optimize: settings.optimizeOriginals !== false, bibs: false, faces: settings.selfieEnabled !== false && set.selfie !== false, protect: null, side: 1600, ...handlers });
  else up = activeUploader = createUploader({ eventId: ev.id, uid, team, wm: bibs && settings.bibsEnabled !== false ? { ...wm, mesh: false } : wm, logo, optimize: settings.optimizeOriginals !== false, bibs: bibs && settings.bibsEnabled !== false, faces: settings.selfieEnabled !== false && set.selfie !== false, protect: protectOf(settings, set.protectLevel), deliver, ...handlers });
  if (!dlv) drawRepair().catch(e => console.warn('reparar', e));
  // Fotos que se subieron dañadas: el navegador guardó la miniatura de la cámara (160x120) en vez de la foto.
  // Se vuelven a elegir los archivos (se reconocen por nombre y peso) y se suben encima, en las mismas claves.
  async function drawRepair() {
    const fixBox = $('#up-fix', box);
    if (!fixBox) return;
    const snap = await getDocs(query(collection(db, 'photos'), where('eventId', '==', ev.id), where('photographerUid', '==', uid)));
    const broken = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(p => p.width && Math.max(p.width, p.height) < 400 && (p.fileBytes || 0) > 1e6 && !p.originalDeleted);
    if (!broken.length) { fixBox.innerHTML = ''; return; }
    fixBox.innerHTML = `<div class="notice danger stack" style="margin:8px 0 0;gap:8px">
      <span>⚠️ <strong>${broken.length} foto${broken.length === 1 ? '' : 's'} se subi${broken.length === 1 ? 'ó' : 'eron'} dañada${broken.length === 1 ? '' : 's'}</strong>: el navegador guardó solo una miniatura y se ve${broken.length === 1 ? '' : 'n'} pixelada${broken.length === 1 ? '' : 's'} (también para quien la${broken.length === 1 ? '' : 's'} compró). Volvé a elegir ${broken.length === 1 ? 'ese archivo' : 'esos archivos'} y la${broken.length === 1 ? '' : 's'} reparamos: las compras ya hechas pasan a bajar la foto buena.</span>
      <span class="small">${broken.slice(0, 40).map(p => esc(p.fileName || p.id)).join(', ')}${broken.length > 40 ? '…' : ''}</span>
      <span class="small">Si podés, hacelo desde la compu. Podés elegir la carpeta entera: solo se toman estas fotos.</span>
      <div class="row" style="gap:6px"><label class="btn sm primary" style="margin:0">🛠️ Elegir las fotos para reparar<input type="file" id="fix-files" multiple accept="image/jpeg,.jpg,.jpeg" hidden></label><span class="small" id="fix-st"></span></div></div>`;
    $('#fix-files', fixBox).onchange = async e => {
      const files = [...e.target.files];
      e.target.value = '';
      if (deliverErr) { toast(deliverErr, 'error'); return; }
      const byKey = new Map(files.map(f => [`${f.name.slice(0, 120)}|${f.size}`, f]));
      const todo = broken.map(p => [p, byKey.get(`${p.fileName}|${p.fileBytes}`)]).filter(([, f]) => f);
      const st = $('#fix-st', fixBox);
      if (!todo.length) { toast('Ninguno de esos archivos coincide con las fotos dañadas (mismo nombre y peso).', 'error'); return; }
      let ok = 0, fail = 0, lastErr = '';
      const prot = protectOf(settings, set.protectLevel);
      const wmUse = bibs && settings.bibsEnabled !== false ? { ...wm, mesh: false } : wm;
      for (const [p, f] of todo) {
        st.textContent = `Reparando ${ok + fail + 1} de ${todo.length}…`;
        try {
          const r = await processFile(f, wmUse, logo, { deliver, optimize: settings.optimizeOriginals !== false, seed: p.id, protect: prot });
          if (Math.max(r.width, r.height) < 400) throw new Error('El navegador volvió a leer solo la miniatura. Probá desde la compu.');
          const ses = await uploadSession(ev.id, team);
          const vq = r.pv ? `?v=${r.pv}` : '';
          await putBlob(`/upload/preview/${ev.id}/${p.id}${vq}`, r.preview, ses.token);
          await putBlob(`/upload/thumb/${ev.id}/${p.id}${vq}`, r.thumb, ses.token);
          await putBlob(`/upload/original/${ev.id}/${p.id}`, r.original || f, ses.token);
          await postWithToken(`/photos/${ev.id}/${p.id}/repair`, { width: r.width, height: r.height }, ses.token);
          ok++;
        } catch (err) { fail++; lastErr = errMsg(err); }
      }
      st.textContent = '';
      toast(fail ? `Se repararon ${ok}; fallaron ${fail}: ${lastErr}` : `✅ Listo: se repararon ${ok} foto${ok === 1 ? '' : 's'}.`, fail ? 'error' : '');
      drawRepair();
    };
  }

  let drawT;
  const scheduleDraw = () => { clearTimeout(drawT); drawT = setTimeout(() => document.body.contains(box) && draw(), 400); };

  const LABEL = { queued: 'En cola', processing: 'Procesando…', uploading: 'Subiendo…', retrying: 'Reintentando…', done: 'Lista', error: 'Error' };
  let renderT = 0, wasActive = false;
  function renderQueue(s) {
    if (!document.body.contains(box)) return;
    const now = performance.now();
    if (now - renderT < 150 && s.active) return; // limitar re-render
    renderT = now;
    $('#up-status').classList.toggle('hidden', !s.total);
    // Resumen grande: mientras sube y, al terminar, el festejo (una vez por tanda).
    const big = $('#up-big');
    if (s.total && s.active) {
      big.className = 'up-big';
      big.innerHTML = `<strong>📤 ${s.done} de ${s.total} fotos subidas</strong><span>${s.pct}% · ya podés compartir el link: la gente ve las fotos a medida que se suben</span>`;
      wasActive = true;
    } else if (s.total && wasActive && !s.active) {
      wasActive = false;
      big.className = 'up-big done';
      big.innerHTML = `<strong>🎉 ¡Listo! Subiste ${s.done} foto${s.done === 1 ? '' : 's'}${s.failed ? ` (${s.failed} con error)` : ''}</strong><span>Ahora compartí el link para empezar a vender.</span>`;
      window.onqmfUploadDone?.({ eventId: ev.id, count: set.photoCount || s.done });
    } else if (!s.total) big.className = 'up-big hidden';
    $('#up-summary').textContent = `${s.done} de ${s.total} subidas${s.failed ? ` · ${s.failed} con error` : ''} · ${s.pct}%`;
    $('#up-bar').style.width = `${s.pct}%`;
    $('#up-retry').classList.toggle('hidden', !s.failed);
    // Fotos sin la hora de la cámara (pasadas por WhatsApp, capturas, editadas): el filtro por horario puede ubicarlas mal.
    $('#up-notime').innerHTML = s.noTime && set.showHours !== false
      ? `<div class="notice warn small" style="margin:8px 0 0">⚠️ ${s.noTime} foto${s.noTime === 1 ? '' : 's'} vino${s.noTime === 1 ? '' : 'eron'} sin la hora de la cámara (por ejemplo, pasada${s.noTime === 1 ? '' : 's'} por WhatsApp o editada${s.noTime === 1 ? '' : 's'}): en el filtro por horario pueden quedar en un horario equivocado. Si son muchas, subí los archivos originales de la cámara o desactivá el filtro por horario en este álbum (arriba, en Galería).</div>`
      : '';
    const full = s.items.some(i => i.full && i.status === 'error');
    $('#up-full').classList.toggle('hidden', !full);
    $('#up-list').innerHTML = s.items.filter(i => i.status !== 'done').slice(0, 60).map(i => `
      <div class="up-item ${i.status}">
        <span class="name">${esc(i.file.name)}</span>
        <span class="muted small">${LABEL[i.status]}${i.error ? ` — ${esc(i.error)}` : ''}</span>
        <span class="progress sm"><span style="width:${i.file.size ? Math.round((i.loaded / i.file.size) * 100) : 0}%"></span></span>
      </div>`).join('');
  }

  // Saltea las fotos que ya están subidas en este evento (mismo nombre y tamaño) o ya en la cola.
  let uploadedKeys = null;
  const addFiles = async files => {
    const all = [...files];
    files = all.filter(f => /^image\/(jpeg|png|webp)$/.test(f.type) || /\.(jpe?g|png|webp)$/i.test(f.name));
    if (all.length > files.length) toast(`${all.length - files.length} archivo${all.length - files.length === 1 ? '' : 's'} no ${all.length - files.length === 1 ? 'es foto' : 'son fotos'} JPG, PNG o WEBP: no se ${all.length - files.length === 1 ? 'sube' : 'suben'}.`);
    if (!files.length) return;
    $('#up-cut').innerHTML = '';
    if (deliverErr) { toast(deliverErr, 'error'); return; }
    const unsaved = document.querySelector('#dl-foot:not([hidden])');
    if (unsaved) { toast('Primero tocá Guardar en la opción del logo (arriba): después de subir no se puede cambiar.', 'error'); unsaved.scrollIntoView({ block: 'center' }); return; }
    // El logo se pudo elegir en otra pestaña (o lo eligió la empresa) después de abrir esta pantalla.
    if (!dlv && !up.busy()) {
      const now = await getDoc(doc(db, 'events', ev.id, 'sets', uid)).catch(() => null);
      const sig = x => (x ? [x.key, x.pos, x.size].join() : '');
      if (now?.exists() && sig(deliverLogoOf(now.data())) !== sig(dl)) { toast('Cambió la opción del logo de este álbum. Recargá la página antes de subir.', 'error'); return; }
    }
    try {
      if (!uploadedKeys) {
        const snap = await getDocs(query(collection(db, 'photos'), where('eventId', '==', ev.id), where('photographerUid', '==', uid), ...(team ? [where('uploadedBy', '==', me)] : [])));
        uploadedKeys = new Set(snap.docs.map(d => `${d.data().fileName}|${d.data().fileBytes || d.data().bytes}`));
      }
    } catch (e) { console.warn('duplicados', e); }
    let fresh = uploadedKeys ? files.filter(f => !uploadedKeys.has(fileKey(f))) : files;
    const dups = files.length - fresh.length; // ya subidas antes
    // Espacio de la cuenta: se suben solo las que entran (por el peso de cada archivo; las que ya están en la cola
    // cuentan con el peso promedio de las fotos del álbum).
    const max = albumBytesLimit(set, settings, profile, others());
    if (max) {
      const avg = set.photoCount ? (set.bytesOriginal || 0) / set.photoCount : LEGACY_PHOTO_BYTES;
      let room = Math.max(0, max - (set.bytesOriginal || 0) - up.summary().active * avg), n = 0;
      while (n < fresh.length && fresh[n].size <= room) room -= fresh[n++].size;
      if (n < fresh.length) {
        toast(n ? `Te queda espacio para ${n} foto${n === 1 ? '' : 's'} más (${fmtGB(max)} en tu plan). Se suben las primeras ${n}.` : `Se llenó el espacio de tu plan (${fmtGB(max)} entre todos tus álbumes).`, 'error');
        fresh = fresh.slice(0, n);
        if (!n) { window.onqmfAlbumFull?.(); return; }
      }
    }
    const skipped = dups + up.add(fresh, $('#up-sub').value);
    fresh.forEach(f => uploadedKeys?.add(fileKey(f)));
    if (skipped) toast(`${skipped} foto${skipped > 1 ? 's' : ''} ya estaba${skipped > 1 ? 'n' : ''} subida${skipped > 1 ? 's' : ''}: no se repite${skipped > 1 ? 'n' : ''}.`);
  };
  $('#up-files').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
  // Android: el selector de "Archivos" (sin filtro de tipo) no tiene el tope de 100 de la galería; addFiles deja solo las fotos.
  if ($('#up-files-all')) {
    $('#up-files-all').onclick = e => { e.preventDefault(); $('#up-files2').click(); };
    $('#up-files2').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
  }
  const dz = $('#dz');
  dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('over'));
  dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('over'); addFiles(e.dataTransfer.files); });
  $('#up-retry').onclick = () => up.retryFailed();
  $('#up-full').onclick = () => window.onqmfAlbumFull?.();
  $('#up-clear').onclick = () => up.clearDone();

  await load(true);
}
