// Planes de Quiero Mis Fotos (desde dic-2026): Gratis, Pro (id 'web') y Premium (id 'webdomain'). Lite y Empresas quedan
// solo por compatibilidad (no se ofrecen; los suscriptores de Lite pasaron a Pro).
// Módulo puro: lo usan el sitio, el panel y el Worker. Los valores se editan en Plataforma; acá están los de por defecto.
//   price: abono mensual · setup: dominio propio (opcional en Premium, pago único aparte) · year: abono anual
//   storageGB: espacio para los originales entre todos los álbumes
//   fee: comisión % · portfolio: fotos · albumPhotos: tope de fotos por álbum · days: días de venta · stats: nivel de estadísticas (1-4)
//   web: web propia · domain: dominio propio · team: colaboradores incluidos (pueden subir a los álbumes de la cuenta)
export const PAID_PLANS = ['lite', 'web', 'webdomain', 'empresa'];
// Planes que se ofrecen hoy (los demás siguen andando para quien los tenga, pero no se pueden contratar).
export const OFFERED_PLANS = ['free', 'web', 'webdomain'];
export const PLAN_NAMES = { free: 'Gratis', lite: 'Lite', web: 'Pro', webdomain: 'Premium', empresa: 'Empresas' };
export const GB = 1024 ** 3;
// Packs y bonos viejos se daban en fotos: se pasan a espacio con este peso por foto (el promedio real es ~5,7 MB).
export const LEGACY_PHOTO_BYTES = 6 * 1024 ** 2;
// "1,5 GB" / "10 GB".
export const fmtGB = bytes => `${(Math.round((bytes / GB) * 10) / 10).toLocaleString('es-AR')} GB`;
// Fotos aproximadas que entran en tantos GB (a ~6 MB por foto, redondeado a la centena).
export const photosInGB = gb => Math.max(100, Math.round((gb * 1024) / 6 / 100) * 100);
// Períodos de pago de la suscripción: meses que cubre cada cobro y campo de precio en planSpec.
export const PERIODS = { month: { months: 1, key: 'price', label: 'Mensual' }, quarter: { months: 3, key: 'quarter', label: 'Trimestral' }, year: { months: 12, key: 'year', label: 'Anual' } };

export function planOf(user, now = Date.now()) {
  const t = user?.proUntil?.toMillis?.() ?? user?.proUntil?.getTime?.() ?? 0;
  return PAID_PLANS.includes(user?.plan) && t > now ? user.plan : 'free';
}

