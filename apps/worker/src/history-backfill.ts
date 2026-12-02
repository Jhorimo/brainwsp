// Recuperación puntual de mensajes de un hueco (sesión zombie) usando el historial que
// WhatsApp manda al volver a vincular la línea por QR (`messaging-history.set`). Solo se
// activa para las líneas listadas en HISTORY_BACKFILL_INSTANCE_IDS y dentro de la ventana
// HISTORY_BACKFILL_FROM..HISTORY_BACKFILL_TO (ISO). Sin esas variables no hace nada.
//
// Además hay un modo automático (activo por defecto, HISTORY_BACKFILL_AUTO=false lo apaga): cada
// vez que una línea conecta se anota la fecha de su último mensaje guardado, y el historial que
// llegue se usa para rellenar desde ahí hasta el momento de conectar. Así, si alguien vuelve a
// vincular por QR tras una caída, lo que entró mientras tanto se recupera solo, en cualquier línea.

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

// Tope del hueco automático: más atrás de esto no se rellena (evita volcar meses de historial si
// una línea estuvo apagada mucho tiempo).
export const AUTO_BACKFILL_MAX_MS = 7 * 24 * 60 * 60 * 1000;
// Margen hacia atrás desde el último mensaje guardado, por mensajes que llegaron casi a la vez.
const AUTO_BACKFILL_MARGIN_MS = 5 * 60 * 1000;

export function autoBackfillEnabled(env: Record<string, string | undefined>): boolean {
  return env.HISTORY_BACKFILL_AUTO !== 'false';
}

/** Ventana automática: del último mensaje guardado (con margen, máx. 7 días) al momento de conectar. */
export function autoBackfillWindow(lastStoredMs: number | null, connectedAtMs: number): { fromMs: number; toMs: number } | null {
  if (!lastStoredMs) return null; // línea sin mensajes: vínculo nuevo, nada que rellenar
  const fromMs = Math.max(lastStoredMs - AUTO_BACKFILL_MARGIN_MS, connectedAtMs - AUTO_BACKFILL_MAX_MS);
  return fromMs < connectedAtMs ? { fromMs, toMs: connectedAtMs } : null;
}
