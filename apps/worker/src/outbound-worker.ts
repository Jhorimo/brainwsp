import { MessageDirection, MessageStatus, MessageType, type PrismaClient } from '@prisma/client';
import { BufferJSON, isJidGroup, proto, type WAMessage } from '@whiskeysockets/baileys';
import { DelayedError, UnrecoverableError, Worker, type Job, type Queue } from 'bullmq';
import { Redis as IORedis } from 'ioredis';
import type { Logger } from 'pino';
import { resumeFlowDispatch, type FlowResumeJobData } from './automation-engine.js';
import { config } from './config.js';
import { shardQueueName } from './shard.js';
import type { RealtimePublisher } from './realtime.js';
import type { SessionManager } from './session-manager.js';
import { downloadObjectBuffer, objectNameFromUrl } from './storage.js';
import { transcodeToOggOpus } from './audio-transcode.js';
import { compressVideo, videoCompressThresholdBytes } from './video-transcode.js';
import { classifySendError, ORDER_RETRY_DELAY_MS, ORDER_WAIT_MAX_MS, RECONNECT_RETRY_DELAY_MS, SEND_ERROR_TEXT, shouldKeepWaiting } from './outbound-policy.js';

type OutboundJobData = { messageId: string } | { instanceId: string; targetMessageId: string; emoji: string } | { instanceId: string; targetMessageId: string } | FlowResumeJobData;

