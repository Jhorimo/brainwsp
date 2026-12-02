import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { parseShardConfig, shardOf, shardQueueName } from './shard.js';

test('con un solo worker todo va al 0 y a las colas de siempre', () => {
  assert.equal(shardOf(randomUUID(), 1), 0);
  assert.equal(shardQueueName('whatsapp.outbound', 0, 1), 'whatsapp.outbound');
});

test('el reparto es estable y queda equilibrado', () => {
  const ids = Array.from({ length: 3000 }, () => randomUUID());
  for (const id of ids) assert.equal(shardOf(id, 3), shardOf(id, 3));
  const counts = [0, 0, 0];
  for (const id of ids) counts[shardOf(id, 3)] += 1;
  for (const count of counts) assert.ok(count > 800 && count < 1200, `desbalance: ${counts}`);
  assert.equal(shardQueueName('whatsapp.commands', 2, 3), 'whatsapp.commands.s2');
});

test('rechaza un WORKER_SHARD fuera de rango', () => {
  assert.deepEqual(parseShardConfig({}), { shards: 1, shard: 0 });
  assert.deepEqual(parseShardConfig({ WORKER_SHARDS: '2', WORKER_SHARD: '1' }), { shards: 2, shard: 1 });
  assert.throws(() => parseShardConfig({ WORKER_SHARDS: '2', WORKER_SHARD: '2' }));
});
