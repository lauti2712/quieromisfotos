// Permiso de un cliente para ver una entrega privada (lo firma /a/{slug}/login o viene en el link directo).
// Aparte de delivery.js para que faces.js lo use sin importar avisos ni mails (sin ciclos de imports).
import { adminGet } from './admin.js';
import { verifyToken } from './tokens.js';
import { httpError } from './http.js';

// Para la búsqueda por caras: el permiso tiene que ser de ese evento y de la clave vigente.
export async function deliveryGateForEvent(req, env, eid, ev) {
  const t = await verifyToken(req?.headers?.get('X-Delivery-Token') || '', env.UPLOAD_SECRET, 'dv');
  if (!t || t.exp < Date.now() / 1000 || t.e !== eid || t.s !== ev.deliverySlug) throw httpError(401, 'Ingresá la clave del álbum.');
  const acc = await adminGet(env, `deliveryAccess/${t.s}`);
  if (!acc || acc.eventId !== eid || acc.v !== t.v) throw httpError(401, 'Ingresá la clave del álbum.');
}
