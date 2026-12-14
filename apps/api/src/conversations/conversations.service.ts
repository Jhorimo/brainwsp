import { extname } from 'node:path';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InstanceStatus, MessageDirection, MessageStatus, MessageType, Prisma, UserRole, WhatsAppProvider, type ConversationStatus } from '@prisma/client';
import { AgentAccessService } from '../common/services/agent-access.service';
import type { JwtUser } from '../common/types/jwt-user';
import { findExistingContactWaId, normalizePhone } from '../common/utils/contact-identity';
import { DealsService } from '../crm/deals.service';
import { LeadsService } from '../crm/leads.service';
import { transcodeToOggOpus } from '../media/audio-transcode';
import { PrismaService } from '../prisma/prisma.service';
import { QueueService } from '../queue/queue.service';
import { RealtimeBus } from '../realtime/realtime.bus';
import { StorageService } from '../storage/storage.service';
import { SystemSettingsService } from '../system-settings/system-settings.service';

// Forma exacta que ya devolvia `include: { messages: { take: 1 } }`, para que el
// frontend no note el cambio de implementacion.
interface LastMessage {
  id: string;
  // Para que la lista de chats actualice los checks con el acuse de WhatsApp, que solo trae este id.
  waMessageId: string | null;
  body: string | null;
  caption: string | null;
  type: MessageType;
  direction: MessageDirection;
  status: MessageStatus;
  createdAt: Date;
  deleted: boolean;
  author: { id: string; name: string | null; pushName: string | null } | null;
}

interface LastMessageRow extends Omit<LastMessage, 'author'> {
  conversationId: string;
  authorId: string | null;
  authorName: string | null;
  authorPushName: string | null;
}

// What the "Responder" quote preview needs to render — both in the composer's reply bar
// and above the quoting message's own bubble.
const quotedMessageSelect = {
  id: true,
  type: true,
  body: true,
  caption: true,
  fileName: true,
  direction: true,
  author: { select: { id: true, name: true, pushName: true } },
} as const;

function buildVcard(name: string, phone: string) {
  const digits = phone.replace(/[^\d]/g, '');
  return ['BEGIN:VCARD', 'VERSION:3.0', `FN:${name}`, `TEL;type=CELL;type=VOICE;waid=${digits}:${phone}`, 'END:VCARD'].join('\n');
}

function messageTypeFromMimetype(mimetype: string): MessageType | null {
  if (mimetype === 'image/webp') return MessageType.STICKER;
  if (mimetype.startsWith('image/')) return MessageType.IMAGE;
  if (mimetype.startsWith('video/')) return MessageType.VIDEO;
  if (mimetype.startsWith('audio/')) return MessageType.AUDIO;
  if (mimetype === 'application/pdf' || mimetype.startsWith('application/')) return MessageType.DOCUMENT;
  return null;
}

