// Espacio de la cuenta en GB (planes desde dic-2026): Gratis 3 · Pro 10 · Premium 30.
import test from 'node:test';
import assert from 'node:assert/strict';
import { storageQuota, albumBytesLimit, planSpec, photoBonusOf, GB, LEGACY_PHOTO_BYTES, OFFERED_PLANS, planFeatures } from '../js/plans-core.js';

const future = new Date(Date.now() + 30 * 86400_000);
const pro = { plan: 'web', proUntil: future };
const free = {};

test('espacio por plan y planes que se ofrecen', () => {
  assert.deepEqual(OFFERED_PLANS, ['free', 'web', 'webdomain']);
  assert.equal(planSpec('free', {}).storageGB, 3);
  assert.equal(planSpec('web', {}).storageGB, 10);
  assert.equal(planSpec('webdomain', {}).storageGB, 30);
  assert.equal(planSpec('web', { webStorageGB: 12 }).storageGB, 12); // Plataforma manda
  // Lite viejo queda andando con el espacio de Pro.
  assert.equal(planSpec('lite', {}).storageGB, 10);
});

test('cuentan los originales de los álbumes vivos', () => {
  const sets = [{ bytesOriginal: 2 * GB }, { bytesOriginal: 5 * GB, originalsDeleted: true }, null];
  const q = storageQuota(pro, {}, sets);
  assert.equal(q.used, 2 * GB);
  assert.equal(q.max, 10 * GB);
});

test('packs: GB nuevos y fotos viejas suman en planes pagos, no en Gratis', () => {
  const sets = [{ bytesOriginal: 1 * GB, extraBytes: 3 * GB, extraPhotos: 100 }];
  assert.equal(storageQuota(pro, {}, sets).max, 13 * GB + 100 * LEGACY_PHOTO_BYTES);
  assert.equal(storageQuota(free, {}, sets).max, 3 * GB);
});

test('tope del álbum = lo que tiene + lo libre de la cuenta', () => {
  const set = { bytesOriginal: 1 * GB };
  assert.equal(albumBytesLimit(set, {}, free, [{ bytesOriginal: 1.5 * GB }]), 1.5 * GB); // 3 GB − 2,5 usados = 0,5 libres
  // Si la cuenta ya está pasada, el álbum no crece.
  assert.equal(albumBytesLimit(set, {}, free, [{ bytesOriginal: 4 * GB }]), 1 * GB);
  // 0 GB en Plataforma = sin tope.
  assert.equal(albumBytesLimit(set, { freeStorageGB: 0 }, free, []), 0);
});

test('espacio de prueba del superadmin: en GB o en fotos (viejo)', () => {
  assert.equal(photoBonusOf({ photoBonus: { gb: 5, until: future } }).bytes, 5 * GB);
  assert.equal(photoBonusOf({ photoBonus: { photos: 500, until: future } }).bytes, 500 * LEGACY_PHOTO_BYTES);
  assert.equal(photoBonusOf({ photoBonus: { gb: 5, until: new Date(Date.now() - 1000) } }), null);
  assert.equal(storageQuota({ photoBonus: { gb: 2, until: future } }, {}, []).max, 5 * GB);
});

test('Premium ofrece el dominio como opcional, con su precio', () => {
  assert.ok(planFeatures('webdomain', { webDomainSetupPrice: 9000 }).some(f => f.startsWith('Dominio propio .com.ar opcional: $9.000')));
  assert.ok(planFeatures('web', {}).includes('Tu web: tunombre.quieromisfotos.com.ar'));
});
