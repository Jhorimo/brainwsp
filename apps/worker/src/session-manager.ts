import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  getBinaryNodeChild,
  proto,
  type BinaryNode,
  type WAMessage,
  type WASocket,
  isJidStatusBroadcast,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import {
  InstanceStatus,
  MessageDirection,
  MessageStatus,
  MessageType,
  UserRole,
  type PrismaClient,
} from '@prisma/client';
import type { Queue } from 'bullmq';
import { Redis as IORedis } from 'ioredis';
import type { Logger } from 'pino';
import { config } from './config.js';
import { shardOf } from './shard.js';
import { isLate, isPendingDelivery } from './pending-delivery.js';
import { buildStatusAck } from './status-ack.js';
import { usePrismaAuthState } from './auth-state.js';
import { maybeReplyWithAi } from './ai-agent.js';
import { maybeRunFlow } from './automation-engine.js';
import { extensionFromMime, extractMessage, jidToPhone, type AdContext } from './message-utils.js';
import { completeLidPair } from './lid-identity.js';
import { CallHandler } from './call-handler.js';
import { aBuffer, descifrarEdicion, sinDispositivo } from './secret-edit.js';
import type { RealtimePublisher } from './realtime.js';
import { uploadBuffer } from './storage.js';
import { autoBackfillEnabled, autoBackfillWindow, backfillEnabledFor, inBackfillWindow, parseHistoryBackfillConfig, type HistoryBackfillConfig } from './history-backfill.js';
import { downloadPlainMedia, failureMeta, hasMediaKey, isNewsletterJid, mediaNode, type MediaFailureMeta } from './media-recovery.js';

const LEASE_TTL_MS = 30_000;
const LEASE_RENEW_MS = 10_000;
// Nombre legible del código de cierre de Baileys para los logs y lastError. Hay códigos con
// dos nombres (408 = connectionLost/timedOut), por eso se juntan en vez de pisarse.
const DISCONNECT_REASON_NAMES = new Map<number, string>();
for (const [name, value] of Object.entries(DisconnectReason)) {
  if (typeof value !== 'number') continue;
  DISCONNECT_REASON_NAMES.set(value, [DISCONNECT_REASON_NAMES.get(value), name].filter(Boolean).join('/'));
}
const disconnectReasonName = (code?: number) => (code === undefined ? 'desconocido' : DISCONNECT_REASON_NAMES.get(code) ?? 'otro');
// WhatsApp's profile-picture links are signed and expire; contacts.update only fires when the
// photo itself changes, not when the cached link merely goes stale. A long-lived production
// connection can go weeks without reconnecting, so backfillAvatars (reconnect-only, gaps-only)
// never revisits an avatar it already has — see refreshStaleAvatars below.
const AVATAR_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
// Las fotos de perfil casi nunca cambian. Las tandas (al reconectar y la revisión periódica) son
// por EMPRESA, no por línea, y como mucho una cada 2 días: una empresa con 120 líneas pedía 200
// fotos por cada reconexión de cada línea, y en una tormenta de reconexiones (2026-12-02) eso
// eran decenas de miles de consultas a WhatsApp que saturaban el worker y tumbaban todas las líneas.
const AVATAR_BATCH_COOLDOWN_S = 2 * 24 * 60 * 60;
// Foto pedida al llegar un mensaje de un contacto sin foto: no se reintenta antes de esto.
const AVATAR_CONTACT_COOLDOWN_MS = 2 * 24 * 60 * 60 * 1000;

// Fallos de red pasajeros del servidor (DNS "ENOTFOUND a.whatsapp.net", cortes, timeouts):
// antes la foto/audio recibido se perdía al primer intento. Se reintenta 2 veces (1s y 3s);
// los errores que no son de red (archivo expirado, 404, etc.) no se reintentan.
// Reintento de adjuntos que fallaron al llegar (ver media-recovery.ts y recoverMedia).
const MEDIA_RECOVERY_INTERVAL_MS = 2 * 60 * 1000;
const MEDIA_RECOVERY_BATCH = 25;
const MEDIA_RECOVERY_WINDOW_DAYS = 14;

