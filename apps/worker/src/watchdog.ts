import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Logger } from 'pino';

// Vigilante de saturación. El worker corre todas sus líneas en un solo hilo de Node; si el hilo se
// atora (2026-12-02: 107 % de CPU tras 19 h), WhatsApp deja de recibir respuestas a tiempo, corta
// las sesiones y los envíos se traban. Si detecta saturación hace un apagado ordenado (las
// credenciales quedan guardadas, nadie vuelve a escanear QR) y sale con código 1 para que Docker
// (restart: unless-stopped) lo levante limpio.
//
// 2026-12-03: el worker 0 llegó a 1 GB y 141 % de CPU tras 26 h y NO se reinició: el retraso
// subía y bajaba, y la regla "10 chequeos malos SEGUIDOS" se reiniciaba con cada chequeo bueno.
// Ahora hay dos disparadores:
//  - Memoria: RSS por encima de WATCHDOG_MAX_MEM_MB (800) en 3 chequeos seguidos (1,5 min).
//    Sano ronda 150-250 MB, así que 800 es crecimiento anormal, no carga normal.
//  - Retraso: WATCHDOG_STRIKES (6) chequeos malos dentro de los últimos WATCHDOG_WINDOW (10),
//    no necesariamente seguidos, para atrapar la saturación intermitente.
//
// 2026-12-04: tras un deploy, el worker 0 tuvo que bajar miles de mensajes pendientes de golpe,
// pasó de 800 MB a los 6 min y el vigilante lo reinició tres veces seguidas: cada arranque
// repetía la misma carga, así que reiniciar solo empeoraba (líneas reconectando en bucle).
// Reiniciar arregla lo que se ACUMULA con las horas, no lo que aparece al arrancar. Por eso no
// se reinicia antes de WATCHDOG_MIN_UPTIME_MIN (20) minutos de vida: en ese tramo solo avisa.
// Si de verdad se desborda la memoria, el tope es el `mem_limit` del contenedor.

const CHECK_MS = 30_000;
// Tras arrancar, la reconexión de todas las líneas satura un rato a propósito: no se cuenta.
const GRACE_MS = 5 * 60_000;
const MEM_STRIKES = 3;

export type WatchdogLimits = { lagMs: number; strikes: number; window: number; maxMemMb: number; minUptimeMs: number };

export function watchdogLimits(env: Record<string, string | undefined>): WatchdogLimits {
  const num = (value: string | undefined, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  const window = Math.floor(num(env.WATCHDOG_WINDOW, 10));
  return {
    lagMs: num(env.WATCHDOG_LAG_MS, 1_000),
    window,
    strikes: Math.min(window, Math.floor(num(env.WATCHDOG_STRIKES, 6))),
    maxMemMb: num(env.WATCHDOG_MAX_MEM_MB, 800),
    minUptimeMs: num(env.WATCHDOG_MIN_UPTIME_MIN, 20) * 60_000,
  };
}

/** Estado del vigilante: decide en cada chequeo si hay que reiniciar (lógica pura, testeable). */
export class WatchdogState {
  private readonly recent: boolean[] = [];
  private memStrikes = 0;

  constructor(private readonly limits: WatchdogLimits) {}

  /** `held`: había motivo para reiniciar pero el worker acaba de arrancar, así que solo se avisa. */
  check(p99LagMs: number, memMb: number, uptimeMs = Infinity): { restart: 'lag' | 'memory' | null; held: 'lag' | 'memory' | null; lagBad: number; memBad: number } {
    this.recent.push(p99LagMs > this.limits.lagMs);
    if (this.recent.length > this.limits.window) this.recent.shift();
    const lagBad = this.recent.filter(Boolean).length;
    this.memStrikes = memMb > this.limits.maxMemMb ? this.memStrikes + 1 : 0;
    const reason = this.memStrikes >= MEM_STRIKES ? 'memory' : lagBad >= this.limits.strikes ? 'lag' : null;
    const young = uptimeMs < this.limits.minUptimeMs;
    return { restart: young ? null : reason, held: young ? reason : null, lagBad, memBad: this.memStrikes };
  }
}

export function startWatchdog(logger: Logger, restart: (reason: string) => void) {
  if (process.env.WATCHDOG_DISABLED === 'true') return () => undefined;
  const limits = watchdogLimits(process.env);
  const state = new WatchdogState(limits);
  const histogram = monitorEventLoopDelay({ resolution: 50 });
  histogram.enable();
  const startedAt = Date.now();
  let checks = 0;
  logger.info(limits, 'watchdog: activo');

  const timer = setInterval(() => {
    const p99 = Math.round(histogram.percentile(99) / 1e6);
    const mean = Math.round(histogram.mean / 1e6);
    histogram.reset();
    const memMb = Math.round(process.memoryUsage().rss / 1048576);
    checks += 1;
    if (Date.now() - startedAt < GRACE_MS) return;

    const { restart: reason, held, lagBad, memBad } = state.check(p99, memMb, Date.now() - startedAt);
    if (held) {
      logger.warn({ reason: held, p99LagMs: p99, memMb, lagBad, memBad, limits }, 'watchdog: saturado recién arrancado, no se reinicia (reiniciar repetiría la misma carga)');
    } else if (reason) {
      logger.error({ reason, p99LagMs: p99, memMb, lagBad, memBad, limits }, 'watchdog: worker saturado, reinicio ordenado');
      clearInterval(timer);
      restart(`watchdog-${reason}`);
    } else if (lagBad || memBad) {
      logger.warn({ p99LagMs: p99, meanLagMs: mean, memMb, lagBad, memBad, limits }, 'watchdog: señales de saturación');
    } else if (checks % 20 === 0) {
      // Cada ~10 min deja constancia del estado sano, para poder ver la tendencia de memoria.
      logger.info({ p99LagMs: p99, memMb }, 'watchdog: ok');
    }
  }, CHECK_MS);
  timer.unref();
  return () => { clearInterval(timer); histogram.disable(); };
}
