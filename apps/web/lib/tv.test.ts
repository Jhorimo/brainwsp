import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bucketOf, clockLabel, displayName, hourlyLocal, initials, inQuietHours, maskPhone, previewText, toneFor, waitLabel, durationLabel, agentRows, featuredMedia } from './tv';

const MIN = 60_000;

test('columnas por tiempo de espera', () => {
  assert.equal(bucketOf(0, 4 * MIN, 5, 15), 'reciente');
  assert.equal(bucketOf(0, 5 * MIN, 5, 15), 'esperando');
  assert.equal(bucketOf(0, 15 * MIN, 5, 15), 'urgente');
});

test('tiempo de espera corto y legible', () => {
  assert.equal(waitLabel(20_000), 'ahora');
  assert.equal(waitLabel(38 * MIN), '38 min');
  assert.equal(waitLabel(125 * MIN), '2 h 05');
  assert.equal(waitLabel(3 * 24 * 60 * MIN + MIN), '3 d');
});

test('iniciales, color estable y teléfono oculto', () => {
  assert.equal(initials('Minimarket Anita'), 'MA');
  assert.equal(initials('kelmer'), 'KE');
  assert.equal(initials('🍗 Pollería El Mesón'), 'PE');
  assert.equal(initials(''), '#');
  const msgs = [{ id: 'a', direction: 'INBOUND', type: 'IMAGE', text: null, hasMedia: true, at: '', by: null }, { id: 'b', direction: 'INBOUND', type: 'TEXT', text: 'x', hasMedia: false, at: '', by: null }];
  assert.equal(featuredMedia(msgs)?.id, 'a');
  assert.equal(featuredMedia([msgs[1]]), null);
  assert.equal(durationLabel(null), '—');
  assert.equal(durationLabel(45), '45 s');
  assert.equal(durationLabel(720), '12 min');
  const rows = [1, 2, 3, 4].map((n) => ({ role: 'AGENT', n })).concat([{ role: 'NONE', n: 9 }]);
  assert.deepEqual(agentRows(rows, 3).map((r) => r.n), [1, 2, 9]);
  assert.equal(initials('+51 9•• ••• 412'), '#');
  assert.equal(toneFor('abc'), toneFor('abc'));
  assert.equal(maskPhone('51987654412'), '+51 9•• ••• 412');
  assert.equal(displayName(null, '51987654412', true), '+51 9•• ••• 412');
  assert.equal(displayName('  Rosa ', '51987654412', true), 'Rosa');
  assert.equal(displayName(null, null, true), 'Sin nombre');
});

test('vista previa del mensaje, con y sin privacidad', () => {
  assert.equal(previewText('TEXT', ' Hola\n  una consulta ', false), 'Hola una consulta');
  assert.equal(previewText('AUDIO', null, false), 'Audio');
  assert.equal(previewText('IMAGE', 'el voucher', false), 'Imagen: el voucher');
  assert.equal(previewText('TEXT', 'mi clave es 1234', true), 'Mensaje nuevo');
  assert.equal(previewText('DOCUMENT', 'factura.pdf', true), 'Documento');
});

test('horario de silencio, también cruzando la medianoche', () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 30, h, m);
  assert.equal(inQuietHours(at(13), '12:00', '14:00'), true);
  assert.equal(inQuietHours(at(14), '12:00', '14:00'), false);
  assert.equal(inQuietHours(at(23), '20:00', '08:00'), true);
  assert.equal(inQuietHours(at(7, 59), '20:00', '08:00'), true);
  assert.equal(inQuietHours(at(10), '20:00', '08:00'), false);
  assert.equal(inQuietHours(at(10), null, null), false);
});

test('mensajes por hora en hora local, con las horas vacías rellenas', () => {
  const now = new Date(2026, 11, 30, 11, 20);
  const at = (h: number) => new Date(2026, 11, 30, h).toISOString();
  const rows = hourlyLocal([{ hour: at(9), inbound: 4, outbound: 2 }, { hour: at(11), inbound: 1, outbound: 0 }, { hour: new Date(2026, 11, 29, 23).toISOString(), inbound: 9, outbound: 9 }], now);
  assert.deepEqual(rows.map((r) => r.hour), [8, 9, 10, 11]);
  assert.deepEqual(rows[1], { hour: 9, inbound: 4, outbound: 2 });
  assert.deepEqual(rows[2], { hour: 10, inbound: 0, outbound: 0 });
  assert.deepEqual(hourlyLocal([], now, 20).map((r) => r.hour), [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
});

test('reloj de audio', () => {
  assert.equal(clockLabel(9.7), '0:09');
  assert.equal(clockLabel(81), '1:21');
  assert.equal(clockLabel(Infinity), '0:00');
});
