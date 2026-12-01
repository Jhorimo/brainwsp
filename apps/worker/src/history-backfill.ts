// Recuperación puntual de mensajes de un hueco (sesión zombie) usando el historial que
// WhatsApp manda al volver a vincular la línea por QR (`messaging-history.set`). Solo se
// activa para las líneas listadas en HISTORY_BACKFILL_INSTANCE_IDS y dentro de la ventana
// HISTORY_BACKFILL_FROM..HISTORY_BACKFILL_TO (ISO). Sin esas variables no hace nada.

export type HistoryBackfillConfig = { instanceIds: Set<string>; fromMs: number; toMs: number };

export function parseHistoryBackfillConfig(env: Record<string, string | undefined>): HistoryBackfillConfig | null {
  const instanceIds = new Set(
    (env.HISTORY_BACKFILL_INSTANCE_IDS || '').split(',').map((id) => id.trim()).filter(Boolean),
  );
  const fromMs = Date.parse(env.HISTORY_BACKFILL_FROM || '');
  const toMs = Date.parse(env.HISTORY_BACKFILL_TO || '');
  if (!instanceIds.size || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) return null;
  return { instanceIds, fromMs, toMs };
}

export function backfillEnabledFor(config: HistoryBackfillConfig | null, instanceId: string): config is HistoryBackfillConfig {
  return !!config && config.instanceIds.has(instanceId);
}

/** messageTimestamp de Baileys (segundos; number, Long o null) a milisegundos. */
export function messageTimestampMs(timestamp: unknown): number {
  if (timestamp == null) return 0;
  const seconds = Number(typeof timestamp === 'object' ? String(timestamp) : timestamp);
  return Number.isFinite(seconds) ? seconds * 1000 : 0;
}

export function inBackfillWindow(config: HistoryBackfillConfig, timestamp: unknown): boolean {
  const ms = messageTimestampMs(timestamp);
  return ms > 0 && ms >= config.fromMs && ms <= config.toMs;
}
