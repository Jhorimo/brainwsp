import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLate, isPendingDelivery, LATE_MS } from './pending-delivery.js';

const msg = (jid: string, id: string, fromMe = false) => ({ key: { remoteJid: jid, id, fromMe }, message: { conversation: 'hola' } });

test('un entrante pendiente se procesa', () => {
  assert.equal(isPendingDelivery(msg('51999@s.whatsapp.net', 'AC04201A48D2')), true);
});

test('lo escrito desde el teléfono mientras la línea estaba caída se procesa', () => {
  assert.equal(isPendingDelivery(msg('51999@s.whatsapp.net', 'A5ECD727CE13', true)), true);
});

test('el eco de un envío del propio panel no se procesa', () => {
  assert.equal(isPendingDelivery(msg('51999@s.whatsapp.net', '3EB0ABCDEF', true)), false);
});

test('estados, canales y sobres vacíos no se procesan', () => {
  assert.equal(isPendingDelivery(msg('status@broadcast', 'AC1')), false);
  assert.equal(isPendingDelivery(msg('123@newsletter', 'AC1')), false);
  assert.equal(isPendingDelivery({ key: { remoteJid: '51999@s.whatsapp.net', id: 'AC1' } }), false);
});

test('solo cuenta como atrasado pasado el margen', () => {
  const now = 1_800_000_000_000;
  assert.equal(isLate(now - LATE_MS - 1, now), true);
  assert.equal(isLate(now - 60_000, now), false);
  assert.equal(isLate(0, now), false);
});
