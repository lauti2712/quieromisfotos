// Logo del fotógrafo en la foto que descarga el comprador (opcional, por álbum). Se graba en el original al subirlo.
// set.deliverLogo: { key, url, pos, size } | null. Se elige con el álbum vacío: después de la primera foto no cambia
// (lo exigen las reglas), así todas las fotos del álbum salen igual y el aviso al comprador siempre es cierto.
// Módulo puro (sin Firebase ni DOM): lo usan el Web Worker de imágenes, el panel y el sitio.
export const LOGO_POS = [
  { id: 'br', label: 'Abajo a la derecha' },
  { id: 'bl', label: 'Abajo a la izquierda' },
  { id: 'bc', label: 'Abajo al centro' },
  { id: 'tr', label: 'Arriba a la derecha' },
  { id: 'tl', label: 'Arriba a la izquierda' },
];
export const LOGO_SIZES = [{ id: 'xs', label: 'Muy chico', k: 0.085 }, { id: 's', label: 'Chico', k: 0.13 }, { id: 'm', label: 'Mediano', k: 0.19 }, { id: 'l', label: 'Grande', k: 0.27 }];
export const DEFAULT_DELIVER = { pos: 'br', size: 'm' };

export const deliverLogoOf = set => (set?.deliverLogo?.key ? set.deliverLogo : null);
export const posLabel = id => (LOGO_POS.find(p => p.id === id) || LOGO_POS[0]).label.toLowerCase();

// El superadmin decide en Plataforma si el plan Gratis también lo puede usar (por defecto, sí).
export const deliverLogoAllowed = (plan, settings) => plan !== 'free' || settings?.deliverLogoFree !== false;

const sizeOf = id => LOGO_SIZES.find(s => s.id === id) || LOGO_SIZES.find(s => s.id === DEFAULT_DELIVER.size);

// Dónde va el logo en una foto de w×h. El tamaño es por superficie (un logo apaisado y uno cuadrado pesan parecido),
// con tope para que nunca tape la foto.
export function logoBox(w, h, lw, lh, { pos, size } = DEFAULT_DELIVER) {
  const min = Math.min(w, h), { k } = sizeOf(size);
  const ar = lw / lh;
  let bw = k * min * Math.sqrt(ar), bh = bw / ar;
  const fit = Math.min(1, (w * 0.5) / bw, (h * 0.3) / bh);
  bw *= fit; bh *= fit;
  const m = min * 0.035;
  const p = LOGO_POS.some(x => x.id === pos) ? pos : 'br';
  return {
    x: p[1] === 'l' ? m : p[1] === 'c' ? (w - bw) / 2 : w - bw - m,
    y: p[0] === 't' ? m : h - bh - m,
    w: bw, h: bh,
  };
}

// Devuelve el tamaño que usó: si un navegador tiene en caché una versión que no conoce el elegido, no se sube (uploader.js).
export function drawDeliverLogo(ctx, w, h, logo, cfg) {
  const b = logoBox(w, h, logo.width, logo.height, cfg);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // Sombra suave: un logo blanco se lee también sobre el cielo.
  ctx.shadowColor = 'rgba(0,0,0,.4)';
  ctx.shadowBlur = Math.min(w, h) * 0.006;
  ctx.drawImage(logo, b.x, b.y, b.w, b.h);
  ctx.restore();
  return sizeOf(cfg?.size).id;
}
