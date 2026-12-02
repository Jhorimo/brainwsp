// Reparto de líneas entre varios workers (fase 3, 2026-12-02). Un solo proceso de Node usa un
// solo núcleo; con 120+ líneas se saturaba y tumbaba todas a la vez. Con WORKER_SHARDS=N cada
// worker (WORKER_SHARD=0..N-1) solo conecta las líneas que le tocan por hash del id, y procesa
// los envíos/comandos de esas líneas desde su propia cola (`<cola>.s<k>`).
//
// La API sigue encolando en las colas de siempre (whatsapp.outbound / whatsapp.commands): todos
// los workers leen de ahí y reenvían cada trabajo a la cola del worker dueño de esa línea
// (ver router.ts). Con WORKER_SHARDS=1 (por defecto) no hay reenvío: todo funciona como antes.

export function shardOf(instanceId: string, shards: number): number {
  if (shards <= 1) return 0;
  // FNV-1a de 32 bits: estable entre procesos y versiones (no depende de nada aleatorio).
  let hash = 0x811c9dc5;
  for (let i = 0; i < instanceId.length; i += 1) {
    hash ^= instanceId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % shards;
}

export function shardQueueName(base: string, shard: number, shards: number): string {
  return shards <= 1 ? base : `${base}.s${shard}`;
}

export function parseShardConfig(env: Record<string, string | undefined>): { shards: number; shard: number } {
  const shards = Math.max(1, Math.floor(Number(env.WORKER_SHARDS || 1)) || 1);
  const shard = Math.floor(Number(env.WORKER_SHARD || 0)) || 0;
  if (shard < 0 || shard >= shards) throw new Error(`WORKER_SHARD=${shard} fuera de rango para WORKER_SHARDS=${shards}`);
  return { shards, shard };
}
