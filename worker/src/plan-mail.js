// Mails al fotógrafo por su suscripción (los manda syncSubscription, que ya lee el estado fresco en Mercado Pago):
//   - welcome: se activó el plan (una vez por suscripción, solo si es reciente: no se manda a las que ya existían).
//   - renewed: se cobró una renovación (2° débito en adelante de la misma suscripción).
//   - upcoming: la renovación es en las próximas 48 horas. Si la cancelaron en MP el estado ya no es "authorized" y no se avisa.
import { adminGet } from './admin.js';
import { mailLayout, sendMail } from './mail.js';
import { planFeatures, PLAN_NAMES } from '../../js/plans-core.js';
import { esc } from '../../js/text-core.js';

const TZ = 'America/Argentina/Buenos_Aires';
const money = n => `$${Math.round(n || 0).toLocaleString('es-AR')}`;
const dayKey = t => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });
export const fmtDay = t => new Date(t).toLocaleDateString('es-AR', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
const periodTxt = p => ({ month: 'mensual', quarter: 'trimestral', year: 'anual' }[p] || 'mensual');

// "mañana (jueves 10 de diciembre)", "hoy (…)" o "el jueves 10 de diciembre".
export function whenTxt(t, now = Date.now()) {
  const d = dayKey(t);
  if (d === dayKey(now)) return `hoy (${fmtDay(t)})`;
  if (d === dayKey(now + 86400_000)) return `mañana (${fmtDay(t)})`;
  return `el ${fmtDay(t)}`;
}

async function recipient(env, uid, sub) {
  const [user, priv] = await Promise.all([adminGet(env, `users/${uid}`), adminGet(env, `userPrivate/${uid}`)]);
  const to = priv?.email || sub.payerEmail;
  return { user, to, name: (user?.displayName || '').split(' ')[0] };
}

const panel = env => (env.PANEL_URL || 'https://quieromisfotos.com.ar/panel.html') + '#/web';
const mpLine = sub => sub.payerEmail ? `Se debita de la cuenta de Mercado Pago <strong>${esc(sub.payerEmail)}</strong>.` : '';
const cancelLine = 'Si querés darla de baja, lo hacés desde el panel en ⭐ Planes y mi web; el plan sigue hasta la fecha ya paga.';

export function planMail(kind, { sub, name, settings, amount, next, now = Date.now() }) {
  const label = PLAN_NAMES[sub.plan] || sub.plan;
  const hi = name ? `Hola ${esc(name)}, ` : '';
  const per = periodTxt(sub.period);
  if (kind === 'welcome') {
    const feats = planFeatures(sub.plan, settings || {});
    return {
      subject: `¡Ya tenés el plan ${label}! ⭐`,
      title: `Ya tenés el plan ${label}`,
      intro: `${hi}tu suscripción ${per} ya está activa. Esto es lo que tenés desde hoy:<br><br>${feats.map(f => `✅ ${esc(f)}`).join('<br>')}`,
      rows: [['Plan', `${label} (${per})`], ['Abono', `${money(amount)} ${per === 'mensual' ? 'por mes' : per}`], ...(next ? [['Próximo cobro', fmtDay(next)]] : [])],
      foot: `${mpLine(sub)} ${cancelLine}`,
    };
  }
  if (kind === 'renewed') return {
    subject: `Se renovó tu plan ${label}`,
    title: 'Tu suscripción se renovó',
    intro: `${hi}se cobró la renovación de tu plan <strong>${esc(label)}</strong>, así que seguís con todo activo. ¡Gracias por seguir con nosotros!`,
    rows: [['Cobrado', money(amount)], ...(next ? [['Próximo cobro', fmtDay(next)]] : [])],
    foot: `${mpLine(sub)} ${cancelLine}`,
  };
  // upcoming
  const w = whenTxt(next, now);
  return {
    subject: `${w.startsWith('mañana') ? 'Mañana' : w.startsWith('hoy') ? 'Hoy' : 'En unos días'} se renueva tu plan ${label}`,
    title: 'Tu suscripción se renueva pronto',
    intro: `${hi}te avisamos que ${w} se renueva tu plan <strong>${esc(label)}</strong> y se debita ${money(amount)}. No tenés que hacer nada: sigue todo igual.`,
    rows: [['Plan', `${label} (${per})`], ['Monto', money(amount)], ['Fecha', fmtDay(next)]],
    foot: `${mpLine(sub)} Revisá que tenga saldo o la tarjeta al día para que no se corte. ${cancelLine}`,
  };
}

export async function sendPlanMail(env, kind, uid, sub, { amount, next }) {
  const [{ to, name }, settings] = await Promise.all([recipient(env, uid, sub), kind === 'welcome' ? adminGet(env, 'settings/platform') : null]);
  if (!to) return false;
  const m = planMail(kind, { sub, name, settings, amount, next });
  return sendMail(env, { to, subject: m.subject, html: mailLayout({ ...m, cta: { label: 'Ir a mi panel', url: panel(env) } }) });
}
