import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backfillEnabledFor, inBackfillWindow, messageTimestampMs, parseHistoryBackfillConfig } from './history-backfill.js';

const env = {
  HISTORY_BACKFILL_INSTANCE_IDS: ' abc , def,',
  HISTORY_BACKFILL_FROM: '2026-12-01T13:30:00Z',
  HISTORY_BACKFILL_TO: '2026-12-01T17:00:00Z',
};

test('sin variables o inválidas queda desactivado', () => {
  assert.equal(parseHistoryBackfillConfig({}), null);
  assert.equal(parseHistoryBackfillConfig({ ...env, HISTORY_BACKFILL_INSTANCE_IDS: '' }), null);
  assert.equal(parseHistoryBackfillConfig({ ...env, HISTORY_BACKFILL_FROM: 'x' }), null);
  assert.equal(parseHistoryBackfillConfig({ ...env, HISTORY_BACKFILL_FROM: env.HISTORY_BACKFILL_TO, HISTORY_BACKFILL_TO: env.HISTORY_BACKFILL_FROM }), null);
  assert.equal(backfillEnabledFor(null, 'abc'), false);
});

test('lee la lista de líneas', () => {
  const config = parseHistoryBackfillConfig(env);
  assert.deepEqual([...config!.instanceIds], ['abc', 'def']);
  assert.equal(backfillEnabledFor(config, 'abc'), true);
  assert.equal(backfillEnabledFor(config, 'zzz'), false);
});

test('filtra por ventana', () => {
  const config = parseHistoryBackfillConfig(env)!;
  const s = (iso: string) => Date.parse(iso) / 1000;
  assert.equal(inBackfillWindow(config, s('2026-12-01T14:00:00Z')), true);
  assert.equal(inBackfillWindow(config, s('2026-12-01T13:30:00Z')), true);
  assert.equal(inBackfillWindow(config, s('2026-12-01T17:00:01Z')), false);
  assert.equal(inBackfillWindow(config, s('2026-12-01T13:29:59Z')), false);
  assert.equal(inBackfillWindow(config, null), false);
  assert.equal(inBackfillWindow(config, { toString: () => String(s('2026-12-01T15:00:00Z')) }), true);
  assert.equal(messageTimestampMs(10), 10_000);
});
