import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_TV_SETTINGS, normalizeTvSettings } from './tv-settings';

test('sin nada guardado devuelve los valores por defecto', () => {
  assert.deepEqual(normalizeTvSettings(null), DEFAULT_TV_SETTINGS);
  assert.deepEqual(normalizeTvSettings('basura'), DEFAULT_TV_SETTINGS);
});

test('conserva lo válido y corrige lo que viene mal', () => {
  const id = '11111111-2222-3333-4444-555555555555';
  const s = normalizeTvSettings({
    title: '  Soporte  ', theme: 'dark', windowHours: 5000, warnMinutes: 10, urgentMinutes: 3,
    instanceIds: [id, id, 'x; drop table', 7], sound: { volume: 9, tone: 'sirena', onEvery: 'chat' },
    audio: { maxSeconds: 1, quietFrom: '22:00' }, rotation: { seconds: 2, views: ['resumen', 'inventada'] },
    privacy: { hideText: true }, desconocido: true,
  });
  assert.equal(s.title, 'Soporte');
  assert.equal(s.theme, 'dark');
  assert.equal(s.windowHours, 720);
  assert.equal(s.urgentMinutes, 11); // nunca antes que el amarillo
  assert.deepEqual(s.instanceIds, [id]);
  assert.deepEqual(s.sound, { enabled: true, volume: 1, tone: 'campana', onEvery: 'chat' });
  assert.equal(s.audio.maxSeconds, 5);
  assert.equal(s.audio.quietFrom, null); // falta la hora de fin
  assert.deepEqual(s.rotation, { enabled: false, seconds: 8, views: ['resumen'] });
  assert.deepEqual(s.privacy, { hideText: true, maskPhone: true });
  assert.equal('desconocido' in s, false);
});

test('rotación sin vistas vuelve a todas, y el silencio con las dos horas se guarda', () => {
  const s = normalizeTvSettings({ rotation: { views: [] }, audio: { quietFrom: '20:00', quietTo: '08:30' } });
  assert.equal(s.rotation.views.length, 4);
  assert.deepEqual([s.audio.quietFrom, s.audio.quietTo], ['20:00', '08:30']);
});

test('la música guarda solo videos de YouTube válidos, sin repetir', () => {
  const s = normalizeTvSettings({ music: { enabled: true, volume: 5, items: [{ id: 'dQw4w9WgXcQ', title: '  Una canción  ' }, { id: 'dQw4w9WgXcQ' }, { id: 'malo' }, 'x', { id: 'aaaaaaaaaa_', title: 7 }] } });
  assert.deepEqual(s.music, { enabled: true, volume: 1, intro: true, items: [{ id: 'dQw4w9WgXcQ', title: 'Una canción' }, { id: 'aaaaaaaaaa_', title: '' }] });
  assert.deepEqual(normalizeTvSettings({}).music, { enabled: false, volume: 0.4, intro: true, items: [] });
});

test('los televisores sin música se guardan como ids válidos', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(normalizeTvSettings({ musicOffDevices: [id, id, 'x', 5] }).musicOffDevices, [id]);
  assert.deepEqual(normalizeTvSettings({}).musicOffDevices, []);
});
