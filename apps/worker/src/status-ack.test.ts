import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStatusAck } from './status-ack.js';

test('confirma un estado con acuse normal: clase status, mismo id y tipo, sin error', () => {
  const ack = buildStatusAck({ tag: 'status', attrs: { id: '3AF8CD4C', from: '51999999999@s.whatsapp.net', type: 'media', offline: '1', t: '1796414079' } });
  assert.deepEqual(ack, { tag: 'ack', attrs: { id: '3AF8CD4C', to: '51999999999@s.whatsapp.net', class: 'status', type: 'media' } });
});

test('conserva participant y recipient cuando vienen', () => {
  const ack = buildStatusAck({ tag: 'status', attrs: { id: 'A1', from: 'status@broadcast', participant: '123@lid', recipient: '456@lid', type: 'text' } });
  assert.deepEqual(ack?.attrs, { id: 'A1', to: 'status@broadcast', class: 'status', participant: '123@lid', recipient: '456@lid', type: 'text' });
});

test('sin id o sin remitente no se arma acuse', () => {
  assert.equal(buildStatusAck({ tag: 'status', attrs: { from: 'x@s.whatsapp.net' } }), null);
  assert.equal(buildStatusAck({ tag: 'status', attrs: { id: 'A1' } }), null);
});
