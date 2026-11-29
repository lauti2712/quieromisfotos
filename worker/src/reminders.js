// Compras sin terminar: el comprador llegó a Mercado Pago y no pagó. Le recordamos (mail y, si lo aceptó, WhatsApp)
// mientras el álbum se siga vendiendo: casi todo se vende en las primeras 24-48 horas, así que van dos avisos como máximo.
//   1.º: a la hora (mail + WhatsApp)  ·  2.º: a las ~20 horas (solo mail)
// No se avisa si: ya pagó (este u otro pedido del mismo álbum), el pago está en curso (ej. efectivo), el álbum dejó de
// venderse o no tenemos cómo escribirle. Interruptor: settings/platform.pendingReminders (false = apagado).
import { adminQuery, adminGetMany, adminUpdate } from './admin.js';
import { setAvailableUntil, orderLinkUrl } from './order-core.js';
import { sendMail, mailLayout } from './mail.js';
import { waOrderPending } from './whatsapp.js';
import { esc } from '../../js/text-core.js';

const H = 3600_000;
export const STEPS = [{ key: 'remind1At', after: 1 * H, wa: true }, { key: 'remind2At', after: 20 * H, wa: false }];
const GIVE_UP = 46 * H;   // después de esto no se insiste
const PER_RUN = 3;        // pocos por vuelta (límite de pedidos por ejecución del Worker)

// Qué aviso le toca a un pedido pendiente (o null). Puro: lo usan los tests.
export function dueStep(order, now = Date.now()) {
  if (order?.status !== 'pending' || order.payMethod === 'transfer' || order.mpStatus) return null; // mpStatus: hay un pago en curso
  const age = now - (order.createdAt?.getTime?.() || 0);
  if (!(age > 0) || age > GIVE_UP) return null;
  for (const s of STEPS) if (age >= s.after && !order[s.key]) return s;
  return null;
}

export async function remindPending(env, now = Date.now()) {
  const st = (await adminGetMany(env, ['settings/platform']))[0] || {};
  if (st.pendingReminders === false) return 0;
  const pend = await adminQuery(env, 'orders', { filters: [['status', '==', 'pending']], limit: 300 });
  const due = pend.map(o => ({ o, s: dueStep(o, now) })).filter(x => x.s).slice(0, PER_RUN);
  let sent = 0;
  for (const { o, s } of due) {
    // Se marca antes de mandar: si algo falla, no se repite cada 5 minutos.
    await adminUpdate(env, `orders/${o.id}`, { [s.key]: new Date(now) });
    const [priv, set] = await adminGetMany(env, [`orderPrivate/${o.id}`, `events/${o.eventId}/sets/${o.photographerUid}`]);
    const until = setAvailableUntil(set);
    if (!set || set.originalsDeleted || (until && until < now)) continue;
    // ¿Ya compró esas fotos (u otras del mismo álbum) después?
    const paid = await adminQuery(env, 'orders', { filters: [['buyerUid', '==', o.buyerUid], ['status', '==', 'approved']], limit: 20 });
    if (paid.some(x => x.eventId === o.eventId && (x.createdAt?.getTime?.() || 0) >= (o.createdAt?.getTime?.() || 0) - H)) continue;
    const link = await orderLinkUrl(env, o.id);
    const n = o.count || (o.items || []).length;
    const email = priv?.buyerEmail || priv?.mpPayerEmail || '';
    if (/@/.test(email)) {
      await sendMail(env, {
        to: email,
        subject: s.key === 'remind1At' ? `📸 Tus fotos de ${o.eventName || 'tu evento'} te esperan` : `⏳ Últimas horas: tus fotos de ${o.eventName || 'tu evento'}`,
        html: mailLayout({
          title: n === 1 ? 'Tu foto te espera' : `Tus ${n} fotos te esperan`,
          intro: `Quedó sin terminar tu compra de <strong>${esc(o.eventName || 'tu evento')}</strong>. Todavía estás a tiempo: tocá el botón y seguís desde donde quedaste.<br><br>💳 <strong>No necesitás cuenta de Mercado Pago</strong>: podés pagar con tarjeta de crédito o débito.`,
          rows: [['Fotos', String(n)], ['Total', `$${Number(o.total || 0).toLocaleString('es-AR')}`]],
          cta: { label: 'Terminar mi compra', url: link },
          foot: 'Si ya pagaste o no las querés, ignorá este mail: no te vamos a escribir más por esta compra.',
        }),
      }).catch(e => console.error('recordatorio mail', o.id, e));
      sent++;
    }
    if (s.wa) await waOrderPending(env, o.id, o, priv).then(ok => { if (ok) sent++; }).catch(e => console.error('recordatorio wa', o.id, e));
  }
  return sent;
}
