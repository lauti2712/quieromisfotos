// ZIP sin compresión (las fotos JPG ya vienen comprimidas): se arma en el navegador con los originales ya bajados.
// Sin ZIP64: cada parte queda muy por debajo de 4 GB y de 65.535 archivos.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

// Nombres sin repetir dentro del ZIP: foto.jpg, foto (2).jpg…
export function uniqueNames(names) {
  const used = new Set();
  return names.map(raw => {
    const n = String(raw || 'foto.jpg').replace(/[\\/:*?"<>|]+/g, '_');
    const dot = n.lastIndexOf('.');
    const base = dot > 0 ? n.slice(0, dot) : n, ext = dot > 0 ? n.slice(dot) : '';
    let name = n, i = 2;
    while (used.has(name.toLowerCase())) name = `${base} (${i++})${ext}`;
    used.add(name.toLowerCase());
    return name;
  });
}

// Arma el ZIP de a un archivo por vez: add(name, bytes) y al final blob().
export function zipWriter() {
  const parts = [], central = [];
  let offset = 0;
  const { time, date } = dosDateTime(new Date());
  const enc = new TextEncoder();
  return {
    add(name, bytes) {
      const nm = enc.encode(name), crc = crc32(bytes), size = bytes.length;
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); // UTF-8 en el nombre
      h.setUint16(8, 0, true); h.setUint16(10, time, true); h.setUint16(12, date, true);
      h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true);
      h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
      parts.push(h.buffer, nm, bytes);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint16(10, 0, true); c.setUint16(12, time, true); c.setUint16(14, date, true);
      c.setUint32(16, crc, true); c.setUint32(20, size, true); c.setUint32(24, size, true);
      c.setUint16(28, nm.length, true); c.setUint32(42, offset, true);
      central.push(c.buffer, nm);
      offset += 30 + nm.length + size;
    },
    blob() {
      const cdSize = central.reduce((s, x) => s + x.byteLength, 0);
      const e = new DataView(new ArrayBuffer(22));
      const count = central.length / 2;
      e.setUint32(0, 0x06054b50, true); e.setUint16(8, count, true); e.setUint16(10, count, true);
      e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
      return new Blob([...parts, ...central, e.buffer], { type: 'application/zip' });
    },
  };
}

// Reparte las fotos en partes de hasta maxBytes (según el peso de cada original).
export function splitParts(photos, maxBytes) {
  const out = [];
  let cur = [], size = 0;
  for (const p of photos) {
    const b = p.b || 6 * 1024 * 1024;
    if (cur.length && size + b > maxBytes) { out.push(cur); cur = []; size = 0; }
    cur.push(p); size += b;
  }
  if (cur.length) out.push(cur);
  return out;
}
