// Límite de pedidos por persona (IP o cuenta) con un contador en la caché de Cloudflare. Es aproximado (cada región tiene
// su caché) pero alcanza para frenar el abuso sin guardar datos de nadie. Devuelve true si ya se pasó del tope.
export async function overLimit(key, max, ttlSeconds) {
  const rk = new Request(`https://qmf-rl.internal/${key.split('/').map(encodeURIComponent).join('/')}`);
  const n = Number(await (await caches.default.match(rk).catch(() => null))?.text() || 0);
  if (n >= max) return true;
  await caches.default.put(rk, new Response(String(n + 1), { headers: { 'Cache-Control': `max-age=${ttlSeconds}` } })).catch(() => {});
  return false;
}

// Suma `amount` a un contador (bytes subidos en el día, etc.) y avisa si se pasaría del tope.
export async function overBudget(key, amount, max, ttlSeconds) {
  const rk = new Request(`https://qmf-rl.internal/${key.split('/').map(encodeURIComponent).join('/')}`);
  const n = Number(await (await caches.default.match(rk).catch(() => null))?.text() || 0);
  if (n + amount > max) return true;
  await caches.default.put(rk, new Response(String(n + amount), { headers: { 'Cache-Control': `max-age=${ttlSeconds}` } })).catch(() => {});
  return false;
}

export const clientIp = req => req.headers.get('CF-Connecting-IP') || 'x';