// Promo de comisión (Plataforma): hasta promoUntil (inclusive, hora Argentina) la comisión de todos los planes
// baja a promoFee si es menor. 0 o sin fecha = sin promo. Por defecto: 3% hasta el 15/11/2026 (lanzamiento).
export function promoOf(st, now = Date.now()) {
  st = st || {};
  const fee = 'promoFee' in st ? Number(st.promoFee) || 0 : 3;
  const until = 'promoUntil' in st ? String(st.promoUntil || '') : '2026-11-15';
  if (!(fee > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(until)) return null;
  return now <= Date.parse(`${until}T23:59:59-03:00`) ? { fee, until } : null;
}

export function planSpec(planId, st, now = Date.now()) {
  const p = basePlanSpec(planId, st);
  const promo = promoOf(st, now);
  return promo && promo.fee < p.fee ? { ...p, baseFee: p.fee, fee: promo.fee, promoUntil: promo.until } : { ...p, baseFee: p.fee };
}

// Espacio de la cuenta (originales de todos los álbumes, en GB) y álbumes activos a la vez (0 = sin tope).
// Se editan en Plataforma: {prefijo}StorageGB y {prefijo}Albums.
const PLAN_PREFIX = { free: 'free', lite: 'lite', web: 'web', webdomain: 'webDomain', empresa: 'empresa' };
const STORAGE_GB = { free: 3, lite: 10, web: 10, webdomain: 30, empresa: 30 };
// Entregas privadas (álbumes para entregar trabajos ya cobrados, sin venta): [activas a la vez, fotos por entrega, meses].
// Se editan en Plataforma: {prefijo}Deliveries, {prefijo}DeliveryPhotos, {prefijo}DeliveryMonths. 0 entregas = el plan no las tiene.
// Desde dic-2026 solo en Premium (y Empresas, que ya no se ofrece).
const DELIVERY = { free: [0, 0, 0], lite: [0, 0, 0], web: [0, 0, 0], webdomain: [10, 4000, 12], empresa: [20, 5000, 12] };
function basePlanSpec(planId, st) {
  st = st || {};
  const id = PLAN_PREFIX[planId] ? planId : 'free', px = PLAN_PREFIX[id];
  const lim = { storageGB: Math.max(0, Number(st[`${px}StorageGB`] ?? STORAGE_GB[id]) || 0), albums: Number(st[`${px}Albums`] ?? (id === 'free' ? 1 : 0)) || 0,
    // Abono trimestral (3 meses juntos): 0 = no se ofrece.
    quarter: id === 'free' ? 0 : Number(st[`${px}QuarterPrice`]) || 0,
    deliveries: Math.max(0, Number(st[`${px}Deliveries`] ?? DELIVERY[id][0]) || 0),
    deliveryPhotos: Math.max(0, Number(st[`${px}DeliveryPhotos`] ?? DELIVERY[id][1]) || 0),
    deliveryMonths: Math.max(0, Number(st[`${px}DeliveryMonths`] ?? DELIVERY[id][2]) || 0) };
  const raw = planSpecRaw(planId, st);
  // Dominio propio: pago único aparte (opcional, solo en Premium). {prefijo}SetupPrice; si no está, sale del viejo
  // "primer mes" (first − mensual).
  if (raw.first != null) {
    const setup = Math.max(0, Number(st[`${px}SetupPrice`] ?? (raw.first - raw.price)) || 0);
    Object.assign(raw, { setup, first: raw.price + setup });
  }
  return { ...raw, ...lim };
}
function planSpecRaw(planId, st) {
  const base = st.retentionDays ?? 14;
  switch (planId) {
    case 'lite': return { price: st.litePrice ?? 4900, year: st.liteYearPrice ?? 49000, fee: st.liteFeePercent ?? 5, portfolio: st.litePortfolioLimit ?? 30,
      albumPhotos: st.liteAlbumPhotos ?? 800, days: st.liteRetentionDays ?? base, featured: !!(st.liteFeatured ?? false), stats: 2, profileCustom: true };
    case 'web': return { price: st.webPrice ?? 6900, year: st.webYearPrice ?? 0, fee: st.webFeePercent ?? 4, portfolio: st.webPortfolioLimit ?? 30,
      albumPhotos: st.webAlbumPhotos ?? 1500, days: st.webRetentionDays ?? 7, featured: !!(st.webFeatured ?? false), stats: 3, profileCustom: true, shortLinks: true, web: true };
    case 'webdomain': return { price: st.webDomainPrice ?? 15900, first: st.webDomainFirstPrice ?? 24900, year: st.webDomainYearPrice ?? 0,
      fee: st.webDomainFeePercent ?? 3, portfolio: st.webDomainPortfolioLimit ?? 50, albumPhotos: st.webDomainAlbumPhotos ?? 3000, days: st.webDomainRetentionDays ?? 7,
      featured: !!(st.webDomainFeatured ?? true), stats: 4, profileCustom: true, shortLinks: true, web: true, domain: true, priority: true };
    case 'empresa': return { price: st.empresaPrice ?? 24900, first: st.empresaFirstPrice ?? 33900, year: st.empresaYearPrice ?? 249000,
      fee: st.empresaFeePercent ?? 3, portfolio: st.empresaPortfolioLimit ?? 100, albumPhotos: st.empresaAlbumPhotos ?? 5000, days: st.empresaRetentionDays ?? 30,
      featured: !!(st.empresaFeatured ?? true), stats: 4, profileCustom: true, shortLinks: true, web: true, domain: true, priority: true,
      team: st.empresaSeats ?? 5, seatPrice: st.empresaSeatPrice ?? 3000 };
    default: return { price: 0, fee: st.freeFeePercent ?? 6, portfolio: st.freePortfolioLimit ?? 12, albumPhotos: st.freeAlbumPhotos ?? 300,
      days: st.freeRetentionDays ?? base, featured: false, stats: 1 };
  }
}

// Álbumes activos a la vez: ilimitado en los planes pagos; en Gratis, 1 + los álbumes de prueba que dio el superadmin
// (users.albumBonus = { count, until }) mientras estén vigentes.
export function albumBonusOf(user, now = Date.now()) {
  const b = user?.albumBonus;
  const until = b?.until?.toMillis?.() ?? b?.until?.getTime?.() ?? 0;
  return b && b.count > 0 && until > now ? { count: b.count, until } : null;
}
// Espacio de prueba: más GB por un tiempo (users.photoBonus = { gb, until }, solo superadmin; los viejos traen { photos }).
export function photoBonusOf(user, now = Date.now()) {
  const b = user?.photoBonus;
  const until = b?.until?.toMillis?.() ?? b?.until?.getTime?.() ?? 0;
  const bytes = (Number(b?.gb) || 0) * GB + (Number(b?.photos) || 0) * LEGACY_PHOTO_BYTES;
  return b && bytes > 0 && until > now ? { bytes, gb: Math.round((bytes / GB) * 10) / 10, until } : null;
}
export function activeAlbumLimit(user, st, now = Date.now()) {
  const n = planSpec(planOf(user, now), st, now).albums;
  return n > 0 ? n + (albumBonusOf(user, now)?.count || 0) : Infinity;
}

// Entregas privadas: un día de plazo = 30 días por mes.
export const deliveryDays = rules => (rules?.deliveryMonths || 0) * 30;

// Lo que rige hoy para un fotógrafo, según su plan vigente.
export function rulesFor(user, st = {}) {
  const plan = planOf(user);
  return { plan, ...planSpec(plan, st) };
}

// Espacio de la cuenta (bytes): cuentan los originales de todos sus álbumes mientras existan (al borrarse, se libera).
// Los packs de espacio extra (sets.extraBytes; los viejos, sets.extraPhotos) suman mientras exista el álbum donde se
// compraron (no en Gratis). sets: los sets de la cuenta (cualquier orden; los nulos se ignoran). max 0 = sin tope.
export function storageQuota(user, st, sets) {
  const r = rulesFor(user, st);
  const live = (sets || []).filter(s => s && !s.originalsDeleted);
  const used = live.reduce((a, s) => a + Math.max(0, s.bytesOriginal || 0), 0);
  if (!(r.storageGB > 0)) return { max: 0, used };
  const extra = r.plan === 'free' ? 0 : live.reduce((a, s) => a + (s.extraBytes || 0) + (s.extraPhotos || 0) * LEGACY_PHOTO_BYTES, 0);
  return { max: r.storageGB * GB + extra + (photoBonusOf(user)?.bytes || 0), used };
}
// Hasta cuántos bytes de originales puede tener este álbum (0 = sin tope): los que ya tiene + lo que queda libre en la cuenta.
// others: los demás sets de la cuenta (sin este).
export function albumBytesLimit(set, st, user, others = []) {
  const q = storageQuota(user, st, [set, ...others]);
  return q.max ? Math.max(0, set?.bytesOriginal || 0) + Math.max(0, q.max - q.used) : 0;
}

// Colaboradores que puede tener la cuenta (0 si su plan no es Empresas).
// teamExtraSeats: lugares que da el superadmin · teamPaidSeats: lugares que la empresa paga en su suscripción.
export function teamSeats(user, st) {
  const r = rulesFor(user, st);
  return r.team ? r.team + (user?.teamExtraSeats || 0) + (user?.teamPaidSeats || 0) : 0;
}

// Beneficio destacado de los planes con cobro por transferencia (se muestra resaltado en las tarjetas de planes).
export const TRANSFER_FEATURE = 'Cobrá por transferencia a tu Mercado Pago y ahorrate la comisión de MP';
// Cobro por transferencia habilitado para su plan (Plataforma) o conservado de antes (users.transferKeep, lo pone el
// superadmin al sacarle la opción a un plan: los que ya la usaban la mantienen).
export const transferPlanOk = (user, st) => (st?.transfer?.plans || []).includes(planOf(user)) || !!user?.transferKeep;

// Qué incluye cada plan: mismo texto en "Soy fotógrafo", en el panel y en la página estática para Google.
export function planFeatures(id, st) {
  const p = planSpec(id, st);
  const pct = n => String(n).replace('.', ',');
  const money = n => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR').replace(/,/g, '.');
  const fee = p.promoUntil
    ? `Comisión ${pct(p.fee)}% por venta hasta el ${p.promoUntil.slice(8, 10)}/${p.promoUntil.slice(5, 7)} (después ${pct(p.baseFee)}%) + la de Mercado Pago`
    : `Comisión ${pct(p.fee)}% por venta + la de Mercado Pago`;
  const space = p.storageGB > 0 ? `${p.storageGB} GB para tus fotos (unas ${photosInGB(p.storageGB).toLocaleString('es-AR')})${id === 'free' ? '' : ', ampliable'}` : 'Espacio sin tope';
  const albums = p.albums > 0 ? `${p.albums} álbum${p.albums === 1 ? '' : 'es'} activo${p.albums === 1 ? '' : 's'} a la vez` : 'Álbumes ilimitados';
  const days = `Cada álbum se vende ${p.days} días`;
  // Cobro por transferencia: solo en los planes elegidos en Plataforma.
  const tr = (st?.transfer?.plans || []).includes(id) ? [TRANSFER_FEATURE] : [];
  if (p.deliveries > 0 && st?.deliveriesEnabled) tr.unshift(`Entregas privadas a tus clientes: ${p.deliveries} a la vez, sin marca de agua (${p.deliveryMonths} meses)`);
  const featured = p.featured ? ['Destacado en el directorio'] : [];
  if (id === 'free') return ['Vendé tus fotos en eventos', albums, space, days, `Portfolio de ${p.portfolio} fotos`, 'Estadísticas básicas', fee];
  if (id === 'lite') return [albums, space, days, `Portfolio de ${p.portfolio} fotos`, 'Estadísticas por evento', 'Foto de portada en tu perfil', ...featured, ...tr, fee];
  if (id === 'web') return [space, albums, days, 'Tu web: tunombre.quieromisfotos.com.ar', 'Fotos de tu web sin marca de agua', 'Links cortos para tus eventos',
    `Portfolio de ${p.portfolio} fotos`, 'Foto de portada en tu perfil', 'Estadísticas completas', ...featured, ...tr, fee];
  if (id === 'empresa') return ['Todo lo de Premium', `Equipo de ${p.team} fotógrafos (cada uno con su cuenta)`, 'Suben a tus álbumes; vos cobrás todo', 'Ventas por fotógrafo para liquidarles',
    space, days, `Lugar extra: ${money(p.seatPrice)}/mes`, ...tr, fee];
  return ['Todo lo de Pro', space, days, `Dominio propio .com.ar opcional: ${money(p.setup)} por única vez (lo registramos y conectamos nosotros)`,
    `Portfolio de ${p.portfolio} fotos`, ...featured, 'Estadísticas avanzadas', 'Atención prioritaria', ...tr, fee];
}

// Comisión de Mercado Pago del fotógrafo (%), según el plazo de acreditación que eligió (users.mpReleasePlan).
// Comisión de Mercado Pago por plazo de acreditación (Checkout), tal como la muestra la app de MP: SIN IVA.
// Para cobrar y calcular netos se usa con IVA (mpWithIva). El superadmin las actualiza en Plataforma.
export const DEFAULT_MP_FEE_PLANS = [
  { id: '0', label: 'Al instante', percent: 6.42 },
  { id: '10', label: 'A 10 días', percent: 4.48 },
  { id: '18', label: 'A 18 días', percent: 3.46 },
  { id: '35', label: 'A 35 días', percent: 1.52 },
];
export const IVA = 0.21;
export const mpWithIva = percent => Math.round((Number(percent) || 0) * (1 + IVA) * 100) / 100;
export function mpPlanFor(user, settings) {
  const plans = settings?.mpFeePlans?.length ? settings.mpFeePlans : DEFAULT_MP_FEE_PLANS;
  return plans.find(p => p.id === user?.mpReleasePlan) || plans[0];
}
// Porcentaje que se descuenta de verdad (con IVA).
export function mpPercentFor(user, settings) {
  return mpWithIva(mpPlanFor(user, settings)?.percent);
}

// Lectura de dorsales con IA: la plataforma cobra un % extra de comisión en los álbumes donde se usó (sets.bibScans > 0).
export const BIB_FEE_PERCENT = 1;
export const bibFeeFor = (set, settings) => ((set?.bibScans || 0) > 0 ? Number(settings?.bibFeePercent ?? BIB_FEE_PERCENT) || 0 : 0);
