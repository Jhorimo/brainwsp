import { MessageDirection, MessageStatus, type PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { Redis as IORedis } from 'ioredis';
import type { Logger } from 'pino';
import { config } from './config.js';
import { shardQueueName } from './shard.js';

// Rescate de envíos huérfanos (2026-12-03). Si el worker se satura, BullMQ da por "stalled" los
// trabajos de envío y los descarta, pero el mensaje queda en QUEUED en la base: reloj para
// siempre. Cada pocos minutos se buscan mensajes salientes QUEUED que no tienen ningún trabajo
// vivo en las colas y se vuelven a encolar. Solo QUEUED (nunca PROCESSING, que pudo haber salido
// ya hacia WhatsApp): así no se duplica ningún mensaje.

const RESCUE_EVERY_MS = 3 * 60_000;
// Sin tocarse este tiempo => ya no lo está moviendo ningún trabajo (los aplazados por orden o
// reconexión actualizan el mensaje o tienen su trabajo vivo en "delayed").
const STALE_MS = 3 * 60_000;
const MAX_AGE_MS = 24 * 60 * 60_000;
const LIVE_STATES = ['wait', 'active', 'delayed', 'prioritized', 'paused', 'waiting-children'] as const;

export function startStuckRescue(prisma: PrismaClient, logger: Logger, isMine: (instanceId: string) => boolean) {
  const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  const names = [...new Set(['whatsapp.outbound', shardQueueName('whatsapp.outbound', config.shard, config.shards)])];
  const queues = names.map((name) => new Queue(name, { connection }));
  const own = queues[queues.length - 1];
  let running = false;

  async function liveMessageIds() {
    const ids = new Set<string>();
    for (const queue of queues) {
      const jobs = await queue.getJobs([...LIVE_STATES], 0, -1);
      for (const job of jobs) {
        const id = (job?.data as { messageId?: unknown } | undefined)?.messageId;
        if (typeof id === 'string') ids.add(id);
      }
    }
    return ids;
  }

  async function rescue() {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      const candidates = await prisma.message.findMany({
        where: {
          direction: MessageDirection.OUTBOUND,
          status: MessageStatus.QUEUED,
          updatedAt: { lt: new Date(now - STALE_MS) },
          createdAt: { gt: new Date(now - MAX_AGE_MS) },
        },
        select: { id: true, instanceId: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: 500,
      });
      const mine = candidates.filter((message) => isMine(message.instanceId));
      if (!mine.length) return;
      const live = await liveMessageIds();
      const orphans = mine.filter((message) => !live.has(message.id));
      for (const message of orphans) {
        // Directo a la cola propia (sin pasar por el router): esta línea es de este worker.
        await own.add('send-text', { messageId: message.id }, {
          jobId: `${message.id}-rescue-${now}`,
          attempts: 5,
          backoff: { type: 'exponential', delay: 1500 },
          removeOnComplete: 5000,
          removeOnFail: 5000,
        });
      }
      if (orphans.length) logger.warn({ count: orphans.length, ids: orphans.slice(0, 20).map((m) => m.id) }, 'rescate: mensajes en cola sin trabajo, reencolados');
    } catch (error) {
      logger.error({ err: error }, 'rescate: falló la revisión de mensajes atascados');
    } finally {
      running = false;
    }
  }

  const first = setTimeout(() => void rescue(), 60_000);
  const timer = setInterval(() => void rescue(), RESCUE_EVERY_MS);
  first.unref();
  timer.unref();
  return async () => {
    clearTimeout(first);
    clearInterval(timer);
    await Promise.allSettled(queues.map((queue) => queue.close()));
    await connection.quit();
  };
}

