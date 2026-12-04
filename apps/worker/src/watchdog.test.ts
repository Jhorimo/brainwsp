import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WatchdogState, watchdogLimits } from './watchdog.js';

const limits = watchdogLimits({});

test('reinicia por memoria tras 3 chequeos seguidos sobre el límite', () => {
  const state = new WatchdogState(limits);
  assert.equal(state.check(10, 900).restart, null);
  assert.equal(state.check(10, 900).restart, null);
  assert.equal(state.check(10, 900).restart, 'memory');
});

test('un chequeo de memoria normal reinicia la cuenta', () => {
  const state = new WatchdogState(limits);
  state.check(10, 900); state.check(10, 900); state.check(10, 300);
  assert.equal(state.check(10, 900).restart, null);
});

test('saturación intermitente (malo/bueno alternado) también dispara', () => {
  const state = new WatchdogState(limits);
  let reason = null;
  for (let i = 0; i < 12 && !reason; i += 1) reason = state.check(i % 3 === 2 ? 50 : 3000, 300).restart;
  assert.equal(reason, 'lag');
});

test('picos aislados no disparan', () => {
  const state = new WatchdogState(limits);
  for (let i = 0; i < 50; i += 1) assert.equal(state.check(i % 4 === 0 ? 3000 : 50, 300).restart, null);
});

test('recién arrancado no reinicia aunque haya motivo: solo avisa (evita el bucle de reinicios)', () => {
  const state = new WatchdogState(limits);
  const young = 6 * 60_000;
  state.check(10, 1100, young); state.check(10, 1100, young);
  const result = state.check(10, 1100, young);
  assert.equal(result.restart, null);
  assert.equal(result.held, 'memory');
});

test('pasado el tiempo mínimo de vida, la misma saturación sí reinicia', () => {
  const state = new WatchdogState(limits);
  const young = 19 * 60_000;
  state.check(10, 1100, young); state.check(10, 1100, young); state.check(10, 1100, young);
  const result = state.check(10, 1100, limits.minUptimeMs);
  assert.equal(result.restart, 'memory');
  assert.equal(result.held, null);
});

test('WATCHDOG_MIN_UPTIME_MIN se puede ajustar', () => {
  assert.equal(watchdogLimits({}).minUptimeMs, 20 * 60_000);
  assert.equal(watchdogLimits({ WATCHDOG_MIN_UPTIME_MIN: '45' }).minUptimeMs, 45 * 60_000);
});
