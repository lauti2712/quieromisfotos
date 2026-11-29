// Entregas privadas (worker/src/delivery.js): reglas de la clave y del link, y topes por plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPassword, normSlug, SLUG_RE } from '../worker/src/delivery.js';
import { planSpec, deliveryDays, planFeatures } from '../js/plans-core.js';

test('clave: mínimo 6, máximo 40 y no las obvias', () => {
  assert.equal(checkPassword('anaypablo2026'), '');
  assert.match(checkPassword('abc'), /al menos 6/);
  assert.match(checkPassword('123456'), /fácil/);
  assert.match(checkPassword('aaaaaaa'), /fácil/);
  assert.match(checkPassword('x'.repeat(41)), /hasta 40/);
});

test('link: se normaliza (tildes, espacios, mayúsculas) y tiene que tener 3 a 40 caracteres', () => {
  assert.equal(normSlug('Ana y Pablo'), 'ana-y-pablo');
  assert.equal(normSlug('  Sofía 15 años! '), 'sofia-15-anos');
  assert.ok(SLUG_RE.test('ana-y-pablo'));
  assert.ok(!SLUG_RE.test('ab'));
  assert.ok(!SLUG_RE.test('-ana'));
  assert.ok(!SLUG_RE.test('x'.repeat(41)));
});

test('topes por plan: Gratis no tiene entregas; los pagos sí, configurables desde Plataforma', () => {
  assert.equal(planSpec('free', {}).deliveries, 0);
  assert.deepEqual(['lite', 'web', 'webdomain', 'empresa'].map(id => planSpec(id, {}).deliveries), [2, 5, 10, 20]);
  assert.equal(planSpec('web', {}).deliveryPhotos, 2500);
  assert.equal(deliveryDays(planSpec('web', {})), 180);
  assert.equal(planSpec('lite', { liteDeliveries: 4, liteDeliveryMonths: 2 }).deliveries, 4);
  assert.equal(deliveryDays(planSpec('lite', { liteDeliveryMonths: 2 })), 60);
  assert.ok(planFeatures('web', { deliveriesEnabled: true }).some(f => f.startsWith('Entregas privadas')));
  assert.ok(!planFeatures('web', {}).some(f => f.startsWith('Entregas privadas'))); // apagadas en Plataforma: no se ofrecen
  assert.ok(!planFeatures('free', {}).some(f => f.startsWith('Entregas privadas')));
});
