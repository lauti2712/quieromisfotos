// Panel del álbum: «Entregar las fotos con mi logo». Se elige con el álbum vacío, antes de subir.
import { db, doc, getDoc, updateDoc } from './fb.js';
import { $, esc, toast, errMsg } from './util.js';
import { uploadAsset, loadLogoBitmap } from './api.js';
import { planOf } from './data.js';
import { drawSampleScene } from './watermark.js';
import { LOGO_POS, LOGO_SIZES, DEFAULT_DELIVER, deliverLogoOf, deliverLogoAllowed, drawDeliverLogo, posLabel } from './deliver-logo.js';

const MAX_LOGO = 1800;

// Recorta los bordes transparentes (si no, el logo sale chico y corrido) y lo limita a 1800 px. Avisa si no tiene transparencia.
async function cleanLogo(src) {
  const bmp = await createImageBitmap(src);
  const k = Math.min(1, MAX_LOGO / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const { data } = ctx.getImageData(0, 0, c.width, c.height);
  let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1, solid = true;
  for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
    const a = data[(y * c.width + x) * 4 + 3];
    if (a < 250) solid = false;
    if (a > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) throw new Error('Ese logo está vacío: es todo transparente.');
  const o = document.createElement('canvas');
  o.width = x1 - x0 + 1; o.height = y1 - y0 + 1;
  o.getContext('2d').drawImage(c, -x0, -y0);
  const blob = await new Promise(r => o.toBlob(r, 'image/png'));
  return { blob, bmp: await createImageBitmap(o), solid };
}

// onSaved(set): vuelve a armar la zona de subida con la opción nueva. busy(): hay una subida en curso.
export function mountDeliverLogo(box, { ev, set, uid, profile, settings, busy, onSaved }) {
  const cur = deliverLogoOf(set);
  const has = (set.photoCount || 0) > 0;
  const allowed = deliverLogoAllowed(planOf(profile), settings);
  if (has) {
    box.innerHTML = cur
      ? `<div class="card row" style="gap:12px"><img src="${esc(cur.url)}" alt="Logo" style="height:40px;max-width:120px;object-fit:contain;background:#3a3f4b;border-radius:8px;padding:4px">
          <span class="small" style="flex:1;min-width:200px">🏷️ <strong>Las fotos de este álbum se entregan con este logo</strong>, ${esc(posLabel(cur.pos))}. Ya hay fotos subidas, así que no se puede cambiar.</span></div>`
      : '';
    return;
  }
  if (!allowed && !cur) {
    box.innerHTML = '<div class="card small">🏷️ <strong>Entregar las fotos con tu logo</strong> está disponible en los planes Pro y Premium. <a href="#/web">Ver planes</a></div>';
    return;
  }

  const cfg = { pos: cur?.pos || DEFAULT_DELIVER.pos, size: cur?.size || DEFAULT_DELIVER.size };
  const mine = profile.watermark?.logoKey || '';
  let logo = null;      // { bmp, blob } nuevo, o { bmp, saved: true } el que ya tiene el álbum
  let photo = null;     // foto propia para probar
  const opts = (list, sel) => list.map(o => `<option value="${o.id}" ${o.id === sel ? 'selected' : ''}>${o.label}</option>`).join('');
  box.innerHTML = `<div class="card stack">
    <label class="check"><input type="checkbox" id="dl-on" ${cur ? 'checked' : ''}> <span>🏷️ <strong>Entregar las fotos con mi logo</strong> <span class="muted small">— la foto que descarga el comprador lleva tu logo en un borde</span></span></label>
    <div id="dl-body" class="stack" ${cur ? '' : 'hidden'}>
      <div class="notice warn small" style="margin:0">⚠️ <strong>Elegilo antes de subir.</strong> El logo queda grabado en cada foto: después de subir la primera no se puede cambiar ni sacar (habría que borrar las fotos y subirlas de nuevo). Al comprador le avisamos antes de pagar.</div>
      <div class="grid2">
        <div class="stack">
          <div class="stack" style="gap:6px"><strong>Logo</strong>
            <span class="muted small">PNG o WEBP con fondo transparente. Puede ser el tuyo, el del evento o el de un sponsor. Se usa solo en este álbum.</span>
            <div class="row" style="flex-wrap:wrap">
              ${mine ? '<button type="button" class="btn sm" id="dl-mine">Usar mi logo de siempre</button>' : ''}
              <label class="btn sm" style="margin:0">Subir ${mine ? 'otro' : 'un'} logo<input type="file" id="dl-file" accept="image/png,image/webp" hidden></label>
            </div>
            <span class="small" id="dl-warn"></span></div>
          <label class="field">Dónde va<select id="dl-pos">${opts(LOGO_POS, cfg.pos)}</select></label>
          <label class="field">Tamaño<select id="dl-size">${opts(LOGO_SIZES, cfg.size)}</select></label>
          <label class="btn sm" style="margin:0;justify-self:start">🖼️ Probar con una foto mía<input type="file" id="dl-test" accept="image/jpeg,image/png,image/webp" hidden></label>
        </div>
        <div><div id="dl-prev" class="row" style="align-items:flex-end;gap:10px;flex-wrap:nowrap"></div>
          <p class="muted small" style="margin:6px 0 0">Así la recibe quien la compra.</p></div>
      </div>
    </div>
    <div class="row end" id="dl-foot" hidden><button type="button" class="btn primary" id="dl-save">Guardar</button></div>
  </div>`;

  const draw = () => {
    const prev = $('#dl-prev', box);
    prev.innerHTML = '';
    const dims = photo ? [[photo.width, photo.height]] : [[720, 480], [360, 540]];
    for (const [w0, h0] of dims) {
      const k = Math.min(1, 900 / Math.max(w0, h0));
      const c = document.createElement('canvas');
      c.width = Math.round(w0 * k); c.height = Math.round(h0 * k);
      const ctx = c.getContext('2d');
      if (photo) ctx.drawImage(photo, 0, 0, c.width, c.height); else drawSampleScene(ctx, c.width, c.height);
      if (logo) drawDeliverLogo(ctx, c.width, c.height, logo.bmp, cfg);
      c.style.cssText = `display:block;min-width:0;flex:${c.width / c.height} 1 0;width:0;height:auto;border-radius:8px`;
      prev.appendChild(c);
    }
  };
  const changed = () => { $('#dl-foot', box).hidden = false; };
  const warn = t => { $('#dl-warn', box).textContent = t; };
  async function useLogo(src) {
    const r = await cleanLogo(src);
    logo = { bmp: r.bmp, blob: r.blob };
    warn(r.solid ? '⚠️ Este logo no tiene fondo transparente: se va a ver con un recuadro.' : '');
    changed(); draw();
  }
  const useMine = async () => {
    // Se baja con otra dirección: la copia que dejó un <img> en la caché puede no servir para leer los píxeles.
    const bmp = await loadLogoBitmap(mine);
    await useLogo(bmp);
  };

  $('#dl-on', box).onchange = e => {
    $('#dl-body', box).hidden = !e.target.checked;
    changed();
    if (e.target.checked && !logo && mine) useMine().catch(err => toast(errMsg(err), 'error'));
    else draw();
  };
  $('#dl-mine', box)?.addEventListener('click', () => useMine().catch(err => toast(errMsg(err), 'error')));
  $('#dl-file', box).onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (!/^image\/(png|webp)$/.test(f.type)) return toast('El logo tiene que ser PNG o WEBP.', 'error');
    if (f.size > 10e6) return toast('El logo debe pesar menos de 10 MB.', 'error');
    try { await useLogo(f); } catch (err) { toast(errMsg(err), 'error'); }
  };
  $('#dl-pos', box).onchange = e => { cfg.pos = e.target.value; changed(); draw(); };
  $('#dl-size', box).onchange = e => { cfg.size = e.target.value; changed(); draw(); };
  $('#dl-test', box).onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { photo?.close?.(); photo = await createImageBitmap(f, { imageOrientation: 'from-image' }); draw(); }
    catch { toast('No se pudo abrir esa foto.', 'error'); }
  };
  $('#dl-save', box).onclick = async e => {
    const on = $('#dl-on', box).checked;
    if (on && !logo) return toast('Elegí un logo o destildá la opción.', 'error');
    if (busy()) return toast('Hay fotos subiendo: esperá a que terminen.', 'error');
    const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Guardando…';
    try {
      const ref = doc(db, 'events', ev.id, 'sets', uid);
      if (((await getDoc(ref)).data()?.photoCount || 0) > 0) throw new Error('El álbum ya tiene fotos: el logo no se puede cambiar. Recargá la página.');
      let val = null;
      if (on) {
        // Cada álbum guarda su propia copia: si después cambia su logo de siempre, este álbum sigue igual.
        const up = logo.saved ? { key: cur.key, url: cur.url } : await uploadAsset('dlogo', logo.blob);
        val = { key: up.key, url: up.url, pos: cfg.pos, size: cfg.size };
      }
      await updateDoc(ref, { deliverLogo: val });
      set.deliverLogo = val;
      toast(on ? 'Listo: las fotos que subas a este álbum se entregan con el logo.' : 'Listo: las fotos se entregan sin logo.');
      onSaved(set);
    } catch (err) { toast(errMsg(err), 'error'); btn.disabled = false; btn.textContent = 'Guardar'; }
  };
  if (cur) loadLogoBitmap(cur.key).then(bmp => { if (!logo) { logo = { bmp, saved: true }; draw(); } }).catch(() => warn('⚠️ No se pudo cargar el logo guardado: subilo de nuevo.'));
  draw();
}