const TRANSIENT_NETWORK_ERROR = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed/i;
async function downloadMediaWithRetry<T>(download: () => Promise<T>): Promise<T> {
  const delays = [1_000, 3_000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await download();
    } catch (error) {
      const text = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}` : String(error);
      if (attempt >= delays.length || !TRANSIENT_NETWORK_ERROR.test(text)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

export class SessionManager {
  private readonly sockets = new Map<string, WASocket>();
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>();
  // Reintentos de connect() cuando el lease de Redis está ocupado (ver scheduleLeaseRetry).
  private readonly leaseRetryTimers = new Map<string, NodeJS.Timeout>();
  private readonly leaseTimers = new Map<string, NodeJS.Timeout>();
  private readonly manualStops = new Set<string>();
  private readonly leaseLost = new Set<string>();
  // Hueco a rellenar con el historial de WhatsApp, calculado al conectar (ver history-backfill.ts).
  private readonly autoBackfill = new Map<string, { fromMs: number; toMs: number }>();
  private readonly redis = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  private readonly avatarRefreshTimer: NodeJS.Timeout;
  private readonly mediaRecoveryTimer: NodeJS.Timeout;
  private mediaRecoveryRunning = false;
  private readonly calls: CallHandler;
  // Último intento de foto por contacto (refreshAvatar), para no pedirla en cada mensaje.
  private readonly avatarTried = new Map<string, number>();
  // Todas las consultas de fotos del worker pasan de a una por esta cola (ver refreshAvatarsFor).
  private avatarChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly realtime: RealtimePublisher,
    private readonly logger: Logger,
    private readonly outboundQueue: Queue,
  ) {
    this.calls = new CallHandler(prisma, realtime, outboundQueue, logger, (instanceId) => {
      const socket = this.sockets.get(instanceId);
      return socket ? (callId, callFrom) => socket.rejectCall(callId, callFrom) : undefined;
    });
    this.avatarRefreshTimer = setInterval(() => {
      for (const [instanceId, socket] of this.sockets) {
        this.refreshStaleAvatars(instanceId, socket).catch((error) => {
          this.logger.warn({ err: error, instanceId }, 'periodic avatar refresh failed');
        });
      }
    }, AVATAR_REFRESH_INTERVAL_MS);
    this.avatarRefreshTimer.unref();
    this.mediaRecoveryTimer = setInterval(() => {
      void this.recoverPendingMedia().catch((error) => this.logger.warn({ err: error }, 'media recovery tick failed'));
    }, MEDIA_RECOVERY_INTERVAL_MS);
    this.mediaRecoveryTimer.unref();
  }

  async bootstrap() {
    const instances = await this.prisma.whatsAppInstance.findMany({
      where: {
        active: true,
        autoConnect: true,
        provider: 'BAILEYS',
        status: { notIn: [InstanceStatus.LOGGED_OUT] },
      },
      select: { id: true },
    });

    for (const instance of instances.filter((item) => this.isMine(item.id))) {
      void this.connect(instance.id).catch((error) => this.logger.error({ err: error, instanceId: instance.id }, 'bootstrap connect failed'));
    }
  }

  // Con varios workers, cada uno solo maneja las líneas que le tocan (ver shard.ts).
  isMine(instanceId: string) {
    return shardOf(instanceId, config.shards) === config.shard;
  }

  getSocket(instanceId: string) {
    return this.sockets.get(instanceId);
  }

  async ensureConnected(instanceId: string, timeoutMs = 15_000): Promise<WASocket> {
    const currentState = await this.prisma.whatsAppInstance.findUnique({
      where: { id: instanceId },
      select: { status: true },
    });
    const existing = this.sockets.get(instanceId);
    if (existing && currentState?.status === InstanceStatus.CONNECTED) return existing;

    if (!existing) await this.connect(instanceId);
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const socket = this.sockets.get(instanceId);
      const instance = await this.prisma.whatsAppInstance.findUnique({
        where: { id: instanceId },
        select: { status: true },
      });
      if (socket && instance?.status === InstanceStatus.CONNECTED) return socket;
      if (instance?.status === InstanceStatus.QR_PENDING) throw new Error('WhatsApp requiere escanear el QR antes de enviar');
      if (instance?.status === InstanceStatus.LOGGED_OUT) throw new Error('La sesión de WhatsApp fue cerrada; genera un QR nuevo');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('WhatsApp aún no está conectado; el mensaje será reintentado');
  }

  // connect() tarda varios pasos asíncronos (base, lease, credenciales, versión de WA) antes de
  // registrar el socket en this.sockets. Dos llamadas simultáneas para la misma línea (reintento
  // del lease + un envío que llama a ensureConnected, por ejemplo) pasaban ambas el chequeo y
  // abrían DOS sockets con las mismas credenciales: WhatsApp los echaba entre sí (la línea recibía
  // pero no enviaba y el estado parpadeaba, 2026-10-22). Ahora la segunda espera a la primera.
  private readonly connecting = new Map<string, Promise<void>>();

  // Líneas que nunca se vincularon (nadie escaneó el QR): cada QR caduca, el socket se cierra y
  // antes se reintentaba para siempre (hasta 24 mil intentos por línea). Se cuentan los cierres
  // con el QR en pantalla y, tras MAX_UNSCANNED_QR_CYCLES, la línea queda en LOGGED_OUT hasta que
  // alguien pulse "Generar QR". Las líneas ya vinculadas (creds.me presente) nunca entran aquí.
  private static readonly MAX_UNSCANNED_QR_CYCLES = 3;
  private readonly unscannedQrCycles = new Map<string, number>();

  // `manual` = lo pidió alguien desde el panel ("Conectar" / "Generar QR"): reinicia el conteo.
  async connect(instanceId: string, options: { manual?: boolean } = {}) {
    if (options.manual) this.unscannedQrCycles.delete(instanceId);
    if (this.sockets.has(instanceId)) return;
    const inFlight = this.connecting.get(instanceId);
    if (inFlight) return inFlight;
    const attempt = this.connectOnce(instanceId).finally(() => this.connecting.delete(instanceId));
    this.connecting.set(instanceId, attempt);
    return attempt;
  }

  private async connectOnce(instanceId: string) {
    if (this.sockets.has(instanceId)) return;
    this.manualStops.delete(instanceId);

    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId } });
    if (!instance?.active || !instance.autoConnect || instance.provider !== 'BAILEYS') return;
    if (!this.isMine(instanceId)) {
      this.logger.warn({ instanceId, shard: config.shard, shards: config.shards }, 'instance belongs to another shard: not connecting here');
      return;
    }

    const hasLease = await this.ensureLease(instanceId);
    if (!hasLease) {
      this.logger.info({ instanceId }, 'instance owned by another worker');
      this.scheduleLeaseRetry(instanceId);
      return;
    }
    this.clearLeaseRetry(instanceId);

    // Una instancia LOGGED_OUT conserva credenciales muertas de WhatsApp: reusarlas hace que
    // el servidor las rechace otra vez (401) y nunca aparezca un QR. Se descartan para que
    // "Conectar" arranque un vínculo limpio sin tener que pasar por "Cerrar sesión".
    let auth = await usePrismaAuthState(this.prisma, instanceId);
    if (instance.status === InstanceStatus.LOGGED_OUT) {
      this.logger.warn({ instanceId }, 'instance was LOGGED_OUT: clearing stored credentials before connecting');
      await auth.clear();
      auth = await usePrismaAuthState(this.prisma, instanceId);
    }
    await this.setInstanceState(instanceId, InstanceStatus.CONNECTING, { lastError: null });
    const childLogger = this.logger.child({ instanceId });
    // Se toma ANTES de abrir el socket: después ya entran mensajes nuevos y el último guardado
    // dejaría de marcar dónde empezó el hueco.
    this.autoBackfill.delete(instanceId);
    if (autoBackfillEnabled(process.env)) {
      const last = await this.prisma.message.findFirst({ where: { instanceId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
      const window = autoBackfillWindow(last?.createdAt.getTime() ?? null, Date.now());
      if (window) this.autoBackfill.set(instanceId, window);
    }
    // Baileys registra en "info" cada notificación de historial con el payload completo (cientos de
    // KB por línea) y cada reintento de QR: llenaba el disco. Para Baileys solo se guarda warn+.
    // BAILEYS_TRACE_INSTANCES=<id>,<id>: registro completo (cada trama que entra y sale) solo para
    // esas líneas, para diagnosticar una línea atascada. Temporal: genera mucho registro.
    const traced = (process.env.BAILEYS_TRACE_INSTANCES || '').split(',').map((id) => id.trim()).includes(instanceId);
    const baileysLogger = this.logger.child({ instanceId }, { level: traced ? 'trace' : 'warn' });

    // An outdated WA Web protocol version is the classic cause of messages
    // arriving on the recipient's device stuck on "Esperando este mensaje":
    // their client questions a message signed with a version it no longer
    // trusts. Falls back to the version bundled with Baileys if offline.
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    const socket = makeWASocket({
      auth: {
        creds: auth.state.creds,
        keys: makeCacheableSignalKeyStore(auth.state.keys, baileysLogger as never),
      },
      version,
      logger: baileysLogger as never,
      browser: Browsers.macOS('Google Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      // Los estados (historias de 24 h) no se usan en el panel y ya se descartaban al guardar;
      // ignorarlos aquí evita que Baileys los descifre y llene el log de "transaction failed".
      // OJO: Baileys rechaza (ack con error) lo que ignora y eso atasca la línea; por eso la
      // imagen se construye con scripts/patch-baileys.mjs, que lo cambia por el acuse normal.
      shouldIgnoreJid: (jid) => isJidStatusBroadcast(jid),
      getMessage: async (key) => {
        if (!key.id) return undefined;
        const stored = await this.prisma.message.findUnique({
          where: { instanceId_waMessageId: { instanceId, waMessageId: key.id } },
          select: { metadata: true },
        });
        const rawContent = (stored?.metadata as { rawContent?: string } | null)?.rawContent;
        if (!rawContent) return undefined;
        return JSON.parse(rawContent, BufferJSON.reviver) as proto.IMessage;
      },
    });

    this.sockets.set(instanceId, socket);
    socket.ev.on('creds.update', auth.saveCreds);

    socket.ev.on('connection.update', async (update) => {
      if (update.qr) {
        await this.setInstanceState(instanceId, InstanceStatus.QR_PENDING, { qr: update.qr, lastError: null });
      }

      if (update.connection === 'open') {
        const jid = socket.user?.id || '';
        const phoneNumber = jidToPhone(jid) || jid.split(':')[0]?.replace(/\D/g, '') || null;
        await this.prisma.whatsAppInstance.update({
          where: { id: instanceId },
          data: {
            status: InstanceStatus.CONNECTED,
            qr: null,
            phoneNumber,
            displayName: socket.user?.name || null,
            reconnectAttempt: 0,
            lastError: null,
            lastConnectedAt: new Date(),
          },
        });
        this.unscannedQrCycles.delete(instanceId);
        await this.emitInstance(instanceId);
        childLogger.info({ phoneNumber }, 'WhatsApp connected');
        this.backfillAvatars(instanceId, socket).catch((error) => {
          childLogger.warn({ err: error }, 'avatar backfill failed');
        });
      }

      if (update.connection === 'close') {
        this.sockets.delete(instanceId);
        const statusCode = this.disconnectCode(update.lastDisconnect?.error);
        const manual = this.manualStops.has(instanceId);
        const leaseWasLost = this.leaseLost.has(instanceId);
        // Solo para el log: el estado que tenía la línea justo antes de este cierre. Si la
        // lectura falla no debe afectar al manejo del cierre.
        const before = await this.prisma.whatsAppInstance
          .findUnique({ where: { id: instanceId }, select: { status: true, reconnectAttempt: true } })
          .catch(() => null);
        const closeInfo = {
          statusCode,
          reason: disconnectReasonName(statusCode),
          errorMessage: update.lastDisconnect?.error?.message,
          previousStatus: before?.status,
          reconnectAttempt: before?.reconnectAttempt,
          manual,
          leaseLost: leaseWasLost,
        };
        // Cierres esperados (manual, o el reinicio que WhatsApp pide tras vincular) en info;
        // el resto en warn para que se vean al filtrar por nivel.
        if (manual || statusCode === DisconnectReason.restartRequired) childLogger.info(closeInfo, 'WhatsApp connection closed');
        else childLogger.warn(closeInfo, 'WhatsApp connection closed');
        if (this.leaseLost.delete(instanceId)) {
          childLogger.warn('socket closed after Redis lease ownership was lost');
          return;
        }

        if (manual) {
          await this.setInstanceState(instanceId, InstanceStatus.DISCONNECTED, {
            qr: null,
            lastDisconnectedAt: new Date(),
          });
          await this.releaseLease(instanceId);
          return;
        }

        if (statusCode === DisconnectReason.loggedOut) {
          // El dispositivo fue desvinculado desde el teléfono: las credenciales ya no sirven.
          // Se borran y se arranca de inmediato un socket nuevo para que el panel reciba un
          // QR fresco, en vez de dejar la instancia muerta hasta que alguien cierre sesión.
          childLogger.warn({ statusCode, reason: disconnectReasonName(statusCode) }, 'WhatsApp unlinked this device: clearing stored credentials and starting a fresh QR session');
          const auth = await usePrismaAuthState(this.prisma, instanceId);
          await auth.clear();
          await this.setInstanceState(instanceId, InstanceStatus.LOGGED_OUT, {
            qr: null,
            lastError: `WhatsApp se desvinculó (${statusCode} ${disconnectReasonName(statusCode)}). Escanea el nuevo código QR para volver a conectar.`,
            lastDisconnectedAt: new Date(),
          });
          await this.releaseLease(instanceId);
          void this.connect(instanceId).catch((error) => {
            childLogger.error({ err: error }, 'failed to start fresh QR session after logout');
          });
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          await this.setInstanceState(instanceId, InstanceStatus.ERROR, {
            qr: null,
            lastError: `La conexión fue reemplazada por otra sesión activa (${statusCode} ${disconnectReasonName(statusCode)}).`,
            lastDisconnectedAt: new Date(),
          });
          await this.releaseLease(instanceId);
          return;
        }

        const neverLinked = !auth.state.creds.me;
        if (neverLinked && before?.status === InstanceStatus.QR_PENDING && statusCode !== DisconnectReason.restartRequired) {
          const cycles = (this.unscannedQrCycles.get(instanceId) ?? 0) + 1;
          this.unscannedQrCycles.set(instanceId, cycles);
          if (cycles >= SessionManager.MAX_UNSCANNED_QR_CYCLES) {
            this.unscannedQrCycles.delete(instanceId);
            childLogger.info({ cycles }, 'QR not scanned: pausing until someone presses "Generar QR"');
            await this.setInstanceState(instanceId, InstanceStatus.LOGGED_OUT, {
              qr: null,
              reconnectAttempt: 0,
              lastError: 'El código QR no se escaneó a tiempo. Pulsa "Generar QR" para intentarlo de nuevo.',
              lastDisconnectedAt: new Date(),
            });
            await this.releaseLease(instanceId);
            return;
          }
        }

        await this.scheduleReconnect(instanceId, statusCode);
      }
    });

    socket.ev.on('messages.upsert', async ({ messages, type }) => {
      // `append` = pendientes que WhatsApp entrega al reconectar (ver pending-delivery.ts).
      const pending = type !== 'notify';
      let recovered = 0;
      for (const message of messages) {
        if (pending && !isPendingDelivery(message)) continue;
        const result = await this.persistIncoming(instanceId, message, socket, pending ? { pending: true } : undefined).catch((error) => {
          childLogger.error({ err: error, messageId: message.key.id }, 'failed to persist incoming message');
        });
        if (pending && result === 'inserted') recovered += 1;
      }
      if (recovered) childLogger.warn({ recovered }, 'pendientes: mensajes recuperados al reconectar');
    });

    // Cola de pendientes. Al conectar, WhatsApp avisa cuánto tiene guardado para la línea
    // (offline_preview) y lo entrega POR TANDAS: manda una tanda solo cuando el cliente la pide, y
    // al final confirma con `offline`. Baileys pide una única tanda de 100 y nunca más, así que una
    // línea con más de 100 cosas guardadas (la de "Wendy" tenía 7.629 el 2026-12-04) recibía 100
    // por conexión y se quedaba ahí para siempre: "conectada" pero sin recibir un solo mensaje
    // nuevo, porque los nuevos van al final de esa misma cola. Aquí se piden las tandas siguientes
    // hasta que WhatsApp confirma que terminó.
    const BATCH = 100;
    let pendingDone = false;
    let inBatch = 0;
    let drained = 0;
    let idleRequests = 0;
    let idleTimer: NodeJS.Timeout | undefined;
    let stuckTimer: NodeJS.Timeout | undefined;
    const stopPending = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (stuckTimer) clearTimeout(stuckTimer);
    };
    const requestBatch = () => {
      if (pendingDone || this.sockets.get(instanceId) !== socket) return;
      socket
        .sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: String(BATCH) } }] })
        .catch((error) => childLogger.warn({ err: error }, 'pendientes: no se pudo pedir la siguiente tanda'));
    };
    // Red de seguridad por si la cuenta de la tanda no cuadra con lo que manda WhatsApp: si la
    // entrega se queda quieta sin haber terminado, se pide otra tanda. Con tope, para no insistir
    // sin fin si WhatsApp no responde.
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (pendingDone) return;
      idleTimer = setTimeout(() => {
        if (pendingDone || idleRequests >= 20) return;
        idleRequests += 1;
        inBatch = 0;
        requestBatch();
        armIdle();
      }, 4_000);
      idleTimer.unref();
    };
    const onPendingStanza = (node: BinaryNode) => {
      if (pendingDone || node.attrs.offline === undefined) return;
      drained += 1;
      inBatch += 1;
      idleRequests = 0;
      if (inBatch >= BATCH) {
        inBatch = 0;
        // Un respiro entre tandas: varias líneas vaciando miles de pendientes a la vez no deben
        // acaparar el hilo del worker.
        setTimeout(requestBatch, 300).unref();
      }
      armIdle();
    };
    for (const tag of ['message', 'receipt', 'notification', 'call', 'status']) socket.ws.on(`CB:${tag}`, onPendingStanza);
    // Estados como `<status>`: Baileys no los confirma y WhatsApp corta la línea cada 50 minutos.
    // Ver status-ack.ts.
    let statusAcked = 0;
    socket.ws.on('CB:status', (node: BinaryNode) => {
      const ack = buildStatusAck(node);
      if (!ack) return;
      statusAcked += 1;
      if (statusAcked === 1) childLogger.info({ type: node.attrs.type, offline: node.attrs.offline !== undefined }, 'estados: WhatsApp entrega estados como <status>, se confirman');
      socket.sendNode(ack).catch((error) => childLogger.warn({ err: error, id: node.attrs.id }, 'estados: no se pudo confirmar un estado'));
    });
    socket.ws.on('CB:ib,,offline_preview', (node: BinaryNode) => {
      childLogger.info({ preview: getBinaryNodeChild(node, 'offline_preview')?.attrs }, 'pendientes: WhatsApp tiene mensajes guardados');
      armIdle();
      if (!stuckTimer) {
        stuckTimer = setTimeout(() => {
          if (!pendingDone && this.sockets.get(instanceId) === socket) {
            childLogger.warn({ drained }, 'pendientes: WhatsApp no terminó de entregar tras 10 min (línea posiblemente atascada)');
          }
        }, 10 * 60_000);
        stuckTimer.unref();
      }
    });
    socket.ws.on('CB:ib,,offline', (node: BinaryNode) => {
      pendingDone = true;
      stopPending();
      const count = Number(getBinaryNodeChild(node, 'offline')?.attrs.count || 0);
      if (count || drained) childLogger.info({ count, drained }, 'pendientes: entrega terminada');
    });
    socket.ev.on('connection.update', (update) => {
      if (update.connection === 'close') stopPending();
    });

    // Recuperación puntual de un hueco (ver history-backfill.ts): al volver a vincular por QR,
    // WhatsApp manda el historial reciente; solo se guardan los mensajes de la ventana
    // configurada y en chats que ya existen. Sin las variables HISTORY_BACKFILL_* no hace nada.
    socket.ev.on('messaging-history.set', async ({ messages, syncType, chunkOrder }) => {
      const manual = parseHistoryBackfillConfig(process.env);
      const auto = this.autoBackfill.get(instanceId);
      const backfill: HistoryBackfillConfig | null = backfillEnabledFor(manual, instanceId)
        ? manual
        : auto ? { instanceIds: new Set([instanceId]), ...auto } : null;
      if (!backfill) return;
      const summary = { instanceId, syncType, chunkOrder, received: messages.length, inWindow: 0, inserted: 0, skippedNoConversation: 0, alreadyExisted: 0 };
      for (const message of messages) {
        if (!message.message || message.key.remoteJid === 'status@broadcast') continue;
        if (!inBackfillWindow(backfill, message.messageTimestamp)) continue;
        summary.inWindow += 1;
        const result = await this.persistIncoming(instanceId, message, socket, { backfill: true }).catch((error) => {
          childLogger.error({ err: error, messageId: message.key.id }, 'history backfill: failed to persist message');
          return undefined;
        });
        if (result === 'inserted') summary.inserted += 1;
        else if (result === 'no-conversation') summary.skippedNoConversation += 1;
        else if (result === 'exists') summary.alreadyExisted += 1;
      }
      childLogger.info(summary, 'history backfill chunk');
    });

    // Llamadas de WhatsApp entrantes: aviso flotante en el panel (ver call-handler.ts).
    socket.ev.on('call', (events) => {
      void this.calls.handleEvents(instanceId, events);
    });

    socket.ev.on('messages.reaction', async (reactions) => {
      for (const { key, reaction } of reactions) {
        await this.persistReaction(instanceId, key, reaction).catch((error) => {
          childLogger.error({ err: error, messageId: key.id }, 'failed to persist reaction');
        });
      }
    });

    socket.ev.on('messages.update', async (updates) => {
      for (const update of updates) {
        if (!update.key.id) continue;

        // Baileys entrega las ediciones como `messages.update`, no como
        // `messages.upsert`. En este caso `key.id` es el waMessageId del mensaje
        // ORIGINAL y el contenido nuevo llega dentro de
        // `update.message.editedMessage.message`. Debe procesarse antes del filtro
        // de estados porque una edición no trae `update.status`.
        const editedContent = update.update.message?.editedMessage?.message;
        if (editedContent) {
          await this.persistEdit(instanceId, update.key.id, editedContent).catch((error) => {
            childLogger.error({ err: error, messageId: update.key.id }, 'failed to persist edited message');
          });
          continue;
        }

        if (typeof update.update.status !== 'number') continue;
        const status = this.mapBaileysStatus(update.update.status);
        if (!status) continue;
        const now = new Date();
        const data = status === MessageStatus.READ
          ? { status, readAt: now, deliveredAt: now, sentAt: now }
          : status === MessageStatus.DELIVERED
            ? { status, deliveredAt: now, sentAt: now }
            : { status, sentAt: now };
        const changed = await this.prisma.message.updateMany({
          where: { instanceId, waMessageId: update.key.id },
          data,
        });
        if (changed.count) {
          const instanceData = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId }, select: { companyId: true } });
          if (instanceData) await this.realtime.publish(instanceData.companyId, 'message.updated', { waMessageId: update.key.id, status });
        }
      }
    });

    socket.ev.on('contacts.update', async (updates) => {
      for (const update of updates) {
        if (!update.id) continue;
        await this.handleContactAvatarChange(instanceId, socket, update.id, update.imgUrl).catch((error) => {
          childLogger.warn({ err: error, waId: update.id }, 'failed to handle contact avatar change');
        });
      }
    });

    // Archivar/desarchivar un chat desde el teléfono (u otro dispositivo vinculado) llega como
    // `chats.update` con `archived`. Solo cambia el estado de chats que ya existen en el panel.
    socket.ev.on('chats.update', async (updates) => {
      for (const update of updates) {
        if (!update.id || typeof update.archived !== 'boolean') continue;
        await this.handleChatArchiveChange(instanceId, update.id, update.archived).catch((error) => {
          childLogger.warn({ err: error, waId: update.id }, 'failed to handle chat archive change');
        });
      }
    });

    // WhatsApp never routes a group's photo change through `contacts.update` — groups get
    // their own `groups.update` event instead, and unlike contacts.update it doesn't say
    // which field changed (subject, description, settings or photo), so just re-fetch the
    // photo unconditionally. Without this listener a group's avatar can only ever be set
    // once (on its first message or the reconnect backfill) and never refreshes again.
    socket.ev.on('groups.update', async (updates) => {
      for (const update of updates) {
        if (!update.id) continue;
        await this.handleGroupAvatarChange(instanceId, socket, update.id).catch((error) => {
          childLogger.warn({ err: error, waId: update.id }, 'failed to handle group avatar change');
        });
      }
    });
  }

  async disconnect(instanceId: string) {
    this.manualStops.add(instanceId);
    this.clearReconnectTimer(instanceId);
    this.clearLeaseRetry(instanceId);
    const socket = this.sockets.get(instanceId);
    this.sockets.delete(instanceId);
    if (socket) socket.end(new Error('manual disconnect'));
    await this.setInstanceState(instanceId, InstanceStatus.DISCONNECTED, { qr: null, lastDisconnectedAt: new Date() });
    await this.releaseLease(instanceId);
  }

  async logout(instanceId: string) {
    this.manualStops.add(instanceId);
    this.clearReconnectTimer(instanceId);
    this.clearLeaseRetry(instanceId);
    const socket = this.sockets.get(instanceId);
    this.sockets.delete(instanceId);
    try {
      if (socket) await socket.logout();
    } catch (error) {
      this.logger.warn({ err: error, instanceId }, 'logout returned an error; local auth will still be cleared');
    }
    this.logger.warn({ instanceId }, 'manual logout: clearing stored credentials');
    const auth = await usePrismaAuthState(this.prisma, instanceId);
    await auth.clear();
    await this.setInstanceState(instanceId, InstanceStatus.LOGGED_OUT, {
      qr: null,
      phoneNumber: null,
      displayName: null,
      reconnectAttempt: 0,
      lastDisconnectedAt: new Date(),
      lastError: null,
    });
    await this.releaseLease(instanceId);
  }

  // Apagado del worker (deploy/reinicio). Solo cierra los sockets: NO es logout, las credenciales
  // quedan guardadas y al arrancar de nuevo cada línea reconecta sin QR. Los leases se liberan en
  // paralelo y con tope de tiempo para que una línea trabada no retrase al resto; luego se da un
  // momento a que terminen de guardarse las claves y estados que los cierres disparan.
  // Rechazo pedido por un agente desde el aviso flotante del panel (comando `reject-call`).
  rejectCall(instanceId: string, callId: string, rejectedByName: string | null) {
    return this.calls.reject(instanceId, callId, rejectedByName);
  }

  // Solo para probar en local sin llamar de verdad (comando `simulate-call`).
  simulateCall(instanceId: string, opts: Parameters<CallHandler['simulate']>[1]) {
    if (process.env.ALLOW_CALL_SIMULATION !== '1') {
      this.logger.warn({ instanceId }, 'simulate-call ignorado: ALLOW_CALL_SIMULATION no está en 1');
      return;
    }
    return this.calls.simulate(instanceId, opts);
  }

  async close() {
    const ids = [...this.sockets.keys()];
    for (const instanceId of ids) {
      this.manualStops.add(instanceId);
      this.sockets.get(instanceId)?.end(new Error('worker shutdown'));
    }
    const withTimeout = (work: Promise<unknown>, ms: number) =>
      Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms).unref())]);
    const results = await Promise.allSettled(ids.map((id) => withTimeout(this.releaseLease(id), 5_000)));
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed) this.logger.warn({ failed, total: ids.length }, 'some leases could not be released on shutdown');
    await new Promise((resolve) => setTimeout(resolve, 2_000).unref());
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    for (const timer of this.leaseRetryTimers.values()) clearTimeout(timer);
    this.leaseRetryTimers.clear();
    for (const timer of this.leaseTimers.values()) clearInterval(timer);
    clearInterval(this.avatarRefreshTimer);
    clearInterval(this.mediaRecoveryTimer);
    this.reconnectTimers.clear();
    this.leaseTimers.clear();
    await this.redis.quit();
  }

  // `backfill`: recuperación de historial (ver history-backfill.ts). Guarda el mensaje con su
  // hora real y nada más: sin no leídos, prospecto, bot, anuncio ni aviso en tiempo real, y
  // solo en conversaciones que ya existen (no crea chats ni contactos nuevos).
  // Con caché de 5 min: se consulta por cada mensaje entrante.
  private readonly sendOnlyCache = new Map<string, { value: boolean; at: number }>();
  private async isSendOnly(instanceId: string) {
    const cached = this.sendOnlyCache.get(instanceId);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.value;
    const row = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId }, select: { company: { select: { sendOnly: true } } } });
    const value = row?.company.sendOnly ?? false;
    this.sendOnlyCache.set(instanceId, { value, at: Date.now() });
    return value;
  }

  private async persistIncoming(
    instanceId: string,
    message: WAMessage,
    socket: WASocket,
    opts?: { backfill?: boolean; pending?: boolean },
  ): Promise<'inserted' | 'exists' | 'no-conversation' | undefined> {
    if (!message.key.remoteJid || !message.key.id || !message.message) return;
    // `fromMe` en un `notify` = lo escribió alguien desde el teléfono de la línea (u otro
    // dispositivo vinculado). Antes se descartaba y el panel no mostraba esos mensajes. Lo que
    // envía el propio panel sale por el socket como `append`, no `notify`, y además se filtra
    // abajo por waMessageId. Estos mensajes se guardan como OUTBOUND, sin sumar no leídos, sin
    // crear prospecto y sin disparar bot ni automatizaciones.
    const fromMe = !!message.key.fromMe;

    // Edicion de un mensaje ya enviado. WhatsApp la entrega envuelta como
    // editedMessage.message.protocolMessage con type MESSAGE_EDIT, y trae DOS cosas: la
    // key del mensaje original (a que se edito) y editedMessage con el proto.IMessage
    // completo del texto nuevo. Tiene que resolverse ANTES del guard de abajo, porque a
    // este nivel es un protocolMessage normal y corriente y se descartaria en silencio
    // -- lo que hoy hace: el agente sigue viendo el texto viejo sin saber que cambio.
    const edit = message.message.editedMessage?.message?.protocolMessage;
    if (edit?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT && edit.key?.id && edit.editedMessage) {
      await this.persistEdit(instanceId, edit.key.id, edit.editedMessage);
      return;
    }

    // Edicion CIFRADA: es como la mandan los WhatsApp recientes, y Baileys no la descifra
    // (no hay una sola referencia a secretEncryptedMessage en su lib/), asi que nunca llega
    // a `messages.update`. Se procesa aqui y se corta siempre: aunque no se pueda
    // descifrar, no hay nada mas que mostrar, y seguir de largo la guardaria como UNKNOWN.
    const cifrada = message.message.secretEncryptedMessage;
    if (cifrada) {
      if (cifrada.secretEncType === proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT) {
        await this.persistSecretEdit(instanceId, message, cifrada).catch((error) => {
          this.logger.error({ err: error, instanceId, waMessageId: cifrada.targetMessageKey?.id }, 'failed to process encrypted edit');
        });
      }
      return;
    }

    // Reactions and protocol envelopes (revokes, app-state sync notices) ride the
    // same `messages.upsert` stream as real messages. Reactions are already handled by the
    // dedicated `messages.reaction` event above (see persistReaction); neither carries real
    // chat content, so without this guard they fell through `extractMessage` to
    // MessageType.UNKNOWN and showed up as an empty "UNKNOWN" bubble in the chat.
    if (message.message.reactionMessage || message.message.protocolMessage) return;

    // De lista negra a lista blanca. WhatsApp estrena sobres de protocolo cada pocos meses
    // -- senderKeyDistributionMessage (reparto de claves de un grupo), messageContextInfo
    // suelto (sincronizacion de dispositivos), secretEncryptedMessage (payload cifrado que
    // apunta a otro mensaje) -- y cada uno se colaba como una burbuja vacia "UNKNOWN".
    // Enumerarlos uno a uno es una carrera perdida, asi que se descarta todo lo que
    // extractMessage no sepa renderizar: por definicion no hay nada que mostrar.
    //
    // Va ANTES de cualquier escritura a proposito. Hasta ahora extractMessage no se
    // llamaba hasta despues de crear el contacto, la conversacion y el lead, y de sumar
    // al contador de no leidos, asi que estos sobres dejaban rastro aunque su burbuja
    // estuviera vacia.
    //
    // Se registra el sobre para poder anadir soporte si algun dia resulta que si traia
    // contenido de verdad.
    const content = extractMessage(message);
    if (content.type === MessageType.UNKNOWN) {
      this.logger.warn(
        { instanceId, waMessageId: message.key.id, sobre: Object.keys(message.message) },
        'mensaje sin contenido renderizable, descartado',
      );
      return;
    }
    const remoteJid = message.key.remoteJid;
    if (remoteJid === 'status@broadcast') return;
    // Empresa "solo envío" (Company.sendOnly): sus líneas solo mandan por API, así que no se
    // guarda nada de lo que llega (ni contacto, ni chat, ni se descarga el archivo).
    if (await this.isSendOnly(instanceId)) return;

    // Baileys can re-emit the same message after a reconnect/history sync.
    // Check idempotency before incrementing unread counters or publishing realtime events.
    const alreadyStored = await this.prisma.message.findUnique({
      where: { instanceId_waMessageId: { instanceId, waMessageId: message.key.id } },
      select: { id: true },
    });
    if (alreadyStored) return 'exists';
    const sentAtMs = Number(message.messageTimestamp || 0) * 1000;
    if (!opts?.backfill && fromMe && Date.now() - sentAtMs < 60_000) {
      // Solo para mensajes recientes (los atrasados de una reconexión no pueden ser un envío
      // en curso, y esperar por cada uno frenaría la cola de entrantes).
      // Por si es el eco de un envío del panel que el outbound-worker aún no terminó de guardar
      // con su waMessageId: se espera un momento y se vuelve a revisar antes de crear nada.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const savedMeanwhile = await this.prisma.message.findUnique({
        where: { instanceId_waMessageId: { instanceId, waMessageId: message.key.id } },
        select: { id: true },
      });
      if (savedMeanwhile) return;
    }

    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId } });
    if (!instance) return;

    const isGroup = remoteJid.endsWith('@g.us');

    // For a group, `remoteJid` is the group's own JID and the conversation's "contact"
    // is the group itself; `message.pushName` here belongs to whoever sent this specific
    // message, not the group, so it must never be written onto the group's Contact row.
    let groupSubject: string | undefined;
    if (isGroup) {
      const existingGroup = await this.prisma.contact.findUnique({
        where: { companyId_waId: { companyId: instance.companyId, waId: remoteJid } },
        select: { name: true },
      });
      if (!existingGroup?.name) {
        try {
          const metadata = await socket.groupMetadata(remoteJid);
          groupSubject = metadata.subject;
        } catch (error) {
          this.logger.warn({ err: error, remoteJid }, 'failed to fetch group metadata');
        }
      }
    }

    // WhatsApp's privacy rollout can route 1:1 chats through an opaque `@lid`
    // remoteJid instead of the phone-number JID, and can alternate between the
    // two for the same real contact from one message to the next. Baileys
    // reports the phone-number JID in `key.remoteJidAlt` for those messages.
    // Always defaulting to one form over the other forks a fresh duplicate the
    // moment a contact who was only ever recorded under the other form messages
    // again — so look up whichever JID this contact already exists under and
    // keep using that; only a genuinely new contact defaults to the phone JID.
    //
    // A `@lid` JID can also carry a ":device" suffix (a message routed through a
    // linked companion device) — same shape as phone JIDs, whose ":device" suffix
    // jidToPhone already strips, but nothing stripped it for @lid. A message that
    // came in via a secondary device forked a brand-new, empty ("189224129151210:22")
    // contact instead of reusing the company's existing one — collapse both forms
    // to the same identity before anything below looks it up or creates it.
    // The suffix has to come off BOTH forms, not just @lid: the phone JID carries it
    // too, and `remoteJidAlt` is used raw in the lookup below — a stored
    // "51923096887@s.whatsapp.net" never matches an incoming
    // "51923096887:22@s.whatsapp.net", so the lookup missed and forked a duplicate
    // while `phone` still came out right, because jidToPhone does strip it.
    const stripDevice = (jid: string) => {
      const [user, server] = jid.split('@');
      return server ? `${user.split(':')[0]}@${server}` : jid;
    };
    const lidJid = !isGroup ? stripDevice(remoteJid) : remoteJid;
    let altPhoneJid: string | null = null;
    let identityJid = lidJid;
    if (!isGroup) {
      // remoteJidAlt puede traer la forma de teléfono O la @lid (cuando el mensaje llega por el
      // número). Antes solo se usaba la de teléfono, y si el mensaje traía una sola forma no se
      // encontraba el contacto guardado con la otra: se creaba un duplicado en la misma línea.
      // La forma que falte se completa con la equivalencia que Baileys ya guardó (lid-mapping);
      // si esa consulta falla se sigue con lo que trajo el mensaje, como antes.
      const sent = [lidJid, ...(message.key.remoteJidAlt ? [stripDevice(message.key.remoteJidAlt)] : [])];
      const pair = await completeLidPair(this.prisma, instance.companyId, sent).catch((error) => {
        this.logger.warn({ err: error, instanceId, remoteJid }, 'failed to resolve lid mapping');
        return { lidJid: sent.find((jid) => jid.endsWith('@lid')) ?? null, phoneJid: sent.find((jid) => jidToPhone(jid)) ?? null };
      });
      altPhoneJid = pair.phoneJid;
      // Reconcile in BOTH directions. The phone fallback catches the case where neither
      // JID matches but the same real number is already on file — excluding @broadcast
      // rows, which legitimately share a phone with a contact.
      const knownJids = [...new Set([lidJid, ...(pair.lidJid ? [pair.lidJid] : []), ...(pair.phoneJid ? [pair.phoneJid] : [])])];
      const phoneHint = pair.phoneJid ? jidToPhone(pair.phoneJid) : null;
      const existing = await this.prisma.contact.findFirst({
        where: {
          companyId: instance.companyId,
          OR: [
            { waId: { in: knownJids } },
            ...(phoneHint ? [{ phone: phoneHint, waId: { not: { endsWith: '@broadcast' } } }] : []),
          ],
        },
        // Oldest wins: that's the row carrying the conversation history.
        orderBy: { createdAt: 'asc' },
        select: { waId: true },
      });
      identityJid = existing?.waId || altPhoneJid || lidJid;
    }
    // Un contacto guardado como @lid también se queda con su número: así lo encuentran el
    // "nuevo chat" del panel y la API, que buscan por teléfono.
    const phone = jidToPhone(identityJid) || (altPhoneJid ? jidToPhone(altPhoneJid) : null);
    if (opts?.backfill) {
      // Solo chats que ya existen: si no hay contacto o conversación, se omite sin crear nada.
      const known = await this.prisma.contact.findUnique({
        where: { companyId_waId: { companyId: instance.companyId, waId: identityJid } },
        select: { id: true },
      });
      const knownConversation = known
        ? await this.prisma.conversation.findUnique({ where: { instanceId_contactId: { instanceId, contactId: known.id } }, select: { id: true } })
        : null;
      if (!knownConversation) return 'no-conversation';
    }
    const contact = await this.prisma.contact.upsert({
      where: { companyId_waId: { companyId: instance.companyId, waId: identityJid } },
      update: isGroup
        ? { lastSeenAt: new Date(), ...(groupSubject ? { name: groupSubject, pushName: groupSubject } : {}) }
        : fromMe
          ? { phone: phone || undefined }
          : { phone: phone || undefined, pushName: message.pushName || undefined, lastSeenAt: new Date() },
      create: isGroup
        ? { companyId: instance.companyId, waId: identityJid, name: groupSubject || null, pushName: groupSubject || null, lastSeenAt: new Date() }
        : fromMe
          // `message.pushName` es el nombre de la propia línea, no del contacto.
          ? { companyId: instance.companyId, waId: identityJid, phone }
          : { companyId: instance.companyId, waId: identityJid, phone, pushName: message.pushName || null, name: message.pushName || null, lastSeenAt: new Date() },
    });
    this.refreshAvatar(instance.companyId, socket, contact.id, remoteJid, contact.avatarUrl);

    // In a group, `key.participant` is the actual sender — track them as their own
    // Contact so the UI can show who wrote each message, distinct from the group itself.
    let authorContactId: string | undefined;
    if (isGroup && message.key.participant && !fromMe) {
      const participantJid = message.key.participant;
      let participantPhone = jidToPhone(participantJid) || (message.key.participantAlt ? jidToPhone(message.key.participantAlt) : null);
      // Si escribió como @lid sin número, se completa con la equivalencia guardada: así el panel
      // puede abrir su chat individual al hacer clic en su nombre dentro del grupo.
      if (!participantPhone) {
        const pair = await completeLidPair(this.prisma, instance.companyId, [stripDevice(participantJid)]).catch(() => null);
        participantPhone = pair?.phoneJid ? jidToPhone(pair.phoneJid) : null;
      }
      const author = await this.prisma.contact.upsert({
        where: { companyId_waId: { companyId: instance.companyId, waId: participantJid } },
        update: { phone: participantPhone || undefined, pushName: message.pushName || undefined, lastSeenAt: new Date() },
        create: { companyId: instance.companyId, waId: participantJid, phone: participantPhone, pushName: message.pushName || null, name: message.pushName || null, lastSeenAt: new Date() },
      });
      authorContactId = author.id;
      this.refreshAvatar(instance.companyId, socket, author.id, participantJid, author.avatarUrl);
    }

    // `upsert` can't tell us whether this was a brand-new conversation — and only a truly
    // new one (a real prospect's first message) should spawn a Lead in the CRM inbox below.
    const existingConversation = await this.prisma.conversation.findUnique({
      where: { instanceId_contactId: { instanceId, contactId: contact.id } },
      select: { id: true },
    });
    // Departamento y agente predeterminados de la empresa (si hay alguno marcado) — así una
    // conversación nueva no queda "Sin asignar" hasta que alguien la revise manualmente. El
    // agente sigue la misma regla que TeamService.computeEffectiveDefaultAgentId: uno marcado
    // explícitamente en /team, o si la empresa solo tiene un agente activo, ese mismo. Se
    // replica aquí porque el worker no comparte el módulo team de la API.
    let defaultDepartment: { id: string } | null = null;
    let defaultAgentId: string | undefined;
    if (!existingConversation) {
      [defaultDepartment, defaultAgentId] = await Promise.all([
        this.prisma.department.findFirst({ where: { companyId: instance.companyId, isDefault: true, active: true }, select: { id: true } }),
        this.prisma.user
          .findMany({ where: { companyId: instance.companyId, active: true, role: { not: UserRole.SUPERADMIN } }, select: { id: true, isDefaultAgent: true } })
          .then((agents) => agents.find((agent) => agent.isDefaultAgent)?.id ?? (agents.length === 1 ? agents[0].id : undefined)),
      ]);
    }

    const backfillTs = new Date(sentAtMs);
    // Pendiente que llega con retraso: hora real y sin respuestas automáticas.
    const late = !!opts?.pending && isLate(sentAtMs, Date.now());
    if (opts?.backfill && !existingConversation) return 'no-conversation';
    const conversation = opts?.backfill && existingConversation
      ? // Mensaje viejo: lastMessageAt solo avanza si este es más reciente; no suma no leídos.
        await this.prisma.conversation
          .updateMany({ where: { id: existingConversation.id, lastMessageAt: { lt: backfillTs } }, data: { lastMessageAt: backfillTs } })
          .then(() => this.prisma.conversation.findUniqueOrThrow({ where: { id: existingConversation.id } }))
      : existingConversation
      ? await this.prisma.conversation.update({
          where: { id: existingConversation.id },
          // Como WhatsApp con "Mantener los chats archivados": un mensaje nuevo NO desarchiva el
          // chat; solo se desarchiva a mano desde el panel.
          data: { lastMessageAt: new Date(), ...(fromMe ? {} : { unreadCount: { increment: 1 } }) },
        })
      : await this.prisma.conversation.create({
          data: {
            companyId: instance.companyId,
            instanceId,
            contactId: contact.id,
            unreadCount: fromMe ? 0 : 1,
            lastMessageAt: new Date(),
            departmentId: defaultDepartment?.id,
            assignedUserId: defaultAgentId,
          },
        });

    // Cliente nuevo escribiendo por primera vez = prospecto entrante. Los grupos no son
    // prospectos de venta, así que se excluyen. Si la empresa tiene un departamento y/o agente
    // predeterminado ya quedaron asignados arriba; si no, un agente lo asigna al revisar la
    // conversación (ver ConversationsService.update, que además hereda el departamento del
    // agente asignado hacia la propia conversación).
    if (!existingConversation && !isGroup && !fromMe) {
      const lead = await this.prisma.lead.create({
        data: {
          companyId: instance.companyId,
          title: contact.name || contact.pushName || contact.phone || 'Prospecto de WhatsApp',
          personName: contact.name || contact.pushName || undefined,
          personPhone: contact.phone || undefined,
          assignedUserId: defaultAgentId,
          channel: 'whatsapp',
          contactId: contact.id,
          conversationId: conversation.id,
          departmentId: defaultDepartment?.id,
        },
      });
      await this.realtime.publish(instance.companyId, 'lead.created', lead);
    }

    // The contact replied to one of our messages from their phone — resolve WhatsApp's
    // `stanzaId` back to our own Message row so the panel shows the same quote WhatsApp does.
    // Nothing to resolve for a reply to a message this instance has never seen (e.g. the
    // history predates this deployment), so it's left unquoted rather than failing the whole
    // inbound message.
    // Mensaje que llega de un anuncio: se registra para poder verificar el origen en producción.
    // Además queda como origen del chat (Conversation.ad*), que es lo que agrupa el dashboard.
    const ad = content.metadata?.ad as AdContext | undefined;
    if (ad && !opts?.backfill) {
      this.logger.info({ instanceId, waMessageId: message.key.id, ad }, 'mensaje con origen de anuncio');
      if (ad.sourceType === 'ad' || ad.sourceUrl) {
        await this.prisma.conversation.update({
          where: { id: conversation.id },
          data: { adSourceUrl: ad.sourceUrl ?? null, adSourceId: ad.sourceId ?? null, adTitle: ad.title?.slice(0, 200) ?? null, adAt: new Date() },
        });
      }
    }

    let quotedMessageId: string | undefined;
    if (content.quotedStanzaId) {
      const quoted = await this.prisma.message.findUnique({
        where: { instanceId_waMessageId: { instanceId, waMessageId: content.quotedStanzaId } },
        select: { id: true },
      });
      quotedMessageId = quoted?.id;
    }

    let mediaUrl: string | undefined;
    let mediaFailure: MediaFailureMeta | undefined;
    const downloadableTypes: MessageType[] = [MessageType.IMAGE, MessageType.VIDEO, MessageType.AUDIO, MessageType.DOCUMENT, MessageType.STICKER];
    if (downloadableTypes.includes(content.type)) {
      // WhatsApp declara fileLength ANTES de descargar (ver message-utils.ts#extractMessage),
      // asi que un archivo por encima del limite ni se descarga ni se sube a MinIO — es lo
      // que evita que un .rar/.mp4 pesado enviado por un contacto vuelva a llenar el disco
      // del servidor (ver la purga del 2026-09-11 y SystemSettingsService). El mensaje se
      // guarda igual, sin mediaUrl: el panel ya maneja ese caso como "archivo no disponible"
      // (mismo camino que un adjunto purgado por antiguedad).
      const settings = await this.prisma.systemSettings.upsert({
        where: { id: 1 },
        update: {},
        create: { id: 1 },
        select: { maxMediaSizeBytes: true },
      });
      if (content.fileSize && content.fileSize > settings.maxMediaSizeBytes) {
        this.logger.warn(
          { messageId: message.key.id, fileSize: content.fileSize, maxAllowed: settings.maxMediaSizeBytes },
          'inbound media excede el tamaño máximo configurado, no se descarga',
        );
      } else {
        try {
          const buffer = await this.downloadMedia(message, socket);
          const uploaded = await uploadBuffer(buffer, content.mimeType || 'application/octet-stream', extensionFromMime(content.mimeType));
          mediaUrl = uploaded.internalUrl;
        } catch (error) {
          // Queda registrado EN el mensaje (los logs se pierden en cada deploy) y programado
          // para reintentarse solo (recoverPendingMedia) o con "Reintentar descarga".
          mediaFailure = failureMeta(error, 0);
          this.logger.warn({ error: mediaFailure.mediaError, messageId: message.key.id, instanceId }, 'failed to download inbound media');
        }
      }
    }

    const created = await this.prisma.message.upsert({
      where: { instanceId_waMessageId: { instanceId, waMessageId: message.key.id } },
      update: {},
      create: {
        companyId: instance.companyId,
        conversationId: conversation.id,
        instanceId,
        contactId: contact.id,
        authorContactId,
        waMessageId: message.key.id,
        direction: fromMe ? MessageDirection.OUTBOUND : MessageDirection.INBOUND,
        type: content.type,
        status: fromMe ? MessageStatus.SENT : MessageStatus.RECEIVED,
        ...(opts?.backfill ? { sentAt: backfillTs, createdAt: backfillTs } : late ? { createdAt: backfillTs, ...(fromMe ? { sentAt: backfillTs } : {}) } : fromMe ? { sentAt: new Date() } : {}),
        body: content.body,
        caption: content.caption,
        fileName: content.fileName,
        fileSize: content.fileSize,
        mimeType: content.mimeType,
        mediaUrl,
        // `rawContent` is the same proto payload the outbound worker keeps after sending
        // (see OutboundWorker) — storing it for inbound messages too means any message,
        // in either direction, can later be used as a `quoted` target for "Responder".
        metadata: {
          remoteJid,
          timestamp: String(message.messageTimestamp || ''),
          rawContent: JSON.stringify(message.message, BufferJSON.replacer),
          ...content.metadata,
          ...(mediaFailure ?? {}),
          ...(fromMe ? { sentFromPhone: true } : {}),
        },
        quotedMessageId,
      },
      include: {
        author: { select: { id: true, name: true, pushName: true } },
        quotedMessage: { select: { id: true, type: true, body: true, caption: true, fileName: true, direction: true, author: { select: { id: true, name: true, pushName: true } } } },
      },
    });
    if (opts?.backfill) return 'inserted';

    const realtimeConversation = await this.prisma.conversation.findUnique({
      where: { id: conversation.id },
      include: {
        contact: { select: { id: true, name: true, pushName: true, phone: true, waId: true, avatarUrl: true } },
        assignedUser: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        instance: { select: { id: true, name: true, slug: true, status: true } },
      },
    });

    await this.realtime.publish(instance.companyId, 'message.created', {
      message: created,
      conversation: realtimeConversation ? { ...realtimeConversation, messages: [created] } : { ...conversation, contact, messages: [created] },
    }, realtimeConversation?.departmentId ?? conversation.departmentId);

    // Un nodo "Auto Off" marca `botDisabledUntil` en el futuro — mientras dure, se suprimen
    // TANTO las automatizaciones por keyword COMO la respuesta libre de IA para este contacto,
    // sin tocar el flujo que ya está en curso (ese sigue avanzando normalmente; esto solo evita
    // que un NUEVO mensaje entrante dispare algo automático).
    const botDisabled = !!conversation.botDisabledUntil && conversation.botDisabledUntil > new Date();

    // Una automatización con keyword coincidente gana sobre la IA genérica — si disparó un
    // flujo, no tiene sentido además contestar con una respuesta libre de IA para el mismo
    // mensaje entrante.
    if (!botDisabled && !fromMe && !late) {
      maybeRunFlow(this.prisma, this.outboundQueue, this.realtime, this.logger, conversation.id)
        .then((triggered) => {
          if (!triggered) return maybeReplyWithAi(this.prisma, this.outboundQueue, this.realtime, this.logger, conversation.id);
        })
        .catch((error) => {
          this.logger.warn({ err: error, conversationId: conversation.id }, 'Automation/AI auto-reply failed');
        });
    }
    return 'inserted';
  }

  // Descarga de un adjunto. Los canales (@newsletter) mandan la multimedia SIN cifrar y sin
  // mediaKey: Baileys siempre intenta descifrar, así que se bajan directo. El resto, con
  // reintentos de red y "reupload" desde el celular si el enlace de WhatsApp ya venció.
  private async downloadMedia(message: WAMessage, socket: WASocket): Promise<Buffer> {
    const node = mediaNode(message.message);
    if (node && !hasMediaKey(node) && isNewsletterJid(message.key.remoteJid)) {
      return downloadMediaWithRetry(() => downloadPlainMedia(node));
    }
    return downloadMediaWithRetry(() =>
      downloadMediaMessage(message, 'buffer', {}, {
        logger: this.logger as never,
        reuploadRequest: socket.updateMediaMessage,
      }),
    );
  }

  // Reintento periódico de los adjuntos que fallaron al llegar (metadata.mediaError) y cuyo
  // próximo intento ya venció: 2 min, 10 min, 30 min, 2 h y 6 h. Solo líneas conectadas en
  // este worker (hace falta el socket para pedir el reupload al celular). Los marcados por el
  // script de rescate de mensajes viejos entran por el mismo camino.
  private async recoverPendingMedia() {
    if (this.mediaRecoveryRunning || this.sockets.size === 0) return;
    this.mediaRecoveryRunning = true;
    try {
      const instanceIds = [...this.sockets.keys()];
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT m.id FROM "Message" m
        WHERE m."instanceId" = ANY(${instanceIds}::text[])
          AND m."mediaUrl" IS NULL AND m.deleted = false
          AND m.type IN ('IMAGE','VIDEO','AUDIO','DOCUMENT','STICKER')
          AND m."createdAt" > now() - make_interval(days => ${MEDIA_RECOVERY_WINDOW_DAYS}::int)
          AND m.metadata ? 'mediaError' AND m.metadata ? 'rawContent'
          AND m.metadata->>'mediaRetryAt' IS NOT NULL
          AND (m.metadata->>'mediaRetryAt')::timestamptz <= now()
        ORDER BY m."createdAt" DESC
        LIMIT ${MEDIA_RECOVERY_BATCH}`;
      let recovered = 0;
      for (const row of rows) {
        if (await this.recoverMedia(row.id, false).catch(() => false)) recovered += 1;
      }
      if (rows.length) this.logger.info({ tried: rows.length, recovered }, 'media recovery tick');
    } finally {
      this.mediaRecoveryRunning = false;
    }
  }

  // Botón "Reintentar descarga" del panel (comando retry-media): sin esperar al próximo turno.
  async retryMedia(messageId: string) {
    return this.recoverMedia(messageId, true).catch((error) => {
      this.logger.warn({ err: error, messageId }, 'manual media retry failed');
      return false;
    });
  }

  // Vuelve a armar el mensaje de WhatsApp desde metadata.rawContent, lo descarga, lo sube a
  // MinIO y avisa al panel (message.updated) para que la imagen aparezca sola. Si falla,
  // guarda el motivo y programa el siguiente intento.
  private async recoverMedia(messageId: string, manual: boolean): Promise<boolean> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        id: true, instanceId: true, companyId: true, conversationId: true, waMessageId: true, direction: true, mimeType: true, mediaUrl: true, metadata: true,
        author: { select: { waId: true } },
        conversation: { select: { departmentId: true } },
      },
    });
    if (!message || message.mediaUrl) return false;
    const metadata = (message.metadata ?? {}) as Record<string, unknown> & { rawContent?: string; remoteJid?: string; mediaRetries?: number };
    const publish = (payload: unknown) => this.realtime.publish(message.companyId, 'message.updated', payload, message.conversation.departmentId ?? null);

    const socket = this.sockets.get(message.instanceId);
    const fail = async (error: unknown) => {
      const failure = failureMeta(error, Number(metadata.mediaRetries ?? 0));
      const updated = await this.prisma.message.update({ where: { id: message.id }, data: { metadata: { ...metadata, ...failure } } });
      await publish({ id: updated.id, metadata: updated.metadata });
      return false;
    };
    if (!socket) return manual ? fail(new Error('la línea no está conectada')) : false;
    if (!metadata.rawContent || !metadata.remoteJid) return fail(new Error('el mensaje no guardó los datos para volver a descargarlo'));

    const isGroup = metadata.remoteJid.endsWith('@g.us');
    const waMessage: WAMessage = {
      key: {
        remoteJid: metadata.remoteJid,
        id: message.waMessageId,
        fromMe: message.direction === MessageDirection.OUTBOUND,
        ...(isGroup && message.author?.waId ? { participant: message.author.waId } : {}),
      },
      message: JSON.parse(metadata.rawContent, BufferJSON.reviver) as proto.IMessage,
    };
    try {
      const buffer = await this.downloadMedia(waMessage, socket);
      const uploaded = await uploadBuffer(buffer, message.mimeType || 'application/octet-stream', extensionFromMime(message.mimeType || undefined));
      const { mediaError: _e, mediaRetryAt: _r, ...rest } = metadata;
      const updated = await this.prisma.message.update({
        where: { id: message.id },
        data: { mediaUrl: uploaded.internalUrl, metadata: { ...rest, mediaRecoveredAt: new Date().toISOString() } as object },
        include: { author: { select: { id: true, name: true, pushName: true } } },
      });
      await publish(updated);
      this.logger.info({ messageId: message.id, manual, retries: metadata.mediaRetries ?? 0 }, 'adjunto recuperado');
      return true;
    } catch (error) {
      return fail(error);
    }
  }

  // Descifra una edicion `secretEncryptedMessage` y la aplica con persistEdit. La clave
  // sale del `messageSecret` del mensaje ORIGINAL, que se guarda dentro de
  // metadata.rawContent al recibirlo -- si ese mensaje es anterior a que se guardara, o
  // WhatsApp no lo mando con secreto, no hay forma de descifrar y solo se registra.
  //
  // Cada rama de fallo deja un log con QUE faltaba (sin material criptografico): asi un
  // fallo en produccion dice por si mismo si fue el mensaje, el secreto o los JID.
  private async persistSecretEdit(instanceId: string, message: WAMessage, cifrada: proto.Message.ISecretEncryptedMessage) {
    const idOriginal = cifrada.targetMessageKey?.id;
    if (!idOriginal || !cifrada.encPayload || !cifrada.encIv) {
      this.logger.warn({ instanceId, idOriginal, tienePayload: !!cifrada.encPayload, tieneIv: !!cifrada.encIv }, 'edicion cifrada incompleta, ignorada');
      return;
    }

    const original = await this.prisma.message.findUnique({
      where: { instanceId_waMessageId: { instanceId, waMessageId: idOriginal } },
    });
    if (!original) {
      this.logger.warn({ instanceId, waMessageId: idOriginal }, 'edicion cifrada de un mensaje que no esta en la base, ignorada');
      return;
    }

    let secreto: Buffer | null = null;
    try {
      const raw = (original.metadata as { rawContent?: string } | null)?.rawContent;
      const parsed = raw ? (JSON.parse(raw) as { messageContextInfo?: { messageSecret?: unknown } }) : null;
      secreto = aBuffer(parsed?.messageContextInfo?.messageSecret);
    } catch {
      secreto = null;
    }
    if (!secreto) {
      this.logger.warn({ instanceId, waMessageId: idOriginal, tieneRawContent: !!(original.metadata as { rawContent?: string } | null)?.rawContent }, 'edicion cifrada: el mensaje original no guardo su messageSecret, no se puede descifrar');
      return;
    }

    // Todas las formas de JID que la conversacion permite. WhatsApp derivo la clave con una
    // de ellas (@lid o telefono, con o sin sufijo de dispositivo) y desde aqui no se sabe
    // cual; el tag de GCM garantiza que solo la correcta puede descifrar.
    const contacto = await this.prisma.contact.findUnique({ where: { id: original.contactId }, select: { waId: true, phone: true } });
    const emisores = [
      ...new Set(
        [
          message.key.participant,
          message.key.participantAlt,
          message.key.remoteJid?.endsWith('@g.us') ? null : message.key.remoteJid,
          message.key.remoteJidAlt,
          cifrada.targetMessageKey?.participant,
          cifrada.targetMessageKey?.remoteJid?.endsWith('@g.us') ? null : cifrada.targetMessageKey?.remoteJid,
          contacto?.waId,
          contacto?.phone ? `${contacto.phone}@s.whatsapp.net` : null,
        ]
          .map(sinDispositivo)
          .filter((jid): jid is string => !!jid),
      ),
    ];

    const resultado = descifrarEdicion({
      encPayload: cifrada.encPayload,
      encIv: cifrada.encIv,
      secreto,
      idOriginal,
      emisoresOriginal: emisores,
      emisoresEdicion: emisores,
    });
    if (!resultado) {
      this.logger.warn({ instanceId, waMessageId: idOriginal, candidatos: emisores.length, largoPayload: cifrada.encPayload.length }, 'edicion cifrada: ninguna combinacion de clave la descifro');
      return;
    }

    // Lo descifrado no es el mensaje nuevo a secas: WhatsApp lo manda envuelto en un
    // protocolMessage MESSAGE_EDIT, y el texto nuevo esta en su `editedMessage`. Se
    // comprobo con una edicion real; sin desenvolverlo extractMessage solo veria un
    // protocolMessage y lo daria por irreconocible.
    const descifrado = proto.Message.decode(resultado.plano);
    const envuelto = descifrado.protocolMessage?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
      ? descifrado.protocolMessage.editedMessage
      : null;
    const contenido = envuelto ?? descifrado;
    // Si el texto descifrado no es algo que extractMessage sepa leer, NO se marca como
    // editado: se mostraria el lapiz sin que el texto haya cambiado.
    if (extractMessage({ key: {}, message: contenido } as WAMessage).type === MessageType.UNKNOWN) {
      this.logger.warn({ instanceId, waMessageId: idOriginal, etiqueta: resultado.etiqueta, claves: Object.keys(contenido) }, 'edicion cifrada descifrada pero su contenido no es reconocible');
      return;
    }
    this.logger.info({ instanceId, waMessageId: idOriginal, etiqueta: resultado.etiqueta }, 'edicion cifrada descifrada');
    await this.persistEdit(instanceId, idOriginal, contenido);
  }

  // Persiste la edicion de un mensaje ya guardado. `waMessageId` es el id del mensaje
  // ORIGINAL (viene en protocolMessage.key.id); `editedContent` es el proto.IMessage
  // completo con el texto nuevo, se procesa con extractMessage igual que un mensaje
  // normal para no duplicar la logica de cada tipo de contenido.
  //
  // No se muestra el texto viejo en el chat -- igual que WhatsApp -- pero se guarda una
  // vez en metadata.originalBody por si hace falta auditar; solo la primera vez, para que
  // una segunda edicion no pise el original con el texto de la edicion anterior.
  private async persistEdit(instanceId: string, waMessageId: string, editedContent: proto.IMessage) {
    const original = await this.prisma.message.findUnique({
      where: { instanceId_waMessageId: { instanceId, waMessageId } },
    });
    // El mensaje original nunca llego (historial fuera de rango, o el worker se perdio el
    // evento) -- no hay nada que editar, se ignora en vez de crear un mensaje huerfano.
    if (!original) {
      this.logger.warn({ instanceId, waMessageId }, 'edicion de un mensaje que no esta en la base, ignorada');
      return;
    }

    const nuevo = extractMessage({ key: original as unknown as proto.IMessageKey, message: editedContent } as WAMessage);
    const existingMetadata = (original.metadata as Record<string, unknown> | null) || {};
    const updated = await this.prisma.message.update({
      where: { id: original.id },
      data: {
        body: nuevo.body ?? original.body,
        caption: nuevo.caption ?? original.caption,
        metadata: {
          ...existingMetadata,
          edited: true,
          originalBody: (existingMetadata.originalBody as string | undefined) ?? original.body ?? original.caption ?? null,
        },
      },
    });
    await this.realtime.publish(updated.companyId, 'message.updated', updated);
  }

  // `targetKey` identifies the message being reacted to; `reaction.key` is the reactor's own
  // envelope (remoteJid/participant/fromMe) — see Baileys process-message.js, which builds this
  // event as `{ key: content.reactionMessage.key, reaction: { ...content.reactionMessage, key: message.key } }`.
  // A falsy `reaction.text` means the person removed their reaction.
  private async persistReaction(instanceId: string, targetKey: proto.IMessageKey, reaction: proto.IReaction) {
    if (!targetKey.id) return;
    const reactorKey = reaction.key;
    const fromMe = !!reactorKey?.fromMe;
    const reactorJid = fromMe ? 'me' : reactorKey?.participant || reactorKey?.remoteJid || 'unknown';
    await this.applyReaction(instanceId, targetKey.id, reactorJid, fromMe, reaction.text || '');
  }

  // Shared by the incoming path above (a contact/our-other-device reacted, reported via
  // Baileys' `messages.reaction` event) and `sendReaction` below (an agent reacted from the
  // panel). A falsy `emoji` means the reaction was removed.
  private async applyReaction(instanceId: string, waMessageId: string, reactorJid: string, fromMe: boolean, emoji: string) {
    const message = await this.prisma.message.findUnique({
      where: { instanceId_waMessageId: { instanceId, waMessageId } },
      select: { id: true, companyId: true, conversationId: true, conversation: { select: { departmentId: true } } },
    });
    if (!message) return;

    if (!emoji) {
      const { count } = await this.prisma.messageReaction.deleteMany({
        where: { messageId: message.id, reactorJid },
      });
      if (!count) return;
      await this.realtime.publish(message.companyId, 'message.reaction', {
        messageId: message.id,
        conversationId: message.conversationId,
        reactorJid,
        emoji: '',
      }, message.conversation.departmentId);
      return;
    }

    let contactId: string | undefined;
    if (!fromMe) {
      const contact = await this.prisma.contact.findUnique({
        where: { companyId_waId: { companyId: message.companyId, waId: reactorJid } },
        select: { id: true },
      });
      contactId = contact?.id;
    }

    const saved = await this.prisma.messageReaction.upsert({
      where: { messageId_reactorJid: { messageId: message.id, reactorJid } },
      update: { emoji, contactId },
      create: { messageId: message.id, companyId: message.companyId, reactorJid, fromMe, contactId, emoji },
    });

    await this.realtime.publish(message.companyId, 'message.reaction', {
      messageId: message.id,
      conversationId: message.conversationId,
      reaction: saved,
    }, message.conversation.departmentId);
  }

  // An agent reacting from the panel — actually sends the reaction to WhatsApp (so the
  // customer's phone shows it too), then persists/broadcasts it the same way an incoming
  // reaction would be. `reactorJid: 'me'` matches what `persistReaction` derives for our own
  // `fromMe` reactions, so if WhatsApp ever echoes this back through `messages.reaction` it
  // just upserts the same row instead of creating a duplicate.
  async sendReaction(instanceId: string, messageId: string, emoji: string) {
    const target = await this.prisma.message.findFirst({
      where: { id: messageId, instanceId },
      select: { waMessageId: true, direction: true, contact: { select: { waId: true } } },
    });
    if (!target) throw new Error('Mensaje no encontrado');

    const socket = await this.ensureConnected(instanceId);
    await socket.sendMessage(target.contact.waId, {
      react: {
        text: emoji,
        key: { remoteJid: target.contact.waId, fromMe: target.direction === 'OUTBOUND', id: target.waMessageId },
      },
    });

    await this.applyReaction(instanceId, target.waMessageId, 'me', true, emoji);
  }

  // "Eliminar" from the panel, same as WhatsApp Web's own delete-for-everyone: only ever
  // an agent's own OUTBOUND message (WhatsApp has no API to revoke a customer's message),
  // and WhatsApp itself still rejects it once the message is too old — that surfaces to the
  // caller as a normal thrown error, same as any other failed send. The original content
  // stays in the database (kept for audit/compliance) — only `deleted` flips, and the panel
  // renders a placeholder for any message with that flag instead of the real content.
  async deleteMessage(instanceId: string, messageId: string) {
    const target = await this.prisma.message.findFirst({
      where: { id: messageId, instanceId },
      select: {
        id: true, companyId: true, waMessageId: true, direction: true,
        contact: { select: { waId: true } },
        conversation: { select: { departmentId: true } },
      },
    });
    if (!target) throw new Error('Mensaje no encontrado');
    if (target.direction !== MessageDirection.OUTBOUND) throw new Error('Solo se pueden eliminar mensajes enviados por ti');

    const socket = await this.ensureConnected(instanceId);
    await socket.sendMessage(target.contact.waId, {
      delete: { remoteJid: target.contact.waId, fromMe: true, id: target.waMessageId },
    });

    const updated = await this.prisma.message.update({ where: { id: target.id }, data: { deleted: true } });
    await this.realtime.publish(target.companyId, 'message.updated', updated, target.conversation.departmentId);
    return updated;
  }

  // Fire-and-forget: WhatsApp profile pictures are fetched lazily so they never
  // delay message persistence, and only for contacts that don't have one cached yet
  // (Baileys throws for contacts with no photo or privacy-restricted ones — that's fine, the
  // UI falls back to initials). A contact that already has one is left alone here — it's kept
  // fresh instead by the `contacts.update` listener below, which is what fires when WhatsApp
  // tells us the photo actually changed.
  private refreshAvatar(companyId: string, socket: WASocket, contactId: string, waId: string, hasAvatar: string | null) {
    if (hasAvatar) return;
    const now = Date.now();
    if (now - (this.avatarTried.get(contactId) ?? 0) < AVATAR_CONTACT_COOLDOWN_MS) return;
    if (this.avatarTried.size > 50_000) this.avatarTried.clear();
    this.avatarTried.set(contactId, now);
    socket.profilePictureUrl(waId, 'image')
      .then((url) => { if (url) return this.setContactAvatar(companyId, contactId, url); })
      .catch(() => {});
  }

  // Candado por empresa en Redis: la primera línea que lo toma hace la tanda; las demás líneas de
  // la misma empresa (y las reconexiones siguientes) la saltan durante AVATAR_BATCH_COOLDOWN_S.
  private async takeAvatarBatchSlot(kind: 'backfill' | 'refresh', companyId: string) {
    const ok = await this.redis.set(`avatars:${kind}:${companyId}`, config.workerId, 'EX', AVATAR_BATCH_COOLDOWN_S, 'NX');
    return ok === 'OK';
  }

  // Encola la tanda detrás de las demás: nunca hay dos tandas de fotos a la vez en el worker.
  private refreshAvatarsFor(companyId: string, socket: WASocket, contacts: { id: string; waId: string }[]) {
    const run = this.avatarChain.then(() => this.refreshAvatarsNow(companyId, socket, contacts));
    this.avatarChain = run.catch(() => undefined);
    return run;
  }

  private async refreshAvatarsNow(companyId: string, socket: WASocket, contacts: { id: string; waId: string }[]) {
    for (const contact of contacts) {
      // La línea se desconectó mientras esperaba su turno: no tiene sentido seguir consultando.
      if (![...this.sockets.values()].includes(socket)) return;
      try {
        const url = await socket.profilePictureUrl(contact.waId, 'image');
        if (url) await this.setContactAvatar(companyId, contact.id, url);
      } catch {
        // no photo or privacy-restricted
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  // One pass per (re)connect over contacts still missing a photo, so existing chats
  // pick up avatars without waiting for a new inbound message from each one.
  private async backfillAvatars(instanceId: string, socket: WASocket) {
    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId }, select: { companyId: true } });
    if (!instance) return;
    if (!(await this.takeAvatarBatchSlot('backfill', instance.companyId))) return;
    const contacts = await this.prisma.contact.findMany({
      where: { companyId: instance.companyId, avatarUrl: null },
      select: { id: true, waId: true },
      take: 2000,
    });
    // Without shuffling, a company with more than 200 avatar-less contacts always retries
    // the same physical-order slice on every reconnect — a contact whose photo fetch keeps
    // throwing (privacy-restricted) never falls out of that slice, permanently starving
    // whoever comes after it (often groups, created later than most 1:1 contacts). A stable
    // production connection reconnects rarely, so that starvation can persist indefinitely.
    // Shuffling gives every contact/group a fair shot across successive reconnects.
    const sample = contacts.sort(() => Math.random() - 0.5).slice(0, 200);
    await this.refreshAvatarsFor(instance.companyId, socket, sample);
  }

  // Runs every AVATAR_REFRESH_INTERVAL_MS for each currently connected instance, independent of
  // reconnects. Unlike backfillAvatars, it doesn't filter by avatarUrl: null — the whole point is
  // to revalidate photos that are already cached before their signed link expires and starts
  // 404ing in the browser. Same random-sample approach as backfillAvatars so every contact/group
  // gets a fair shot across ticks instead of always re-checking the same slice.
  private async refreshStaleAvatars(instanceId: string, socket: WASocket) {
    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId }, select: { companyId: true } });
    if (!instance) return;
    if (!(await this.takeAvatarBatchSlot('refresh', instance.companyId))) return;
    const contacts = await this.prisma.contact.findMany({
      where: { companyId: instance.companyId },
      select: { id: true, waId: true },
      take: 2000,
    });
    const sample = contacts.sort(() => Math.random() - 0.5).slice(0, 200);
    await this.refreshAvatarsFor(instance.companyId, socket, sample);
  }

  // Manual, one-off resync triggered from the API (see InstancesService.refreshAvatars): re-fetches
  // EVERY contact's photo for this instance's company, including ones that already have a cached
  // avatarUrl — unlike backfillAvatars above, which only fills gaps on every reconnect and would
  // never touch a contact whose cached link went stale/broken before the contacts.update listener
  // existed to keep it current.
  async forceRefreshAvatars(instanceId: string) {
    const socket = await this.ensureConnected(instanceId);
    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId }, select: { companyId: true } });
    if (!instance) return;
    const contacts = await this.prisma.contact.findMany({
      where: { companyId: instance.companyId },
      select: { id: true, waId: true },
    });
    await this.refreshAvatarsFor(instance.companyId, socket, contacts);
  }

  // WhatsApp pushes an explicit notice through `contacts.update` whenever a contact's photo
  // changes (or is removed) — `imgUrl` shows up as a key on the update at all only when the
  // picture changed, `null` meaning "removed" and any other value meaning "fetch it again to
  // get the real URL" (Baileys never puts the actual CDN link in the event itself). This is the
  // one path that keeps an *existing* avatar current — see refreshAvatar above for why that one
  // deliberately skips contacts that already have a cached photo.
  private async handleContactAvatarChange(instanceId: string, socket: WASocket, waId: string, imgUrl: string | null | undefined) {
    if (typeof imgUrl === 'undefined') return;
    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId }, select: { companyId: true } });
    if (!instance) return;
    const contact = await this.prisma.contact.findUnique({
      where: { companyId_waId: { companyId: instance.companyId, waId } },
      select: { id: true },
    });
    if (!contact) return;
    // `imgUrl === null` is WhatsApp's explicit "photo removed" signal — clear it. Any other
    // value just means "changed, go fetch the real one"; if that refetch fails (network blip,
    // or the contact only just made it private), leave the last-known-good URL alone rather
    // than blanking a perfectly working avatar over a transient error.
    if (imgUrl === null) {
      await this.setContactAvatar(instance.companyId, contact.id, null);
      return;
    }
    const newUrl = await socket.profilePictureUrl(waId, 'image').catch(() => null);
    if (newUrl) await this.setContactAvatar(instance.companyId, contact.id, newUrl);
  }

  // Counterpart to handleContactAvatarChange for groups.update — see the listener above for
  // why this always re-fetches instead of reading a hint off the event.
  private async handleGroupAvatarChange(instanceId: string, socket: WASocket, waId: string) {
    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: instanceId }, select: { companyId: true } });
    if (!instance) return;
    const contact = await this.prisma.contact.findUnique({
      where: { companyId_waId: { companyId: instance.companyId, waId } },
      select: { id: true },
    });
    if (!contact) return;
    const newUrl = await socket.profilePictureUrl(waId, 'image').catch(() => null);
    if (newUrl) await this.setContactAvatar(instance.companyId, contact.id, newUrl);
  }

  // Persists the new avatar and pushes it to every open conversation for that contact so the
  // inbox picture updates live, instead of only on the next full reload.
  private async setContactAvatar(companyId: string, contactId: string, avatarUrl: string | null) {
    // Si la foto no cambió no se escribe ni se avisa a los navegadores (antes, cada tanda
    // republicaba cientos de conversaciones sin ningún cambio real).
    const { count } = await this.prisma.contact.updateMany({ where: { id: contactId, OR: [{ avatarUrl: null }, { NOT: { avatarUrl } }] }, data: { avatarUrl } });
    if (!count) return;
    const conversations = await this.prisma.conversation.findMany({
      where: { contactId },
      select: {
        id: true,
        departmentId: true,
        contact: { select: { id: true, name: true, pushName: true, phone: true, waId: true, avatarUrl: true, notes: true, tags: { select: { tag: true } } } },
      },
    });
    for (const conversation of conversations) {
      await this.realtime.publish(companyId, 'conversation.updated', conversation, conversation.departmentId);
    }
  }

  private async handleChatArchiveChange(instanceId: string, waId: string, archived: boolean) {
    const conversations = await this.prisma.conversation.findMany({
      where: { instanceId, archived: !archived, contact: { waId } },
      select: { id: true, companyId: true, departmentId: true },
    });
    for (const conversation of conversations) {
      await this.prisma.conversation.update({ where: { id: conversation.id }, data: { archived } });
      await this.realtime.publish(conversation.companyId, 'conversation.updated', { id: conversation.id, archived, departmentId: conversation.departmentId }, conversation.departmentId);
    }
  }

  private async scheduleReconnect(instanceId: string, statusCode?: number) {
    if (this.reconnectTimers.has(instanceId) || this.manualStops.has(instanceId)) return;
    const instance = await this.prisma.whatsAppInstance.findUnique({
      where: { id: instanceId },
      select: { reconnectAttempt: true, autoConnect: true },
    });
    if (!instance?.autoConnect) {
      await this.setInstanceState(instanceId, InstanceStatus.DISCONNECTED, { lastDisconnectedAt: new Date() });
      await this.releaseLease(instanceId);
      return;
    }
    const attempt = instance.reconnectAttempt + 1;
    const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
    const jitter = Math.floor(Math.random() * 750);
    const delay = statusCode === DisconnectReason.restartRequired ? 300 : base + jitter;

    await this.setInstanceState(instanceId, InstanceStatus.RECONNECTING, {
      reconnectAttempt: attempt,
      lastError: statusCode ? `Conexión cerrada (${statusCode} ${disconnectReasonName(statusCode)}). Reconectando automáticamente.` : 'Conexión cerrada. Reconectando automáticamente.',
      lastDisconnectedAt: new Date(),
    });

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(instanceId);
      void this.connect(instanceId).catch((error) => {
        this.logger.error({ err: error, instanceId }, 'reconnect failed');
        void this.scheduleReconnect(instanceId);
      });
    }, delay);
    timer.unref();
    this.reconnectTimers.set(instanceId, timer);
  }

  // Antes, si el lease estaba ocupado connect() se rendía para siempre. Tras un reinicio del
  // worker (deploy o caída) el lease del proceso anterior sigue vivo hasta LEASE_TTL_MS, así que
  // el proceso nuevo dejaba TODAS las líneas sin socket mientras la base seguía diciendo
  // CONNECTED: 2026-10-22, ~75 líneas sin recibir mensajes de 03:22 a 10:00. Ahora se reintenta
  // cuando ese lease ya expiró; si otro worker vivo lo está renovando, el reintento solo vuelve
  // a mirar Redis y se reprograma.
  private scheduleLeaseRetry(instanceId: string) {
    if (this.leaseRetryTimers.has(instanceId) || this.manualStops.has(instanceId)) return;
    const timer = setTimeout(() => {
      this.leaseRetryTimers.delete(instanceId);
      void this.connect(instanceId).catch((error) => this.logger.error({ err: error, instanceId }, 'lease retry connect failed'));
    }, LEASE_TTL_MS + 5_000);
    timer.unref();
    this.leaseRetryTimers.set(instanceId, timer);
  }

  private clearLeaseRetry(instanceId: string) {
    const timer = this.leaseRetryTimers.get(instanceId);
    if (timer) clearTimeout(timer);
    this.leaseRetryTimers.delete(instanceId);
  }

  private clearReconnectTimer(instanceId: string) {
    const timer = this.reconnectTimers.get(instanceId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(instanceId);
  }

  private disconnectCode(error: unknown): number | undefined {
    if (!error) return undefined;
    if (error instanceof Boom) return error.output.statusCode;
    const candidate = error as { output?: { statusCode?: number }; statusCode?: number };
    return candidate.output?.statusCode || candidate.statusCode;
  }

  private mapBaileysStatus(status: number): MessageStatus | null {
    if (status >= proto.WebMessageInfo.Status.READ) return MessageStatus.READ;
    if (status >= proto.WebMessageInfo.Status.DELIVERY_ACK) return MessageStatus.DELIVERED;
    if (status >= proto.WebMessageInfo.Status.SERVER_ACK) return MessageStatus.SENT;
    return null;
  }

  private leaseKey(instanceId: string) {
    return `brainwsp:instance:${instanceId}:owner`;
  }

  private async ensureLease(instanceId: string) {
    const key = this.leaseKey(instanceId);
    const current = await this.redis.get(key);
    if (current && current !== config.workerId) return false;
    if (!current) {
      const acquired = await this.redis.set(key, config.workerId, 'PX', LEASE_TTL_MS, 'NX');
      if (acquired !== 'OK') return false;
    }

    this.leaseLost.delete(instanceId);

    if (!this.leaseTimers.has(instanceId)) {
      const timer = setInterval(() => {
        void this.redis.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
          1,
          key,
          config.workerId,
          String(LEASE_TTL_MS),
        ).then((result: unknown) => {
          if (Number(result) !== 1) void this.handleLeaseLost(instanceId);
        }).catch((error: unknown) => {
          this.logger.error({ err: error, instanceId }, 'failed to renew WhatsApp instance lease');
        });
      }, LEASE_RENEW_MS);
      timer.unref();
      this.leaseTimers.set(instanceId, timer);
    }
    return true;
  }

  private async handleLeaseLost(instanceId: string) {
    if (this.leaseLost.has(instanceId)) return;
    this.leaseLost.add(instanceId);
    const timer = this.leaseTimers.get(instanceId);
    if (timer) clearInterval(timer);
    this.leaseTimers.delete(instanceId);

    const socket = this.sockets.get(instanceId);
    this.sockets.delete(instanceId);
    this.logger.error({ instanceId }, 'Redis lease lost; closing local socket to prevent split-brain');
    socket?.end(new Error('redis lease lost'));
  }

  private async releaseLease(instanceId: string) {
    const timer = this.leaseTimers.get(instanceId);
    if (timer) clearInterval(timer);
    this.leaseTimers.delete(instanceId);
    await this.redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      this.leaseKey(instanceId),
      config.workerId,
    );
  }

  private async setInstanceState(instanceId: string, status: InstanceStatus, extra: Record<string, unknown> = {}) {
    await this.prisma.whatsAppInstance.update({ where: { id: instanceId }, data: { status, ...extra } });
    await this.emitInstance(instanceId);
  }

  private async emitInstance(instanceId: string) {
    const instance = await this.prisma.whatsAppInstance.findUnique({
      where: { id: instanceId },
      select: {
        id: true,
        companyId: true,
        name: true,
        slug: true,
        phoneNumber: true,
        displayName: true,
        status: true,
        qr: true,
        reconnectAttempt: true,
        lastError: true,
        lastConnectedAt: true,
        lastDisconnectedAt: true,
      },
    });
    if (instance) await this.realtime.publish(instance.companyId, 'instance.updated', instance);
  }
}
