import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Logger } from 'pino';

// Vigilante de saturación. El worker corre todas las líneas en un solo hilo de Node; si el hilo se
// atora (2026-12-02: 107 % de CPU tras 19 h), WhatsApp deja de recibir respuestas a tiempo, corta
// TODAS las sesiones y al reconectar se vuelven a atorar, en bucle, hasta que alguien reinicia a
// mano. Este vigilante mide el retraso del event loop y, si se mantiene alto varios minutos
// seguidos, hace un apagado ordenado (las credenciales quedan guardadas, nadie vuelve a escanear QR)
// y sale con código 1 para que Docker (restart: unless-stopped) lo levante limpio.

const CHECK_MS = 30_000;
const LAG_LIMIT_MS = Number(process.env.WATCHDOG_LAG_MS || 1_000);
// Chequeos malos seguidos antes de reiniciar: 10 x 30 s = 5 minutos saturado.
const STRIKES = Number(process.env.WATCHDOG_STRIKES || 10);
// Tras arrancar, la reconexión de todas las líneas satura un rato a propósito: no se cuenta.
const GRACE_MS = 5 * 60_000;

export function startWatchdog(logger: Logger, restart: (reason: string) => void) {
  if (process.env.WATCHDOG_DISABLED === 'true') return () => undefined;
  const histogram = monitorEventLoopDelay({ resolution: 50 });
  histogram.enable();
  const startedAt = Date.now();
  let strikes = 0;

  const timer = setInterval(() => {
    const p99 = histogram.percentile(99) / 1e6;
    const mean = histogram.mean / 1e6;
    histogram.reset();
    const cpu = process.cpuUsage();
    const memMb = Math.round(process.memoryUsage().rss / 1048576);
    if (Date.now() - startedAt < GRACE_MS) return;

    if (p99 > LAG_LIMIT_MS) {
      strikes += 1;
      logger.warn({ p99LagMs: Math.round(p99), meanLagMs: Math.round(mean), memMb, strikes, limit: STRIKES }, 'watchdog: event loop saturado');
      if (strikes >= STRIKES) {
        logger.error({ p99LagMs: Math.round(p99), memMb, cpuUserS: Math.round(cpu.user / 1e6) }, 'watchdog: saturado demasiado tiempo, reinicio ordenado');
        clearInterval(timer);
        restart('watchdog');
      }
    } else {
      if (strikes) logger.info({ p99LagMs: Math.round(p99), memMb }, 'watchdog: event loop recuperado');
      strikes = 0;
    }
  }, CHECK_MS);
  timer.unref();
  return () => { clearInterval(timer); histogram.disable(); };
}
