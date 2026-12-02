import type { PrismaClient } from '@prisma/client';
import { Queue, Worker, type Job, type JobsOptions } from 'bullmq';
import { Redis as IORedis } from 'ioredis';
import type { Logger } from 'pino';
import { config } from './config.js';
import { shardOf, shardQueueName } from './shard.js';

// Reenvía los trabajos de las colas comunes (donde encola la API) a la cola del worker dueño de
// cada línea. Solo se usa con WORKER_SHARDS > 1 (ver shard.ts). El orden de envío dentro de cada
// chat no depende de la cola sino de la base (outbound-worker.ts), así que reenviar no lo altera.
export class JobRouter {
  private readonly connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  private readonly targets = new Map<string, Queue>();
  private readonly workers: Worker[];

  constructor(private readonly prisma: PrismaClient, private readonly logger: Logger) {
    this.workers = ['whatsapp.outbound', 'whatsapp.commands'].map((base) => {
      const worker = new Worker(base, (job) => this.forward(base, job), { connection: this.connection, concurrency: 20 });
      worker.on('failed', (job, error) => this.logger.error({ err: error, queue: base, jobId: job?.id, name: job?.name }, 'router: no se pudo reenviar el trabajo'));
      return worker;
    });
  }

  private target(name: string) {
    let queue = this.targets.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: this.connection });
      this.targets.set(name, queue);
    }
    return queue;
  }

  // Línea dueña del trabajo: viene en el job, o se deduce del mensaje / la conversación.
  private async instanceIdOf(job: Job): Promise<string | null> {
    const data = (job.data ?? {}) as { instanceId?: unknown; messageId?: unknown; conversation?: { instanceId?: unknown } };
    if (typeof data.instanceId === 'string') return data.instanceId;
    if (typeof data.conversation?.instanceId === 'string') return data.conversation.instanceId;
    if (typeof data.messageId === 'string') {
      const message = await this.prisma.message.findUnique({ where: { id: data.messageId }, select: { instanceId: true } });
      return message?.instanceId ?? null;
    }
    return null;
  }

  private async forward(base: string, job: Job) {
    const instanceId = await this.instanceIdOf(job);
    // Sin línea identificable (no debería pasar): al worker 0, que lo procesa como antes.
    const shard = instanceId ? shardOf(instanceId, config.shards) : 0;
    const { delay: _delay, repeat: _repeat, jobId: _jobId, ...rest } = job.opts as JobsOptions & { repeat?: unknown };
    // El retraso ya se cumplió en la cola común. El id se deriva del original (con su fecha) para
    // que un reintento del propio reenvío no duplique el trabajo, sin chocar con uno viejo igual.
    await this.target(shardQueueName(base, shard, config.shards)).add(job.name, job.data, { ...rest, jobId: `${job.id}-${job.timestamp}` });
  }

  async close() {
    await Promise.allSettled(this.workers.map((worker) => worker.close()));
    await Promise.allSettled([...this.targets.values()].map((queue) => queue.close()));
    await this.connection.quit();
  }
}
