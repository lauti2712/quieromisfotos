// Monto vendido por álbum (salesStats.amount): las ventas nuevas lo suman solas (order-core.js → countSale). Esto lo
// recalcula para todas las ventas desde los pedidos aprobados (una vez, o cuando haga falta corregir). Lo usa el panel del
// superadmin para no leer todos los pedidos en cada apertura de Fotógrafos.
//   POST /admin/sales/backfill   Bearer (superadmin)  -> { albums, orders }
import { requireUser, isSuperadmin } from './firebase.js';
import { adminQuery, adminCommit } from './admin.js';
import { json, httpError } from './http.js';

export async function salesBackfill(req, env) {
  const c = await requireUser(req, env);
  if (!isSuperadmin(c)) throw httpError(403, 'Solo superadmin');
  const sum = new Map();
  let after = null, n = 0;
  for (let page = 0; page < 40; page++) {
    const rows = await adminQuery(env, 'orders', {
      filters: [['status', '==', 'approved']], orderBy: [['__name__', 'asc']], limit: 500,
      select: ['eventId', 'photographerUid', 'total'], ...(after ? { startAfter: [`orders/${after}`] } : {}),
    });
    for (const o of rows) {
      if (!o.eventId || !o.photographerUid) continue;
      const k = `${o.eventId}_${o.photographerUid}`;
      const cur = sum.get(k) || { eventId: o.eventId, photographerUid: o.photographerUid, amount: 0 };
      cur.amount += Number(o.total) || 0;
      sum.set(k, cur);
      n++;
    }
    if (rows.length < 500) break;
    after = rows.at(-1).id;
  }
  const ops = [...sum].map(([k, v]) => ({ upsert: `salesStats/${k}`, data: { ...v, amountAt: new Date() } }));
  for (let i = 0; i < ops.length; i += 400) await adminCommit(env, ops.slice(i, i + 400));
  return json({ albums: ops.length, orders: n });
}