export class OutboundWorker {
  private readonly connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  private readonly worker: Worker;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly sessions: SessionManager,
    private readonly realtime: RealtimePublisher,
    private readonly logger: Logger,
    private readonly outboundQueue: Queue,
  ) {
    this.worker = new Worker(shardQueueName('whatsapp.outbound', config.shard, config.shards), (job, token) => this.process(job, token), {
      connection: this.connection,
      concurrency: config.concurrency,
    });

    this.worker.on('failed', (job, error) => {
      this.logger.warn({ err: error, jobId: job?.id, data: job?.data }, 'outbound job failed');
    });
  }

  // Reprograma el job sin gastar uno de sus intentos (esperar turno o reconexión).
  private async postpone(job: Job<OutboundJobData>, token: string | undefined, delayMs: number): Promise<never> {
    await job.moveToDelayed(Date.now() + delayMs, token);
    throw new DelayedError();
  }

  private async process(job: Job<OutboundJobData>, token?: string) {
    if (job.name === 'send-reaction') {
      const data = job.data as { instanceId: string; targetMessageId: string; emoji: string };
      return this.sessions.sendReaction(data.instanceId, data.targetMessageId, data.emoji);
    }

    if (job.name === 'delete-message') {
      const data = job.data as { instanceId: string; targetMessageId: string };
      return this.sessions.deleteMessage(data.instanceId, data.targetMessageId);
    }

    if (job.name === 'flow-resume') {
      return resumeFlowDispatch(this.prisma, this.outboundQueue, this.realtime, this.logger, job.data as FlowResumeJobData);
    }

    const { messageId } = job.data as { messageId: string };
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      include: { contact: true, instance: true, quotedMessage: { include: { contact: true, author: { select: { waId: true } } } } },
    });
    if (!message) return;
    if (message.status === MessageStatus.SENT || message.status === MessageStatus.DELIVERED || message.status === MessageStatus.READ) return;

    // Clienera Chat no tiene sesión Baileys ni destinatario real que "entregue" el mensaje
    // — ya quedó visible para el visitante apenas ConversationsService lo publicó por
    // realtime (ver deliverText). Este job solo existe para cumplir la regla de que todo
    // saliente pasa por whatsapp.outbound; aquí únicamente cierra el ciclo (SENT) y vuelve
    // a publicar para que el ✓ del panel dejé de mostrar "enviando...".
    if (message.instance.provider === 'CLIENERA_CHAT') {
      const updated = await this.prisma.message.update({
        where: { id: message.id },
        data: { status: MessageStatus.SENT, sentAt: new Date(), error: null },
      });
      await this.realtime.publish(message.companyId, 'message.updated', updated, undefined, message.conversationId);
      return updated;
    }

    // Orden dentro del chat: si hay un mensaje ANTERIOR del mismo chat todavía en cola o
    // enviándose (foto lenta, esperando reconexión…), este espera su turno. Con tope de 10
    // min para que uno trabado no frene el chat para siempre.
    const earlierPending = await this.prisma.message.findFirst({
      where: {
        conversationId: message.conversationId,
        direction: MessageDirection.OUTBOUND,
        status: { in: [MessageStatus.QUEUED, MessageStatus.PROCESSING] },
        id: { not: message.id },
        createdAt: { lt: message.createdAt, gt: new Date(Date.now() - ORDER_WAIT_MAX_MS) },
      },
      select: { id: true },
    });
    if (earlierPending) return this.postpone(job, token, ORDER_RETRY_DELAY_MS);

    await this.prisma.message.update({ where: { id: message.id }, data: { status: MessageStatus.PROCESSING, error: null } });

    let socket: Awaited<ReturnType<SessionManager['ensureConnected']>>;
    try {
      socket = await this.sessions.ensureConnected(message.instanceId);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      const kind = classifySendError(text);
      if (kind === 'needs-qr') {
        // No se va a reconectar sola: falla al instante con un motivo claro (el agente lo
        // reenvía desde el panel cuando la línea esté vinculada de nuevo).
        const failed = await this.prisma.message.update({ where: { id: message.id }, data: { status: MessageStatus.FAILED, error: SEND_ERROR_TEXT.needsQr } });
        await this.realtime.publish(message.companyId, 'message.updated', failed);
        throw new UnrecoverableError(SEND_ERROR_TEXT.needsQr);
      }
      if (kind === 'reconnecting' && shouldKeepWaiting(message.createdAt)) {
        // Reinicio del worker (deploy) o reconexión: esperar sin gastar intentos.
        await this.prisma.message.update({ where: { id: message.id }, data: { status: MessageStatus.QUEUED, error: SEND_ERROR_TEXT.waitingReconnect } });
        return this.postpone(job, token, RECONNECT_RETRY_DELAY_MS);
      }
      if (kind === 'reconnecting') {
        const failed = await this.prisma.message.update({ where: { id: message.id }, data: { status: MessageStatus.FAILED, error: SEND_ERROR_TEXT.reconnectTimeout } });
        await this.realtime.publish(message.companyId, 'message.updated', failed);
        throw new UnrecoverableError(SEND_ERROR_TEXT.reconnectTimeout);
      }
      const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts || 1);
      const updated = await this.prisma.message.update({ where: { id: message.id }, data: { status: isLastAttempt ? MessageStatus.FAILED : MessageStatus.QUEUED, error: text } });
      if (isLastAttempt) await this.realtime.publish(message.companyId, 'message.updated', updated);
      throw error;
    }

    try {

      // "Responder" (reply-to): reconstruct the quoted message's original proto from the
      // raw content the worker keeps (see `rawContent` in persistIncoming / below), so
      // Baileys can attach a real WhatsApp quote — not just our own DB link. Silently sent
      // without a quote if the target predates this feature and has no raw content saved.
      let quoted: WAMessage | undefined;
      if (message.quotedMessage) {
        const rawContent = (message.quotedMessage.metadata as { rawContent?: string } | null)?.rawContent;
        if (rawContent) {
          const remoteJid = message.quotedMessage.contact.waId;
          const fromMe = message.quotedMessage.direction === 'OUTBOUND';
          quoted = {
            key: {
              id: message.quotedMessage.waMessageId,
              remoteJid,
              fromMe,
              // En un grupo la cita DEBE decir quién escribió el mensaje citado. Sin esto Baileys
              // pone el id del grupo como autor y WhatsApp acepta el envío (✓) pero lo descarta
              // en silencio: no llegaba ni al propio teléfono (2026-12-02, respuestas en grupos).
              // (Si la cita es nuestra, Baileys ya pone nuestro propio id.)
              ...(isJidGroup(remoteJid) && !fromMe && message.quotedMessage.author?.waId
                ? { participant: message.quotedMessage.author.waId }
                : {}),
            },
            message: JSON.parse(rawContent, BufferJSON.reviver) as proto.IMessage,
          };
        }
      }
      const options = quoted ? { quoted } : undefined;
      let response;

      if (message.type === MessageType.TEXT) {
        // Escrito por sendOneEffect (automation-engine.ts) para el prompt de un nodo Menú en
        // modo "botones" — WhatsApp responde con `buttonsResponseMessage` cuando lo tocan,
        // parseado a texto plano en message-utils.ts (mismo body que el nombre del botón), así
        // que matchMenuOption lo matchea igual que una respuesta escrita a mano.
        //
        // sendMessage() ya no ofrece un atajo para esto — Baileys lo quitó de su API amigable
        // porque WhatsApp dejó de renderizar buttonsMessage de forma confiable fuera de la
        // Business Cloud API oficial de Meta. El tipo de proto sigue existiendo, así que se
        // arma a mano y se manda con relayMessage (nivel más bajo); en clientes de WhatsApp
        // recientes puede no aparecer como botones tocables — best-effort, no garantizado.
        const buttons = (message.metadata as { buttons?: { id: string; text: string }[] } | null)?.buttons;
        if (buttons?.length) {
          const buttonsContent: proto.IMessage = {
            buttonsMessage: {
              contentText: message.body || '',
              headerType: proto.Message.ButtonsMessage.HeaderType.EMPTY,
              buttons: buttons.map((b) => ({
                buttonId: b.id,
                buttonText: { displayText: b.text },
                type: proto.Message.ButtonsMessage.Button.Type.RESPONSE,
              })),
            },
          };
          const msgId = await socket.relayMessage(message.contact.waId, buttonsContent, {});
          response = { key: { id: msgId, remoteJid: message.contact.waId, fromMe: true }, message: buttonsContent } as WAMessage;
        } else {
          // `mentions` (JIDs) es lo que hace tocable el "@telefono" del texto en el cliente.
          const mentioned = ((message.metadata as { mentions?: { jid?: string }[] } | null)?.mentions || []).map((m) => m.jid).filter((j): j is string => !!j);
          response = await socket.sendMessage(message.contact.waId, { text: message.body || '', ...(mentioned.length ? { mentions: mentioned } : {}) }, options);
        }
      } else if (message.type === MessageType.IMAGE) {
        if (!message.mediaUrl) throw new Error('La imagen no tiene URL');
        const buffer = await downloadObjectBuffer(objectNameFromUrl(message.mediaUrl));
        response = await socket.sendMessage(message.contact.waId, {
          image: buffer,
          mimetype: message.mimeType || 'image/jpeg',
          caption: message.caption || undefined,
        }, options);
      } else if (message.type === MessageType.VIDEO) {
        if (!message.mediaUrl) throw new Error('El video no tiene URL');
        const original = await downloadObjectBuffer(objectNameFromUrl(message.mediaUrl));
        // Videos pesados: se comprimen antes de mandarlos (ver video-transcode.ts). Si la
        // compresión falla o no achica, sale el original, como siempre.
        let buffer = original;
        let mimetype = message.mimeType || 'video/mp4';
        if (original.length > videoCompressThresholdBytes()) {
          const startedAt = Date.now();
          try {
            const compressed = await compressVideo(original);
            if (compressed.length < original.length) {
              buffer = compressed;
              mimetype = 'video/mp4';
            }
            this.logger.info({ messageId: message.id, originalMb: Math.round(original.length / 1048576), finalMb: Math.round(buffer.length / 1048576), seconds: Math.round((Date.now() - startedAt) / 1000) }, 'video pesado: comprimido antes de enviar');
          } catch (error) {
            this.logger.warn({ err: error, messageId: message.id, originalMb: Math.round(original.length / 1048576) }, 'video pesado: no se pudo comprimir, se envía el original');
          }
        }
        response = await socket.sendMessage(message.contact.waId, {
          video: buffer,
          mimetype,
          caption: message.caption || undefined,
        }, options);
      } else if (message.type === MessageType.AUDIO) {
        if (!message.mediaUrl) throw new Error('El audio no tiene URL');
        const rawBuffer = await downloadObjectBuffer(objectNameFromUrl(message.mediaUrl));
        // Browser recordings (WebM/Opus) and arbitrary uploaded audio files aren't
        // reliably playable as WhatsApp voice notes; always normalize to Ogg/Opus first.
        const buffer = await transcodeToOggOpus(rawBuffer);
        const ptt = (message.metadata as { ptt?: boolean } | null)?.ptt === true;
        response = await socket.sendMessage(message.contact.waId, {
          audio: buffer,
          mimetype: 'audio/ogg; codecs=opus',
          ptt,
        }, options);
      } else if (message.type === MessageType.DOCUMENT) {
        if (!message.mediaUrl) throw new Error('El documento no tiene URL');
        const buffer = await downloadObjectBuffer(objectNameFromUrl(message.mediaUrl));
        response = await socket.sendMessage(message.contact.waId, {
          document: buffer,
          mimetype: message.mimeType || 'application/pdf',
          fileName: message.fileName || 'documento.pdf',
          caption: message.caption || undefined,
        }, options);
      } else if (message.type === MessageType.STICKER) {
        if (!message.mediaUrl) throw new Error('El sticker no tiene URL');
        const buffer = await downloadObjectBuffer(objectNameFromUrl(message.mediaUrl));
        response = await socket.sendMessage(message.contact.waId, { sticker: buffer }, options);
      } else if (message.type === MessageType.CONTACT) {
        // Escrito por sendOneEffect (automation-engine.ts) para un nodo Contacto — mismo shape
        // {displayName, vcard} que message-utils.ts arma al RECIBIR un contacto compartido.
        const contacts = (message.metadata as { contacts?: { displayName?: string; vcard?: string }[] } | null)?.contacts || [];
        const first = contacts[0];
        if (!first?.vcard) throw new Error('El contacto no tiene vcard');
        response = await socket.sendMessage(message.contact.waId, {
          contacts: { displayName: first.displayName || 'Contacto', contacts: [{ vcard: first.vcard }] },
        }, options);
      } else {
        throw new Error(`Tipo de mensaje todavía no implementado: ${message.type}`);
      }

      // WhatsApp asks the sender to resend a message whenever the recipient's
      // device can't decrypt it on the first try (shows "Esperando este
      // mensaje..." until then). Baileys handles that retry via `getMessage`,
      // which needs the original proto content, so we keep it here.
      const rawContent = response?.message
        ? JSON.stringify(response.message, BufferJSON.replacer)
        : undefined;
      // `metadata` can already carry display data set at creation (e.g. the shared
      // contact's vcard, a voice note's `ptt` flag) — merge `rawContent` in rather than
      // clobbering it, or that data is lost the moment the message finishes sending.
      const existingMetadata = message.metadata && typeof message.metadata === 'object' && !Array.isArray(message.metadata)
        ? (message.metadata as Record<string, unknown>)
        : {};

      const updated = await this.prisma.message.update({
        where: { id: message.id },
        data: {
          status: MessageStatus.SENT,
          waMessageId: response?.key?.id || message.waMessageId,
          sentAt: new Date(),
          error: null,
          ...(rawContent ? { metadata: { ...existingMetadata, rawContent } } : {}),
        },
      });
      await this.realtime.publish(message.companyId, 'message.updated', updated);
      return updated;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts || 1);
      const updated = await this.prisma.message.update({
        where: { id: message.id },
        data: { status: isLastAttempt ? MessageStatus.FAILED : MessageStatus.QUEUED, error: text },
      });
      // Avisar al panel cuando queda fallido (antes seguía mostrando el reloj hasta recargar).
      if (isLastAttempt) await this.realtime.publish(message.companyId, 'message.updated', updated);
      throw error;
    }
  }

  async close() {
    await this.worker.close();
    await this.connection.quit();
  }
}
