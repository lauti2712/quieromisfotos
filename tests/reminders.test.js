// Compras sin terminar (worker/src/reminders.js) y número de WhatsApp (worker/src/whatsapp.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueStep } from '../worker/src/reminders.js';
import { waDigits } from '../worker/src/whatsapp.js';

const H = 3600_000, now = Date.UTC(2026, 10, 29, 15);
const o = (hours, extra = {}) => ({ status: 'pending', createdAt: new Date(now - hours * H), ...extra });

test('recordatorio: a la hora, después a las 20 h, y nunca después de ~2 días', () => {
  assert.equal(dueStep(o(0.5), now), null);
  assert.equal(dueStep(o(1.2), now).key, 'remind1At');
  assert.equal(dueStep(o(5, { remind1At: new Date() }), now), null);
  assert.equal(dueStep(o(21, { remind1At: new Date() }), now).key, 'remind2At');
  assert.equal(dueStep(o(30, { remind1At: new Date(), remind2At: new Date() }), now), null);
  assert.equal(dueStep(o(50), now), null);
});

test('no se recuerda: pagado, transferencia o con un pago en curso (efectivo)', () => {
  assert.equal(dueStep(o(2, { status: 'approved' }), now), null);
  assert.equal(dueStep(o(2, { payMethod: 'transfer' }), now), null);
  assert.equal(dueStep(o(2, { mpStatus: 'pending' }), now), null);
});

test('WhatsApp argentino: con o sin 0 y 15, siempre 549 + área + número', () => {
  assert.equal(waDigits('342 555-1234'), '5493425551234');
  assert.equal(waDigits('0342 15 555-1234'), '5493425551234');
  assert.equal(waDigits('+54 9 342 555 1234'), '5493425551234');
  assert.equal(waDigits('12'), '');
});