@Injectable()
export class ConversationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    private readonly realtime: RealtimeBus,
    private readonly storage: StorageService,
    private readonly agentAccess: AgentAccessService,
    private readonly deals: DealsService,
    private readonly leads: LeadsService,
    private readonly systemSettings: SystemSettingsService,
  ) {}

  // null = no restriction (sees every department, same as today). An array (possibly
  // empty) means "AGENT restricted to these departments + unassigned conversations" —
  // only the AGENT role is ever scoped this way, matching the module-permission gate.
  private async resolveDepartmentRestriction(user: JwtUser): Promise<string[] | null> {
    if (user.role !== UserRole.AGENT) return null;
    const { departmentIds } = await this.agentAccess.getAgentAccess(user.sub);
    return departmentIds;
  }

  async lines(user: JwtUser) {
    const restriction = await this.resolveDepartmentRestriction(user);
    const [instances, unread] = await Promise.all([
      this.prisma.whatsAppInstance.findMany({
        where: { companyId: user.companyId, active: true },
        select: { id: true, name: true, status: true, provider: true, phoneNumber: true, lastConnectedAt: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.conversation.groupBy({
        by: ['instanceId'],
        where: {
          companyId: user.companyId,
          archived: false,
          unreadCount: { gt: 0 },
          ...(restriction ? { OR: [{ departmentId: null }, { departmentId: { in: restriction } }] } : {}),
        },
        _count: { _all: true },
      }),
    ]);
    const unreadByInstance = new Map(unread.map((row) => [row.instanceId, row._count._all]));
    return instances.map((instance) => ({ ...instance, unreadChats: unreadByInstance.get(instance.id) || 0 }));
  }

  async archivedSummary(user: JwtUser, instanceId?: string) {
    const restriction = await this.resolveDepartmentRestriction(user);
    const where = {
      companyId: user.companyId,
      archived: true,
      ...(instanceId ? { instanceId } : {}),
      ...(restriction ? { OR: [{ departmentId: null }, { departmentId: { in: restriction } }] } : {}),
    };
    const [count, unread] = await Promise.all([
      this.prisma.conversation.count({ where }),
      this.prisma.conversation.count({ where: { ...where, unreadCount: { gt: 0 } } }),
    ]);
    return { count, unread };
  }

  async list(
    user: JwtUser,
    status?: ConversationStatus,
    from?: string,
    to?: string,
    q?: string,
    departmentIds?: string,
    projectIds?: string,
    stageIds?: string,
    tagIds?: string,
    contactsOnly?: string,
    archived?: string,
    instanceId?: string,
  ) {
    const restriction = await this.resolveDepartmentRestriction(user);
    // Cada filtro llega como CSV (?departmentIds=a,b,c) y se traduce a "in" — vacio u
    // omitido significa "todos", igual que el "" de los <select> que reemplaza esto.
    const parseCsv = (value?: string) => (value ? value.split(',').filter(Boolean) : undefined);
    const departmentIdList = parseCsv(departmentIds);
    const projectIdList = parseCsv(projectIds);
    const stageIdList = parseCsv(stageIds);
    const tagIdList = parseCsv(tagIds);
    // Without a date range this stays the same "100 most recently active" list as before —
    // a range narrows that same cap to a window instead, so older conversations that would
    // otherwise be crowded out by the top-100 cutoff become reachable. Covered by the existing
    // @@index([companyId, status, lastMessageAt]), so this stays cheap even for wide ranges.
    const lastMessageAt = from && to ? { gte: new Date(from), lt: new Date(to) } : undefined;
    const search = q?.trim();
    // "Compartir contacto" reusa este mismo endpoint pero busca una PERSONA, no una
    // conversacion — con onlyContacts=1 el texto solo compara contra nombre/apodo/telefono
    // (nunca contenido de mensajes, que daba resultados que no tenian "clara" en ningun lado
    // mas que en medio de otra palabra de un chat) y el orden es alfabetico en vez de
    // anclados-primero-por-actividad (que no tiene sentido para elegir a quien compartir).
    const onlyContacts = contactsOnly === '1' || contactsOnly === 'true';
    // Archivados como WhatsApp: la bandeja normal no los trae (así no ocupan los 100 lugares de
    // la lista), archived=only trae solo ellos (la vista "Archivados"), y una búsqueda o
    // "Compartir contacto" los incluye a todos, igual que el buscador de WhatsApp.
    const archivedWhere = archived === 'only' ? { archived: true } : search || onlyContacts ? {} : { archived: false };
    // Matches WhatsApp Web's own chat search: the contact's name/phone, OR any message in the
    // conversation (not just the last one shown in the sidebar preview) mentioning the term.
    // Combined with the department restriction via `AND` (not a second top-level `OR`, which
    // would silently overwrite the restriction's `OR` and leak conversations outside it).
    const conversations = await this.prisma.conversation.findMany({
      where: {
        companyId: user.companyId,
        ...archivedWhere,
        // Selector de línea de la bandeja: solo los chats de ese número (vacío = todas).
        ...(instanceId && !onlyContacts ? { instanceId } : {}),
        ...(status ? { status } : {}),
        ...(lastMessageAt ? { lastMessageAt } : {}),
        AND: [
          ...(restriction ? [{ OR: [{ departmentId: null }, { departmentId: { in: restriction } }] }] : []),
          ...(search ? [{
            OR: [
              { contact: { name: { contains: search, mode: Prisma.QueryMode.insensitive } } },
              { contact: { pushName: { contains: search, mode: Prisma.QueryMode.insensitive } } },
              { contact: { phone: { contains: search, mode: Prisma.QueryMode.insensitive } } },
              ...(onlyContacts ? [] : [{ messages: { some: { OR: [
                { body: { contains: search, mode: Prisma.QueryMode.insensitive } },
                { caption: { contains: search, mode: Prisma.QueryMode.insensitive } },
              ] } } }]),
            ],
          }] : []),
          // Multi-seleccion real: cada filtro filtra sobre TODA la conversacion de la
          // empresa (no solo el "top 100" ya cargado en el panel, que era la limitacion
          // de los filtros anteriores, resueltos 100% en el navegador).
          ...(departmentIdList ? [{ departmentId: { in: departmentIdList } }] : []),
          ...(projectIdList ? [{ projectId: { in: projectIdList } }] : []),
          ...(stageIdList ? [{ stageId: { in: stageIdList } }] : []),
          // Coincide si el contacto tiene AL MENOS UNA de las etiquetas elegidas (OR, no
          // "debe tener todas") — es el sentido habitual de un filtro de etiquetas.
          ...(tagIdList ? [{ contact: { tags: { some: { tagId: { in: tagIdList } } } } }] : []),
        ],
      },
      include: {
        contact: { select: { id: true, name: true, pushName: true, phone: true, email: true, emailNotify: true, waId: true, avatarUrl: true, notes: true, source: true, sourceUrl: true, tags: { select: { tag: true } } } },
        assignedUser: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        project: { select: { id: true, name: true } },
        stage: { select: { id: true, name: true, color: true } },
        instance: { select: { id: true, name: true, slug: true, status: true, provider: true } },
      },
      // Postgres ordena texto por valor de caracter (mayusculas antes que minusculas,
      // simbolos/emoji antes que letras) — con nombres de WhatsApp mezclando "JUAN",
      // "juan" y "Juan Perez" eso se ve como orden aleatorio. Se re-ordena abajo en JS
      // con localeCompare (insensible a mayusculas y acentos) en vez de confiar en el
      // ORDER BY de la base para este caso.
      orderBy: onlyContacts ? undefined : [{ pinned: 'desc' }, { lastMessageAt: 'desc' }],
      // Sin texto de busqueda, "Compartir contacto" no necesita volcar 100 contactos de
      // una — nadie los recorre, siempre se termina escribiendo para filtrar. Con texto sí
      // se sube a 100 porque ahi los resultados ya vienen acotados por el filtro.
      take: onlyContacts && !search ? 20 : 100,
    });

    if (onlyContacts) {
      const nombreOrdenable = (c: (typeof conversations)[number]) =>
        (c.contact.name || c.contact.pushName || c.contact.phone || '').toLowerCase();
      conversations.sort((a, b) => nombreOrdenable(a).localeCompare(nombreOrdenable(b), 'es', { sensitivity: 'base' }));
    }

    // El ultimo mensaje de cada conversacion va en una consulta aparte, NO como
    // `include: { messages: { take: 1 } }`. Prisma traduce ese take anidado a
    // `WHERE conversationId IN (...) ORDER BY createdAt DESC OFFSET n` SIN LIMIT:
    // trae TODOS los mensajes de las 100 conversaciones y descarta el resto en
    // memoria. El 2026-08-28 eso puso Postgres al 90% de CPU durante 6 minutos por
    // ejecucion y dejo sin responder a los cinco sistemas del servidor.
    // DISTINCT ON resuelve lo mismo leyendo una sola fila por conversacion,
    // apoyandose en el indice @@index([conversationId, createdAt]).
    const lastMessages = await this.lastMessageByConversation(conversations.map((conversation) => conversation.id));

    return conversations.map((conversation) => ({
      ...conversation,
      messages: lastMessages.get(conversation.id) ?? [],
    }));
  }

  private async lastMessageByConversation(conversationIds: string[]): Promise<Map<string, LastMessage[]>> {
    if (conversationIds.length === 0) return new Map();

    const rows = await this.prisma.$queryRaw<LastMessageRow[]>`
      SELECT DISTINCT ON (m."conversationId")
             m."conversationId", m."id", m."waMessageId", m."body", m."caption", m."type", m."direction",
             m."status", m."createdAt", m."deleted",
             a."id" AS "authorId", a."name" AS "authorName", a."pushName" AS "authorPushName"
        FROM "Message" m
        LEFT JOIN "Contact" a ON a."id" = m."authorContactId"
       WHERE m."conversationId" IN (${Prisma.join(conversationIds)})
       ORDER BY m."conversationId", m."createdAt" DESC
    `;

    const byConversation = new Map<string, LastMessage[]>();
    for (const row of rows) {
      byConversation.set(row.conversationId, [
        {
          id: row.id,
          waMessageId: row.waMessageId,
          body: row.body,
          caption: row.caption,
          type: row.type,
          direction: row.direction,
          status: row.status,
          createdAt: row.createdAt,
          deleted: row.deleted,
          author: row.authorId ? { id: row.authorId, name: row.authorName, pushName: row.authorPushName } : null,
        },
      ]);
    }
    return byConversation;
  }

  // Sin `before`: los 500 más recientes (y marca leído). Con `before` (id del mensaje más
  // antiguo que ya tiene el panel): la página anterior, para "cargar mensajes anteriores" al
  // subir en el chat — antes no existía y en un grupo activo solo se veían ~2 días.
  async messages(user: JwtUser, conversationId: string, before?: string, limit?: number) {
    await this.getOwned(user, conversationId);
    const take = before ? Math.min(Math.max(limit || 200, 1), 500) : 500;
    let anchor: { id: string; createdAt: Date } | null = null;
    if (before) {
      anchor = await this.prisma.message.findFirst({ where: { id: before, conversationId, companyId: user.companyId }, select: { id: true, createdAt: true } });
      if (!anchor) return [];
    }
    // `take` alone with an ascending order returns the OLDEST 500 messages — for a
    // conversation with more history than that, every message past #500 (including
    // anything sent or received just now) would never come back from this endpoint.
    // Take the most recent 500 instead, then restore chronological order for display.
    // El desempate por id hace que la paginación no salte ni repita mensajes con la misma hora.
    const items = await this.prisma.message.findMany({
      where: {
        companyId: user.companyId,
        conversationId,
        ...(anchor ? { OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }] } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
      include: {
        // phone: para que el nombre de quien escribe en un grupo abra su chat individual.
        author: { select: { id: true, name: true, pushName: true, phone: true } },
        reactions: { select: { id: true, emoji: true, fromMe: true, reactorJid: true, contactId: true } },
        quotedMessage: { select: quotedMessageSelect },
      },
    });
    if (!anchor) await this.prisma.conversation.update({ where: { id: conversationId }, data: { unreadCount: 0 } });
    return items.reverse();
  }

  // Resetea el contador sin cargar el hilo, para que el panel pueda marcar leído cuando
  // llega un mensaje a la conversación que el agente ya tiene abierta. `getOwned` valida
  // la pertenencia a la empresa antes de escribir.
  async markRead(user: JwtUser, conversationId: string) {
    const conversation = await this.getOwned(user, conversationId);
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { unreadCount: 0 } });

    // ✓✓ azul estilo WhatsApp Web del lado del visitante, solo para Clienera Chat: en
    // WhatsApp real no existe un acuse de lectura genuino del agente hacia el contacto
    // (el ✓✓ azul de WhatsApp lo da el teléfono del contacto, no nuestro panel), así que no
    // se fabrica uno ahí — acá sí es real, "un agente abrió esta conversación".
    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: conversation.instanceId }, select: { provider: true } });
    if (instance?.provider === 'CLIENERA_CHAT') {
      const unread = await this.prisma.message.findMany({
        where: { conversationId, direction: MessageDirection.INBOUND, status: { in: [MessageStatus.RECEIVED, MessageStatus.DELIVERED] } },
        select: { id: true },
      });
      if (unread.length) {
        const ids = unread.map((m) => m.id);
        await this.prisma.message.updateMany({ where: { id: { in: ids } }, data: { status: MessageStatus.READ } });
        void this.realtime.publish(user.companyId, 'message.status', { conversationId, ids, status: 'READ' }, conversation.departmentId, conversationId);
      }
    }
    return { ok: true };
  }

  async sendText(user: JwtUser, conversationId: string, text: string, sentByUserId?: string, quotedMessageId?: string, mentions?: { contactId: string; label: string }[]) {
    const conversation = await this.getOwned(user, conversationId);
    const resolved = await this.resolveMentions(user.companyId, text, mentions);
    return this.deliverText(user.companyId, conversation, resolved.text, sentByUserId, await this.resolveQuote(user.companyId, conversationId, quotedMessageId), resolved.mentions);
  }

  // El panel escribe "@Nombre", pero WhatsApp espera "@<telefono>" en el texto mas el JID en
  // `mentionedJid` (cada cliente lo pinta con el nombre que tenga guardado). Se resuelve aqui,
  // con los contactos de ESTA empresa, y no con lo que diga el cliente. Una mencion cuyo
  // "@Nombre" ya no esta en el texto (el agente lo borro) se descarta.
  // Un integrante de grupo visto solo por su @lid (nunca resuelto a un numero de telefono real,
  // ver la reconciliacion de identidad en session-manager.ts) no tiene `phone`, y aun asi debe
  // poder etiquetarse: WhatsApp solo exige ALGUN texto "@<digitos>" en el mensaje mas su JID en
  // `mentionedJid`, el cliente resuelve el nombre por el JID, no por que los digitos sean un
  // numero real — asi que a falta de telefono se usa la parte numerica del propio @lid.
  private async resolveMentions(companyId: string, text: string, mentions?: { contactId: string; label: string }[]) {
    if (!mentions?.length) return { text, mentions: [] as { jid: string; digits: string; name: string }[] };
    const contacts = await this.prisma.contact.findMany({
      where: { companyId, id: { in: mentions.map((m) => m.contactId) } },
      select: { id: true, phone: true, waId: true },
    });
    const byId = new Map(contacts.map((c) => [c.id, c]));
    let result = text;
    const done: { jid: string; digits: string; name: string }[] = [];
    for (const m of mentions) {
      const contact = byId.get(m.contactId);
      const label = m.label.startsWith('@') ? m.label : `@${m.label}`;
      const at = result.indexOf(label);
      if (!contact || at === -1) continue;
      const jid = contact.phone ? `${contact.phone}@s.whatsapp.net` : contact.waId.split('@')[0].split(':')[0] + '@' + contact.waId.split('@')[1];
      const digits = contact.phone || contact.waId.split('@')[0].split(':')[0];
      if (done.some((d) => d.jid === jid)) continue;
      result = result.slice(0, at) + `@${digits}` + result.slice(at + label.length);
      done.push({ jid, digits, name: label.slice(1) });
    }
    return { text: result, mentions: done };
  }

  // Agent-initiated first contact: no inbound message exists yet, so the Contact/Conversation
  // rows have to be created here instead of by the worker's `persistIncoming`.
  async startConversation(companyId: string, instanceId: string, rawPhone: string, text: string, sentByUserId?: string, name?: string) {
    const instance = await this.prisma.whatsAppInstance.findFirst({ where: { id: instanceId, companyId, active: true } });
    if (!instance) throw new NotFoundException('Instancia de WhatsApp no encontrada');
    if (instance.status !== InstanceStatus.CONNECTED) throw new BadRequestException('La instancia de WhatsApp no está conectada');
    if (instance.provider === WhatsAppProvider.CLIENERA_CHAT) throw new BadRequestException('Clienera Chat es el chat de la web: elige una línea de WhatsApp para escribir a un número');

    const phone = normalizePhone(rawPhone);
    if (phone.length < 8) throw new BadRequestException('Número de destino inválido');
    // El número puede estar guardado como un @lid: reusar ese contacto en vez de crear otro.
    const waId = (await findExistingContactWaId(this.prisma, companyId, phone)) ?? `${phone}@s.whatsapp.net`;
    const trimmedName = name?.trim() || undefined;

    const contact = await this.prisma.contact.upsert({
      where: { companyId_waId: { companyId, waId } },
      update: { phone, ...(trimmedName ? { name: trimmedName } : {}) },
      create: { companyId, waId, phone, name: trimmedName },
    });

    const conversation = await this.prisma.conversation.upsert({
      where: { instanceId_contactId: { instanceId, contactId: contact.id } },
      update: {},
      create: { companyId, instanceId, contactId: contact.id },
    });

    return this.deliverText(companyId, conversation, text, sentByUserId);
  }

  // Igual que startConversation pero sin enviar nada: reusa el contacto/chat del número o los crea
  // vacíos, para abrir el chat con un clic. El nombre solo se pone si el contacto aún no tiene uno.
  async openConversation(companyId: string, instanceId: string, rawPhone: string, name?: string) {
    const instance = await this.prisma.whatsAppInstance.findFirst({ where: { id: instanceId, companyId, active: true } });
    if (!instance) throw new NotFoundException('Instancia de WhatsApp no encontrada');
    if (instance.provider === WhatsAppProvider.CLIENERA_CHAT) throw new BadRequestException('Clienera Chat es el chat de la web: elige una línea de WhatsApp para escribir a un número');

    const phone = normalizePhone(rawPhone);
    if (phone.length < 8 || phone.length > 15) throw new BadRequestException('Número inválido');
    const waId = (await findExistingContactWaId(this.prisma, companyId, phone)) ?? `${phone}@s.whatsapp.net`;
    const trimmedName = name?.trim() || undefined;

    let contact = await this.prisma.contact.upsert({
      where: { companyId_waId: { companyId, waId } },
      update: {},
      create: { companyId, waId, phone, name: trimmedName },
    });
    if (!contact.phone || (trimmedName && !contact.name)) {
      contact = await this.prisma.contact.update({ where: { id: contact.id }, data: { phone: contact.phone || phone, ...(trimmedName && !contact.name ? { name: trimmedName } : {}) } });
    }

    const conversation = await this.prisma.conversation.upsert({
      where: { instanceId_contactId: { instanceId, contactId: contact.id } },
      update: {},
      create: { companyId, instanceId, contactId: contact.id },
    });
    return this.getHydrated(companyId, conversation.id);
  }

  // A quote only makes sense pointing at a message already in this same conversation —
  // silently drop anything else (stale id from a since-switched chat, cross-conversation id)
  // instead of failing the whole send, since the message itself is still perfectly valid.
  private async resolveQuote(companyId: string, conversationId: string, quotedMessageId?: string) {
    if (!quotedMessageId) return undefined;
    const quoted = await this.prisma.message.findFirst({ where: { id: quotedMessageId, companyId, conversationId }, select: { id: true } });
    return quoted?.id;
  }

  // Shared by `sendText` (ownership already verified by `getOwned`) and `startConversation`
  // (owns it implicitly — it just created/upserted the conversation itself).
  // "Firmar mensajes con el nombre del agente" (Company.signAgentName): antepone
  // "*Nombre Completo:*" + salto de línea, que WhatsApp muestra en negrita. Solo mensajes
  // escritos por una persona (bot/automatizaciones/API no traen sentByUserId). Se guarda
  // firmado a proposito: asi el panel muestra lo mismo que ve el cliente.
  private async signWithAgentName(companyId: string, sentByUserId: string | undefined, text: string | undefined) {
    if (!sentByUserId) return text;
    const [company, user] = await Promise.all([
      this.prisma.company.findUnique({ where: { id: companyId }, select: { signAgentName: true } }),
      this.prisma.user.findUnique({ where: { id: sentByUserId }, select: { name: true } }),
    ]);
    const name = user?.name?.trim().replace(/\*/g, '');
    if (!company?.signAgentName || !name) return text;
    return text?.trim() ? `*${name}:*\n${text}` : `*${name}:*`;
  }

  private async deliverText(companyId: string, conversation: { id: string; instanceId: string; contactId: string; aiEnabled: boolean }, text: string, sentByUserId?: string, quotedMessageId?: string, mentions: { jid: string; digits: string; name: string }[] = []) {
    const conversationId = conversation.id;
    const message = await this.prisma.message.create({
      data: {
        companyId,
        conversationId,
        instanceId: conversation.instanceId,
        contactId: conversation.contactId,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.QUEUED,
        body: await this.signWithAgentName(companyId, sentByUserId, text),
        sentByUserId,
        quotedMessageId,
        ...(mentions.length ? { metadata: { mentions } } : {}),
      },
      include: { quotedMessage: { select: quotedMessageSelect } },
    });
    const wasAiEnabled = conversation.aiEnabled;
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date(), ...(wasAiEnabled ? { aiEnabled: false } : {}) } });
    await this.queues.outbound.add('send-text', { messageId: message.id }, {
      jobId: message.id,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1500 },
      removeOnComplete: 5000,
      removeOnFail: 5000,
    });

    const hydrated = await this.getHydrated(companyId, conversationId);
    if (hydrated) {
      void this.realtime.publish(companyId, 'message.created', { message, conversation: { ...hydrated, messages: [message] } }, hydrated.departmentId, conversationId);
      if (wasAiEnabled) void this.realtime.publish(companyId, 'conversation.updated', hydrated, hydrated.departmentId);
    }
    return message;
  }

  async sendMedia(
    user: JwtUser,
    conversationId: string,
    file: Express.Multer.File,
    caption?: string,
    ptt?: boolean,
    sentByUserId?: string,
    quotedMessageId?: string,
  ) {
    const companyId = user.companyId;
    const type = messageTypeFromMimetype(file.mimetype);
    if (!type) throw new BadRequestException('Tipo de archivo no soportado');

    // El limite duro del FileInterceptor (ver conversations.controller.ts) es un techo
    // tecnico fijo, alto a proposito; el limite real y configurable por el superadmin
    // se aplica aca, sobre el tamano real del archivo ya recibido.
    const maxBytes = await this.systemSettings.maxMediaSizeBytes();
    if (file.buffer.length > maxBytes) {
      throw new BadRequestException(`El archivo supera el tamaño máximo permitido (${Math.round(maxBytes / 1024 / 1024)} MB)`);
    }

    const conversation = await this.getOwned(user, conversationId);

    // Browser voice-note recordings (MediaRecorder) write WebM/Opus without a duration
    // in the container, so the panel's <audio> player shows 0:00/0:00 and won't play.
    // Re-mux to Ogg/Opus before it ever reaches MinIO, so both the panel and the
    // WhatsApp send get a file with real duration metadata.
    const uploadBuffer = type === MessageType.AUDIO ? await transcodeToOggOpus(file.buffer) : file.buffer;
    const uploadMimeType = type === MessageType.AUDIO ? 'audio/ogg; codecs=opus' : file.mimetype;
    const uploadExtension = type === MessageType.AUDIO ? 'ogg' : extname(file.originalname).replace('.', '');
    const { internalUrl } = await this.storage.uploadBuffer(uploadBuffer, uploadMimeType, uploadExtension);

    const message = await this.prisma.message.create({
      data: {
        companyId,
        conversationId,
        instanceId: conversation.instanceId,
        contactId: conversation.contactId,
        direction: MessageDirection.OUTBOUND,
        type,
        status: MessageStatus.QUEUED,
        // Audios no llevan texto en WhatsApp: no se firman.
        caption: (type === MessageType.AUDIO ? caption : await this.signWithAgentName(companyId, sentByUserId, caption)) || undefined,
        fileName: file.originalname,
        mimeType: uploadMimeType,
        mediaUrl: internalUrl,
        // Sin esto lo enviado desde el panel quedaba sin peso: no entraba en las estadísticas
        // de espacio ni se podía saber cuánto pesaba un envío rechazado por WhatsApp.
        fileSize: uploadBuffer.length,
        sentByUserId,
        quotedMessageId: await this.resolveQuote(companyId, conversationId, quotedMessageId),
        ...(type === MessageType.AUDIO && ptt ? { metadata: { ptt: true } } : {}),
      },
      include: { quotedMessage: { select: quotedMessageSelect } },
    });
    const wasAiEnabled = conversation.aiEnabled;
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date(), ...(wasAiEnabled ? { aiEnabled: false } : {}) } });
    await this.queues.outbound.add('send-media', { messageId: message.id }, {
      jobId: message.id,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1500 },
      removeOnComplete: 5000,
      removeOnFail: 5000,
    });

    const hydrated = await this.getHydrated(companyId, conversationId);
    if (hydrated) {
      void this.realtime.publish(companyId, 'message.created', { message, conversation: { ...hydrated, messages: [message] } }, hydrated.departmentId);
      if (wasAiEnabled) void this.realtime.publish(companyId, 'conversation.updated', hydrated, hydrated.departmentId);
    }
    return message;
  }

  async sendSticker(user: JwtUser, conversationId: string, stickerId: string, sentByUserId?: string) {
    const companyId = user.companyId;
    const conversation = await this.getOwned(user, conversationId);
    const sticker = await this.prisma.stickerItem.findFirst({ where: { id: stickerId, companyId } });
    if (!sticker) throw new NotFoundException('Sticker no encontrado');

    const message = await this.prisma.message.create({
      data: {
        companyId,
        conversationId,
        instanceId: conversation.instanceId,
        contactId: conversation.contactId,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.STICKER,
        status: MessageStatus.QUEUED,
        mimeType: 'image/webp',
        mediaUrl: sticker.mediaUrl,
        sentByUserId,
      },
    });
    const wasAiEnabled = conversation.aiEnabled;
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date(), ...(wasAiEnabled ? { aiEnabled: false } : {}) } });
    await this.queues.outbound.add('send-media', { messageId: message.id }, {
      jobId: message.id,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1500 },
      removeOnComplete: 5000,
      removeOnFail: 5000,
    });

    const hydrated = await this.getHydrated(companyId, conversationId);
    if (hydrated) {
      void this.realtime.publish(companyId, 'message.created', { message, conversation: { ...hydrated, messages: [message] } }, hydrated.departmentId);
      if (wasAiEnabled) void this.realtime.publish(companyId, 'conversation.updated', hydrated, hydrated.departmentId);
    }
    return message;
  }

  // Lista corta para el popover "@" del composer, de la A a la Z ignorando mayusculas y tildes
  // (los que no tienen nombre con letra van al final, por telefono). La FUENTE cambia segun el
  // chat: en un grupo, "@" etiqueta a sus MIEMBROS, no al directorio de la empresa — WhatsApp
  // no guarda esa lista para nosotros (solo pedimos groupMetadata una vez, para el nombre del
  // grupo, ver session-manager.ts), asi que se aproxima con quienes YA escribieron algo en ESE
  // grupo (Message.authorContactId, que ya guardabamos por cada mensaje entrante). No requeire
  // telefono: un integrante visto solo por su @lid igual se puede etiquetar (ver resolveMentions).
  async mentionContacts(user: JwtUser, q?: string, conversationId?: string) {
    const term = q?.trim().slice(0, 60);
    const like = term ? `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const nombre = Prisma.sql`COALESCE(NULLIF(BTRIM("name"), ''), NULLIF(BTRIM("pushName"), ''))`;
    const clave = Prisma.sql`translate(lower(${nombre}), 'áéíóúüñ', 'aeiouun')`;
    const orden = Prisma.sql`ORDER BY (${clave} ~ '^[a-z]') DESC NULLS LAST, ${clave} ASC NULLS LAST, "phone" ASC NULLS LAST LIMIT 8`;
    const filtro = like ? Prisma.sql`AND ("name" ILIKE ${like} OR "pushName" ILIKE ${like} OR "phone" ILIKE ${like})` : Prisma.empty;

    const conversation = conversationId ? await this.getOwned(user, conversationId) : null;
    if (conversation?.contact.waId.endsWith('@g.us')) {
      return this.prisma.$queryRaw<Array<{ id: string; name: string | null; pushName: string | null; phone: string | null; waId: string; avatarUrl: string | null }>>(Prisma.sql`
        WITH participantes AS (
          SELECT DISTINCT ON (c."id") c."id", c."name", c."pushName", c."phone", c."waId", c."avatarUrl"
          FROM "Message" m
          JOIN "Contact" c ON c."id" = m."authorContactId"
          WHERE m."conversationId" = ${conversationId} AND m."authorContactId" IS NOT NULL
        )
        SELECT "id", "name", "pushName", "phone", "waId", "avatarUrl" FROM participantes
        WHERE true ${filtro}
        ${orden}`);
    }

    return this.prisma.$queryRaw<Array<{ id: string; name: string | null; pushName: string | null; phone: string | null; waId: string; avatarUrl: string | null }>>(Prisma.sql`
      SELECT "id", "name", "pushName", "phone", "waId", "avatarUrl"
      FROM "Contact"
      WHERE "companyId" = ${user.companyId}
        AND "phone" IS NOT NULL AND "phone" <> ''
        AND "waId" NOT LIKE '%@g.us' AND "waId" NOT LIKE '%@broadcast'
        ${filtro}
      ${orden}`);
  }

  async sendContact(user: JwtUser, conversationId: string, contactId: string, sentByUserId?: string) {
    const companyId = user.companyId;
    const conversation = await this.getOwned(user, conversationId);
    const shared = await this.prisma.contact.findFirst({ where: { id: contactId, companyId } });
    if (!shared) throw new NotFoundException('Contacto no encontrado');
    if (!shared.phone) throw new BadRequestException('Este contacto no tiene un número de teléfono para compartir');

    const displayName = shared.name || shared.pushName || shared.phone;
    const vcard = buildVcard(displayName, shared.phone);

    const message = await this.prisma.message.create({
      data: {
        companyId,
        conversationId,
        instanceId: conversation.instanceId,
        contactId: conversation.contactId,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.CONTACT,
        status: MessageStatus.QUEUED,
        metadata: { contacts: [{ displayName, vcard }] },
        sentByUserId,
      },
    });
    const wasAiEnabled = conversation.aiEnabled;
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date(), ...(wasAiEnabled ? { aiEnabled: false } : {}) } });
    await this.queues.outbound.add('send-media', { messageId: message.id }, {
      jobId: message.id,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1500 },
      removeOnComplete: 5000,
      removeOnFail: 5000,
    });

    const hydrated = await this.getHydrated(companyId, conversationId);
    if (hydrated) {
      void this.realtime.publish(companyId, 'message.created', { message, conversation: { ...hydrated, messages: [message] } }, hydrated.departmentId);
      if (wasAiEnabled) void this.realtime.publish(companyId, 'conversation.updated', hydrated, hydrated.departmentId);
    }
    return message;
  }

  // No Message row to create here — a reaction rides on an existing one. The actual send
  // (and persisting/broadcasting the result) happens in the worker, mirroring how an incoming
  // reaction is handled; this just validates ownership and hands off the job.
  async sendReaction(user: JwtUser, conversationId: string, messageId: string, emoji: string) {
    const companyId = user.companyId;
    const conversation = await this.getOwned(user, conversationId);
    const message = await this.prisma.message.findFirst({ where: { id: messageId, companyId, conversationId } });
    if (!message) throw new NotFoundException('Mensaje no encontrado');

    await this.queues.outbound.add('send-reaction', { instanceId: conversation.instanceId, targetMessageId: messageId, emoji }, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    });
    return { success: true };
  }

  // "Eliminar" (delete for everyone), same as WhatsApp Web. Only an agent's own OUTBOUND
  // message can be revoked — WhatsApp has no API to delete a customer's message for them.
  // The actual revoke (and clearing `deleted`/broadcasting the result) happens in the
  // worker, mirroring sendReaction above; this just validates ownership and hands off the job.
  async deleteMessage(user: JwtUser, conversationId: string, messageId: string) {
    const companyId = user.companyId;
    const conversation = await this.getOwned(user, conversationId);
    const message = await this.prisma.message.findFirst({ where: { id: messageId, companyId, conversationId } });
    if (!message) throw new NotFoundException('Mensaje no encontrado');
    if (message.direction !== MessageDirection.OUTBOUND) throw new BadRequestException('Solo se pueden eliminar mensajes enviados por ti');
    if (message.deleted) return { success: true };
    const sentStatuses: MessageStatus[] = [MessageStatus.SENT, MessageStatus.DELIVERED, MessageStatus.READ];
    if (!sentStatuses.includes(message.status)) {
      throw new BadRequestException('Este mensaje todavía no se envió, espera a que termine de enviarse');
    }

    await this.queues.outbound.add('delete-message', { instanceId: conversation.instanceId, targetMessageId: messageId }, {
      attempts: 2,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: 1000,
      removeOnFail: 1000,
    });
    return { success: true };
  }

  async updateMessageFlags(
    user: JwtUser,
    conversationId: string,
    messageId: string,
    data: { pinned?: boolean; starred?: boolean },
  ) {
    const companyId = user.companyId;
    const conversation = await this.getOwned(user, conversationId);
    const message = await this.prisma.message.findFirst({ where: { id: messageId, companyId, conversationId } });
    if (!message) throw new NotFoundException('Mensaje no encontrado');
    const updated = await this.prisma.message.update({ where: { id: messageId }, data });
    void this.realtime.publish(companyId, 'message.updated', updated, conversation.departmentId);
    return updated;
  }

  async forwardMessage(user: JwtUser, conversationId: string, messageId: string, targetConversationId: string, sentByUserId?: string) {
    const companyId = user.companyId;
    await this.getOwned(user, conversationId);
    const source = await this.prisma.message.findFirst({ where: { id: messageId, companyId, conversationId } });
    if (!source) throw new NotFoundException('Mensaje no encontrado');
    const target = await this.getOwned(user, targetConversationId);

    const message = await this.prisma.message.create({
      data: {
        companyId,
        conversationId: target.id,
        instanceId: target.instanceId,
        contactId: target.contactId,
        direction: MessageDirection.OUTBOUND,
        type: source.type,
        status: MessageStatus.QUEUED,
        body: source.body,
        caption: source.caption,
        fileName: source.fileName,
        mimeType: source.mimeType,
        mediaUrl: source.mediaUrl,
        metadata: (source.metadata as Prisma.InputJsonValue | null) ?? undefined,
        sentByUserId,
      },
    });
    await this.prisma.conversation.update({ where: { id: target.id }, data: { lastMessageAt: new Date() } });
    await this.queues.outbound.add(source.mediaUrl ? 'send-media' : 'send-text', { messageId: message.id }, {
      jobId: message.id,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1500 },
      removeOnComplete: 5000,
      removeOnFail: 5000,
    });

    const hydrated = await this.getHydrated(companyId, target.id);
    if (hydrated) void this.realtime.publish(companyId, 'message.created', { message, conversation: { ...hydrated, messages: [message] } }, hydrated.departmentId);
    return message;
  }

  async updateContactNotes(user: JwtUser, conversationId: string, notes: string) {
    const conversation = await this.getOwned(user, conversationId);
    await this.prisma.contact.update({ where: { id: conversation.contactId }, data: { notes } });
    return { notes };
  }

  // The name a business actually goes by often isn't what WhatsApp handed us as pushName
  // (a personal phone's display name, an old nickname, etc.) — this lets an agent correct
  // it without touching the underlying WhatsApp profile.
  async updateContactName(user: JwtUser, conversationId: string, name: string) {
    const conversation = await this.getOwned(user, conversationId);
    const updated = await this.prisma.contact.update({ where: { id: conversation.contactId }, data: { name: name.trim() } });
    const hydrated = await this.getHydrated(user.companyId, conversationId);
    if (hydrated) void this.realtime.publish(user.companyId, 'conversation.updated', hydrated, hydrated.departmentId);
    return { name: updated.name };
  }

  async addContactTag(user: JwtUser, conversationId: string, tagId: string) {
    const companyId = user.companyId;
    const conversation = await this.getOwned(user, conversationId);
    const tag = await this.prisma.tag.findFirst({ where: { id: tagId, companyId } });
    if (!tag) throw new NotFoundException('Etiqueta no encontrada');
    await this.prisma.contactTag.upsert({
      where: { contactId_tagId: { contactId: conversation.contactId, tagId } },
      update: {},
      create: { contactId: conversation.contactId, tagId },
    });
    const hydrated = await this.getHydrated(companyId, conversationId);
    if (hydrated) void this.realtime.publish(companyId, 'conversation.updated', hydrated, hydrated.departmentId);
    return hydrated;
  }

  async removeContactTag(user: JwtUser, conversationId: string, tagId: string) {
    const companyId = user.companyId;
    const conversation = await this.getOwned(user, conversationId);
    await this.prisma.contactTag.deleteMany({ where: { contactId: conversation.contactId, tagId } });
    const hydrated = await this.getHydrated(companyId, conversationId);
    if (hydrated) void this.realtime.publish(companyId, 'conversation.updated', hydrated, hydrated.departmentId);
    return hydrated;
  }

  async updateStage(user: JwtUser, conversationId: string, stageId: string | null | undefined) {
    const companyId = user.companyId;
    const conversation = await this.getOwned(user, conversationId);
    if (stageId) {
      // A stage only makes sense within its own department's pipeline — reject silently
      // mismatched stage/department combinations rather than storing a dangling reference.
      const stage = await this.prisma.pipelineStage.findFirst({ where: { id: stageId, companyId } });
      if (!stage) throw new NotFoundException('Etapa no encontrada');
      if (stage.departmentId !== conversation.departmentId) throw new BadRequestException('Esa etapa no pertenece al departamento de esta conversación');
    }
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { stageId: stageId || null } });
    const hydrated = await this.getHydrated(companyId, conversationId);
    if (hydrated) void this.realtime.publish(companyId, 'conversation.updated', hydrated, hydrated.departmentId);
    void this.deals.syncStageFromConversation(companyId, conversationId, stageId || null);
    return hydrated;
  }

  async update(
    user: JwtUser,
    conversationId: string,
    data: { status?: ConversationStatus; assignedUserId?: string | null; departmentId?: string | null; projectId?: string | null; pinned?: boolean; archived?: boolean; aiEnabled?: boolean },
  ) {
    const companyId = user.companyId;
    const current = await this.getOwned(user, conversationId);
    if (data.assignedUserId) {
      const assignee = await this.prisma.user.findFirst({ where: { id: data.assignedUserId, companyId, active: true } });
      if (!assignee) throw new NotFoundException('Agente no encontrado');
    }

    // Al asignar un agente sin indicar departamento a la vez, hereda el departamento del
    // agente — solo si pertenece a exactamente uno (si tiene varios o ninguno, se deja la
    // asignación manual tal cual, sin adivinar).
    let resolvedDepartmentId = data.departmentId;
    if (data.assignedUserId && resolvedDepartmentId === undefined) {
      const memberships = await this.prisma.departmentUser.findMany({ where: { userId: data.assignedUserId }, select: { departmentId: true } });
      if (memberships.length === 1) resolvedDepartmentId = memberships[0].departmentId;
    }

    if (resolvedDepartmentId) {
      const department = await this.prisma.department.findFirst({ where: { id: resolvedDepartmentId, companyId, active: true } });
      if (!department) throw new NotFoundException('Departamento no encontrado');
    }
    if (data.projectId) {
      const project = await this.prisma.project.findFirst({ where: { id: data.projectId, companyId, active: true } });
      if (!project) throw new NotFoundException('Proyecto no encontrado');
    }
    // La etapa pertenece al pipeline del departamento anterior — al cambiar de
    // departamento, se reemplaza por la primera etapa del nuevo (o ninguna si no tiene).
    const departmentChanged = resolvedDepartmentId !== undefined && resolvedDepartmentId !== current.departmentId;
    let nextStageId: string | null | undefined;
    if (departmentChanged) {
      nextStageId = resolvedDepartmentId
        ? (await this.prisma.pipelineStage.findFirst({ where: { departmentId: resolvedDepartmentId }, orderBy: [{ order: 'asc' }, { createdAt: 'asc' }] }))?.id ?? null
        : null;
    }
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        ...data,
        ...(resolvedDepartmentId !== undefined ? { departmentId: resolvedDepartmentId } : {}),
        ...(departmentChanged ? { stageId: nextStageId } : {}),
      },
    });
    // Archivar/desarchivar queda SOLO en el panel. Replicarlo en WhatsApp (chatModify, comando
    // 'archive-chat' del worker) hacía que WhatsApp desvinculara el dispositivo: 401 "Stream
    // Errored (conflict)" ~2 s después de archivar (2026-10-21, líneas Marcia Cuba y Wendy).
    // Lo que se archiva desde el teléfono sí se sigue reflejando (chats.update, solo lectura).
    const hydrated = await this.getHydrated(companyId, conversationId);
    // Notify both the old and new department rooms so an agent watching either side
    // of a reassignment sees the conversation appear/disappear from their list live.
    if (hydrated) {
      void this.realtime.publish(companyId, 'conversation.updated', hydrated, hydrated.departmentId);
      if (departmentChanged) void this.realtime.publish(companyId, 'conversation.updated', hydrated, current.departmentId);
    }
    if (departmentChanged) {
      void this.deals.syncStageFromConversation(companyId, conversationId, nextStageId ?? null);
      void this.leads.syncDepartmentFromConversation(companyId, conversationId, resolvedDepartmentId ?? null);
    }
    return hydrated;
  }

  // "También escribe por WhatsApp / por la web": otras conversaciones de la empresa cuyo
  // contacto tiene el mismo celular (ej. un visitante del enlace de Clienera Chat que dejó su
  // número y además escribe por una línea de WhatsApp) o el mismo correo (visitante que eligió
  // "Empezar un chat nuevo" sin verificar el código). Solo informa, nunca fusiona chats, y
  // respeta los departamentos que el agente puede ver.
  async linkedChats(user: JwtUser, id: string) {
    await this.getOwned(user, id);
    const current = await this.prisma.conversation.findUnique({ where: { id }, select: { contact: { select: { id: true, phone: true, email: true, metadata: true } } } });
    const contact = current!.contact;
    const emailUnverified = Boolean((contact.metadata as { sameEmailAs?: string } | null)?.sameEmailAs);
    const phone = contact.phone?.replace(/\D/g, '');
    const email = contact.email?.trim().toLowerCase();
    const matches = [
      ...(phone && phone.length >= 8 ? [{ phone }, { waId: `${phone}@s.whatsapp.net` }] : []),
      ...(email ? [{ email }] : []),
    ];
    if (!matches.length) return { chats: [], emailUnverified };
    const restriction = await this.resolveDepartmentRestriction(user);
    const rows = await this.prisma.conversation.findMany({
      where: {
        companyId: user.companyId,
        id: { not: id },
        contactId: { not: contact.id },
        contact: { OR: matches },
        ...(restriction ? { OR: [{ departmentId: null }, { departmentId: { in: restriction } }] } : {}),
      },
      orderBy: { lastMessageAt: 'desc' },
      take: 5,
      select: { id: true, lastMessageAt: true, contact: { select: { name: true, pushName: true, phone: true, waId: true, email: true } }, instance: { select: { name: true, provider: true } } },
    });
    return {
      emailUnverified,
      chats: rows.map((row) => {
        const samePhone = Boolean(phone && (row.contact.phone?.replace(/\D/g, '') === phone || row.contact.waId === `${phone}@s.whatsapp.net`));
        return {
          id: row.id,
          lastMessageAt: row.lastMessageAt,
          contactName: row.contact.name || row.contact.pushName || null,
          instanceName: row.instance.name,
          provider: row.instance.provider,
          matchedBy: samePhone ? 'phone' : 'email',
        };
      }),
    };
  }

  // "Reenviar" un mensaje que quedó fallido. Mismo mensaje (no se duplica en el chat): vuelve
  // a la cola con un jobId nuevo (el del primer intento sigue guardado como fallido y BullMQ
  // ignoraría uno repetido). Si la línea pide QR, se avisa en vez de encolar otro fallo.
  async resendMessage(user: JwtUser, conversationId: string, messageId: string) {
    const conversation = await this.getOwned(user, conversationId);
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId, companyId: user.companyId, direction: MessageDirection.OUTBOUND },
      select: { id: true, status: true, type: true },
    });
    if (!message) throw new NotFoundException('Mensaje no encontrado');
    if (message.status !== MessageStatus.FAILED) throw new BadRequestException('Solo se pueden reenviar mensajes que no se enviaron');
    const instance = await this.prisma.whatsAppInstance.findUnique({ where: { id: conversation.instanceId }, select: { status: true, name: true } });
    if (instance?.status === InstanceStatus.QR_PENDING || instance?.status === InstanceStatus.LOGGED_OUT) {
      throw new BadRequestException(`La línea ${instance.name} está desconectada: escanea el QR en WhatsApp → líneas y vuelve a intentarlo`);
    }
    const updated = await this.prisma.message.update({
      where: { id: message.id },
      data: { status: MessageStatus.QUEUED, error: null },
      include: { quotedMessage: { select: quotedMessageSelect } },
    });
    await this.queues.outbound.add(message.type === MessageType.TEXT ? 'send-text' : 'send-media', { messageId: message.id }, {
      jobId: `${message.id}-reenvio-${Date.now()}`,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1500 },
      removeOnComplete: 5000,
      removeOnFail: 5000,
    });
    void this.realtime.publish(user.companyId, 'message.updated', updated, conversation.departmentId);
    return updated;
  }

  // Avisos del chat para los agentes (ConversationEvent): "El cliente se conectó · vía …" /
  // "salió del chat". El panel los intercala entre los mensajes por hora.
  async events(user: JwtUser, conversationId: string) {
    await this.getOwned(user, conversationId);
    const rows = await this.prisma.conversationEvent.findMany({
      where: { companyId: user.companyId, conversationId },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });
    return rows.reverse();
  }

  async retryMedia(user: JwtUser, conversationId: string, messageId: string) {
    const conversation = await this.getOwned(user, conversationId);
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId, companyId: user.companyId, type: { in: [MessageType.IMAGE, MessageType.VIDEO, MessageType.AUDIO, MessageType.DOCUMENT, MessageType.STICKER] } },
      select: { id: true, mediaUrl: true },
    });
    if (!message) throw new NotFoundException('Mensaje no encontrado');
    if (message.mediaUrl) return { ok: true, available: true };
    await this.queues.commands.add('retry-media', { instanceId: conversation.instanceId, messageId: message.id }, { removeOnComplete: 1000, removeOnFail: 1000 });
    return { ok: true, available: false };
  }

  private async getOwned(user: JwtUser, id: string) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, companyId: user.companyId },
      include: { contact: { select: { waId: true } } },
    });
    if (!conversation) throw new NotFoundException('Conversación no encontrada');
    const restriction = await this.resolveDepartmentRestriction(user);
    if (restriction && conversation.departmentId && !restriction.includes(conversation.departmentId)) {
      throw new NotFoundException('Conversación no encontrada');
    }
    return conversation;
  }

  private getHydrated(companyId: string, id: string) {
    return this.prisma.conversation.findFirst({
      where: { id, companyId },
      include: {
        contact: { select: { id: true, name: true, pushName: true, phone: true, email: true, emailNotify: true, waId: true, avatarUrl: true, notes: true, source: true, sourceUrl: true, tags: { select: { tag: true } } } },
        assignedUser: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        project: { select: { id: true, name: true } },
        stage: { select: { id: true, name: true, color: true } },
        instance: { select: { id: true, name: true, slug: true, status: true, provider: true } },
        messages: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: { id: true, body: true, caption: true, type: true, direction: true, status: true, createdAt: true, deleted: true, author: { select: { id: true, name: true, pushName: true } } },
        },
      },
    });
  }
}
