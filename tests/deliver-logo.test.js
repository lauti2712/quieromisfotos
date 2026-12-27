// Logo del fotógrafo en la foto vendida (js/deliver-logo.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawDeliverLogo, logoBox, LOGO_POS, LOGO_SIZES, deliverLogoAllowed, deliverLogoOf } from '../js/deliver-logo.js';

test('el logo entra siempre en la foto, sin deformarse ni taparla', () => {
  for (const [w, h] of [[6000, 4000], [4000, 6000], [3000, 3000], [8000, 2000]]) for (const [lw, lh] of [[500, 500], [1800, 200], [200, 1800]])
    for (const { id: pos } of LOGO_POS) for (const { id: size } of LOGO_SIZES) {
      const b = logoBox(w, h, lw, lh, { pos, size });
      assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= w && b.y + b.h <= h);
      assert.ok(Math.abs(b.w / b.h - lw / lh) < 1e-6);
      assert.ok(b.w <= w * 0.5 + 1e-6 && b.h <= h * 0.3 + 1e-6 && b.w * b.h < w * h * 0.08);
    }
});

test('plan Gratis: habilitado por defecto y lo apaga Plataforma; los pagos siempre', () => {
  assert.equal(deliverLogoAllowed('free', {}), true);
  assert.equal(deliverLogoAllowed('free', { deliverLogoFree: false }), false);
  assert.equal(deliverLogoAllowed('web', { deliverLogoFree: false }), true);
  assert.equal(deliverLogoOf({ deliverLogo: null }), null);
});

test('«Muy chico» es el menor, y un tamaño desconocido usa Mediano y lo informa', () => {
  const areas = LOGO_SIZES.map(s => { const b = logoBox(6000, 4000, 500, 500, { pos: 'br', size: s.id }); return b.w * b.h; });
  assert.deepEqual(areas, [...areas].sort((a, b) => a - b));
  const ctx = { save() {}, restore() {}, drawImage() {} }, logo = { width: 500, height: 500 };
  assert.equal(drawDeliverLogo(ctx, 6000, 4000, logo, { pos: 'br', size: 'xs' }), 'xs');
  assert.equal(drawDeliverLogo(ctx, 6000, 4000, logo, { pos: 'br', size: 'nuevo' }), 'm');
});
