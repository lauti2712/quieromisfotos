// Álbum privado con venta y entregas: el permiso de la clave (token del Worker) se guarda por link en este dispositivo.
// En los álbumes privados con venta, además, se recuerda con qué link se entró a cada álbum, para volver a entrar solo
// (el permiso dura 30 días) y para mandarlo en la búsqueda por selfie.
const tokKey = slug => `qmf-dlv:${slug}`;
const prvKey = eid => `qmf-prv:${eid}`;
export const getTok = slug => {
  try { const v = JSON.parse(localStorage.getItem(tokKey(slug)) || 'null'); return v && v.exp * 1000 > Date.now() ? v.token : ''; } catch { return ''; }
};
export const saveTok = (slug, token, exp) => { try { localStorage.setItem(tokKey(slug), JSON.stringify({ token, exp })); } catch { /* sin almacenamiento */ } };
export const dropTok = slug => { try { localStorage.removeItem(tokKey(slug)); } catch { /* nada */ } };
export const prvSlug = eid => { try { return localStorage.getItem(prvKey(eid)) || ''; } catch { return ''; } };
export const rememberPrv = (eid, slug) => { try { localStorage.setItem(prvKey(eid), slug); } catch { /* nada */ } };
// Permiso de la clave para un álbum privado (para la búsqueda por caras).
export const prvToken = eid => { const s = prvSlug(eid); return s ? getTok(s) : ''; };
