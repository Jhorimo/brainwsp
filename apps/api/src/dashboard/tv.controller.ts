import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, UserRole } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import type { Request, Response } from 'express';
import { transcodeToMp3 } from '../media/audio-transcode';
import { streamMessageMedia } from '../media/stream-media';
import { StorageService } from '../storage/storage.service';
import type { JwtUser } from '../common/types/jwt-user';
import { PrismaService } from '../prisma/prisma.service';
import { AllowTvDevice, TV_DEVICE_ROLE, TvAccessGuard } from './tv-access.guard';
import { cleanCode, TV_DEVICE_TTL_DAYS, TV_MAX_DEVICES } from './tv-device';
import { normalizeTvSettings, type TvSettings } from './tv-settings';

// Cuánto hacia atrás se cuenta el "rezago" (chats sin contestar más viejos que la ventana de
// la sala de espera). Más allá es historia que nadie va a atender desde el televisor.
const BACKLOG_DAYS = 30;
const WAITING_PER_COLUMN = 10;
const ACTIVE_WAIT_HOURS = 12;
const ATTENDING_MINUTES = 15;
const ATTENDING_LIMIT = 12;
const TV_AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const PREVIEW_MESSAGES = 6;

// De dónde salió una respuesta. `panel` lleva usuario; `auto` es el asistente o una
// automatización; el resto (`phone`) se escribió en el teléfono de la línea o entró por la API.
type Origin = 'panel' | 'phone' | 'auto';
type ReplyRow = { cid: string; assigned: string | null; uid: string | null; origin: Origin; n: number };
type AttendingRow = {
  id: string; name: string | null; pushName: string | null; phone: string | null; avatarUrl: string | null;
  line: string; assigned: string | null; assignedName: string | null; uid: string | null; senderName: string | null; origin: Origin; at: Date;
};
const ORIGIN_SQL = Prisma.sql`CASE
  WHEN m."sentByUserId" IS NOT NULL THEN 'panel'
  WHEN m.metadata->>'aiGenerated' IS NOT NULL OR m.metadata->>'flowId' IS NOT NULL OR m.metadata->>'callRejectReply' IS NOT NULL THEN 'auto'
  ELSE 'phone' END`;

type WaitingRow = {
  id: string; instanceId: string; departmentId: string | null; assignedUserId: string | null;
  name: string | null; pushName: string | null; phone: string | null; avatarUrl: string | null; isGroup: boolean;
  line: string; agent: string | null; lastId: string; type: string; body: string | null; caption: string | null; fileName: string | null;
  lastAt: Date; since: Date;
};

// Tablero para el televisor de la oficina (/tv). Muestra datos de toda la empresa, así que es
// solo para quien no está restringido por área. Una sola consulta devuelve todo lo que pinta
// la pantalla: el TV la repite cada pocos segundos.
@ApiTags('Dashboard')
@ApiBearerAuth()
@UseGuards(TvAccessGuard)
@Controller('dashboard/tv')
export class TvController {
  private readonly mp3Cache = new Map<string, { data: Buffer; at: number }>();

  constructor(private readonly prisma: PrismaService, private readonly storage: StorageService) {}

  // Estado de la música por empresa, en memoria: qué canción suena en el televisor, cuáles no
  // pudo reproducir y el último «reproducir esta ahora» pedido desde Ajustes. Es efímero a
  // propósito (se pierde en un reinicio del API y el televisor lo vuelve a informar).
  private readonly musicState = new Map<string, { id: string | null; at: number; failed: Map<string, number>; jump: { id: string; at: number } | null }>();
  private musicOf(companyId: string) {
    let state = this.musicState.get(companyId);
    if (!state) { state = { id: null, at: 0, failed: new Map(), jump: null }; this.musicState.set(companyId, state); }
    return state;
  }
  private musicJumpOf(companyId: string) {
    return this.musicState.get(companyId)?.jump ?? null;
  }

  private async settingsOf(companyId: string) {
    const company = await this.prisma.company.findUnique({ where: { id: companyId }, select: { name: true, tvSettings: true } });
    return { companyName: company?.name ?? '', settings: normalizeTvSettings(company?.tvSettings) };
  }

  @Get('settings')
  async getSettings(@CurrentUser() user: JwtUser) {
    const [{ settings }, instances, departments] = await Promise.all([
      this.settingsOf(user.companyId),
      this.prisma.whatsAppInstance.findMany({ where: { companyId: user.companyId, active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      this.prisma.department.findMany({ where: { companyId: user.companyId, active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    ]);
    return { settings, instances, departments };
  }

  // El cuerpo es JSON libre a propósito (sin DTO): normalizeTvSettings descarta lo desconocido
  // y corrige lo inválido, y un ajuste nuevo no obliga a tocar la validación.
  @Put('settings')
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  async saveSettings(@CurrentUser() user: JwtUser, @Body() body: unknown) {
    const settings = normalizeTvSettings(body);
    // El permiso de música de cada televisor no viaja en este formulario: se conserva el guardado.
    settings.musicOffDevices = (await this.settingsOf(user.companyId)).settings.musicOffDevices;
    await this.prisma.company.update({ where: { id: user.companyId }, data: { tvSettings: settings as unknown as Prisma.InputJsonValue } });
    return { settings };
  }

  // El tablero avisa qué canción empezó a sonar o cuál no pudo reproducir (`code` = el error
  // del reproductor de YouTube; 0 = nunca arrancó).
  @Post('music/now')
  @AllowTvDevice()
  musicReport(@CurrentUser() user: JwtUser, @Body() body: { id?: unknown; failed?: unknown; code?: unknown }) {
    const state = this.musicOf(user.companyId);
    const valid = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{11}$/.test(value);
    if (valid(body?.failed)) {
      if (state.failed.size < 60 || state.failed.has(body.failed)) state.failed.set(body.failed, typeof body.code === 'number' ? body.code : 0);
    } else if (valid(body?.id)) {
      state.id = body.id;
      state.at = Date.now();
      state.failed.delete(body.id);
    } else {
      state.id = null;
    }
    return { ok: true };
  }

  @Get('music/now')
  musicNow(@CurrentUser() user: JwtUser) {
    const state = this.musicOf(user.companyId);
    // Sin noticias en 15 minutos (ninguna canción dura tanto): ya no hay tablero sonando.
    const fresh = state.id && Date.now() - state.at < 15 * 60_000;
    return { id: fresh ? state.id : null, failed: [...state.failed].map(([id, code]) => ({ id, code })) };
  }

  // «Reproducir esta ahora» desde Ajustes: los tableros saltan a esa canción y siguen la lista.
  @Post('music/play')
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  async musicPlay(@CurrentUser() user: JwtUser, @Body() body: { id?: unknown }) {
    const { settings } = await this.settingsOf(user.companyId);
    const id = typeof body?.id === 'string' ? body.id : '';
    if (!settings.music.items.some((song) => song.id === id)) throw new BadRequestException('Guarda la lista antes de reproducir esa canción');
    const state = this.musicOf(user.companyId);
    state.jump = { id, at: Date.now() };
    return { jump: state.jump };
  }

  // Vista previa de un chat (al pasar el cursor sobre una tarjeta): solo los últimos mensajes,
  // para entender de qué va sin abrir el panel. El endpoint de conversaciones devuelve 500.
  @Get('chat/:id')
  async chat(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, companyId: user.companyId },
      select: {
        id: true,
        contact: { select: { name: true, pushName: true, phone: true, avatarUrl: true } },
        instance: { select: { name: true } },
        assignedUser: { select: { name: true } },
      },
    });
    if (!conversation) throw new NotFoundException('Chat no encontrado');
    const messages = await this.prisma.message.findMany({
      where: { conversationId: id, companyId: user.companyId, deleted: false, type: { not: 'CALL' } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: PREVIEW_MESSAGES,
      select: { id: true, direction: true, type: true, body: true, caption: true, fileName: true, mediaUrl: true, createdAt: true, sentByUser: { select: { name: true } } },
    });
    return {
      id: conversation.id,
      name: conversation.contact.name || conversation.contact.pushName || null,
      phone: conversation.contact.phone,
      avatarUrl: conversation.contact.avatarUrl,
      line: conversation.instance.name,
      agent: conversation.assignedUser?.name ?? null,
      messages: messages.reverse().map((message) => ({
        id: message.id,
        direction: message.direction,
        type: message.type,
        text: message.body || message.caption || message.fileName || null,
        hasMedia: Boolean(message.mediaUrl),
        at: message.createdAt.toISOString(),
        by: message.sentByUser?.name ?? null,
      })),
    };
  }

  // Televisores conectados con código: quién está viendo el tablero sin usuario.
  @Get('devices')
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  async devices(@CurrentUser() user: JwtUser) {
    const rows = await this.prisma.tvDevice.findMany({
      where: { companyId: user.companyId, status: 'ACTIVE', expiresAt: { gt: new Date() } },
      select: { id: true, name: true, approvedAt: true, expiresAt: true, lastSeenAt: true },
      orderBy: { approvedAt: 'desc' },
    });
    const off = (await this.settingsOf(user.companyId)).settings.musicOffDevices;
    return { devices: rows.map((row) => ({ ...row, music: !off.includes(row.id) })) };
  }

  // Permite o quita la música en un televisor. La lista guarda solo los que NO la tienen, y se
  // limpia de televisores que ya no están conectados.
  private async setDeviceMusic(companyId: string, deviceId: string, allowed: boolean) {
    const { settings } = await this.settingsOf(companyId);
    const active = await this.prisma.tvDevice.findMany({ where: { companyId, status: 'ACTIVE' }, select: { id: true } });
    const off = new Set(settings.musicOffDevices.filter((id) => active.some((device) => device.id === id)));
    if (allowed) off.delete(deviceId); else off.add(deviceId);
    settings.musicOffDevices = [...off];
    await this.prisma.company.update({ where: { id: companyId }, data: { tvSettings: settings as unknown as Prisma.InputJsonValue } });
  }

  @Put('devices/:id/music')
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  async deviceMusic(@CurrentUser() user: JwtUser, @Param('id') id: string, @Body() body: { allowed?: unknown }) {
    const device = await this.prisma.tvDevice.findFirst({ where: { id, companyId: user.companyId, status: 'ACTIVE' }, select: { id: true } });
    if (!device) throw new NotFoundException('Ese televisor ya no está conectado.');
    await this.setDeviceMusic(user.companyId, device.id, body?.allowed !== false);
    return this.devices(user);
  }

  // Aprueba el código que muestra el televisor: desde aquí ese aparato ve el tablero de
  // esta empresa. El código es de un solo uso y vence a los 2 minutos.
  @Post('devices/approve')
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  async approveDevice(@CurrentUser() user: JwtUser, @Body() body: unknown) {
    const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const code = cleanCode(raw.code);
    if (code.length !== 6) throw new BadRequestException('El código tiene 6 dígitos.');
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
    const now = new Date();
    const active = await this.prisma.tvDevice.count({ where: { companyId: user.companyId, status: 'ACTIVE', expiresAt: { gt: now } } });
    if (active >= TV_MAX_DEVICES) throw new ForbiddenException(`Ya hay ${TV_MAX_DEVICES} televisores conectados. Desconecta uno primero.`);
    // updateMany con el estado en la condición: dos aprobaciones del mismo código no pueden ganar las dos.
    const pending = await this.prisma.tvDevice.findFirst({ where: { code, status: 'PENDING', codeExpiresAt: { gt: now } }, select: { id: true } });
    if (!pending) throw new NotFoundException('Ese código no existe o ya venció. Mira el que aparece ahora en el televisor.');
    const result = await this.prisma.tvDevice.updateMany({
      where: { id: pending.id, code, status: 'PENDING', codeExpiresAt: { gt: now } },
      data: {
        status: 'ACTIVE', companyId: user.companyId, name: name || 'Televisor', code: null, codeExpiresAt: null,
        approvedById: user.sub, approvedAt: now, expiresAt: new Date(now.getTime() + TV_DEVICE_TTL_DAYS * 24 * 3600_000),
      },
    });
    if (result.count === 0) throw new NotFoundException('Ese código no existe o ya venció. Mira el que aparece ahora en el televisor.');
    // Sin permiso de música, ese televisor nunca recibe la lista de canciones.
    await this.setDeviceMusic(user.companyId, pending.id, raw.music !== false);
    return this.devices(user);
  }

  @Delete('devices/:id')
  @Roles(UserRole.OWNER, UserRole.ADMIN)
  async revokeDevice(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    await this.prisma.tvDevice.updateMany({ where: { id, companyId: user.companyId }, data: { status: 'REVOKED' } });
    return this.devices(user);
  }

  // Lo que entró desde `after`, con la misma forma que el evento en vivo del panel. Un
  // televisor conectado con código no abre el canal en vivo (ese canal trae todo lo de la
  // empresa): pregunta aquí cada pocos segundos y con eso anima la llegada y hace sonar el aviso.
  @Get('feed')
  @AllowTvDevice()
  async feed(@CurrentUser() user: JwtUser, @Query('after') after?: string) {
    const now = new Date();
    const parsed = after ? new Date(after) : null;
    const floor = new Date(now.getTime() - 2 * 60_000);
    const since = parsed && !Number.isNaN(parsed.getTime()) && parsed > floor && parsed <= now ? parsed : floor;
    const rows = await this.prisma.message.findMany({
      where: { companyId: user.companyId, direction: 'INBOUND', deleted: false, type: { not: 'CALL' }, createdAt: { gt: since } },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select: {
        id: true, direction: true, type: true, body: true, caption: true, fileName: true, mediaUrl: true, createdAt: true,
        conversation: {
          select: {
            id: true, archived: true, instanceId: true, departmentId: true,
            instance: { select: { id: true, name: true } },
            contact: { select: { name: true, pushName: true, phone: true, waId: true, avatarUrl: true } },
          },
        },
      },
    });
    return {
      now: (rows[rows.length - 1]?.createdAt ?? (parsed && since === parsed ? parsed : now)).toISOString(),
      events: rows.map(({ conversation, mediaUrl, createdAt, ...message }) => ({ message: { ...message, mediaUrl: mediaUrl ? '1' : null }, conversation })),
      musicJump: this.musicJumpOf(user.companyId),
    };
  }

  // Audio de un cliente para que suene en el televisor. Solo audios: es lo único que el
  // tablero reproduce, y un televisor no tiene por qué poder bajar otros archivos.
  // Se entrega en MP3: el navegador de un LG no reproduce el Ogg/Opus de las notas de voz.
  @Get('media/:messageId')
  @AllowTvDevice()
  async media(@CurrentUser() user: JwtUser, @Param('messageId') messageId: string, @Req() req: Request, @Res() res: Response) {
    const key = `${user.companyId}:${messageId}`;
    let mp3 = this.mp3Cache.get(key)?.data;
    if (!mp3) {
      const message = await this.prisma.message.findFirst({
        where: { id: messageId, companyId: user.companyId, type: 'AUDIO', direction: 'INBOUND' },
        select: { mediaUrl: true },
      });
      if (!message?.mediaUrl) throw new NotFoundException('Archivo no encontrado');
      const objectName = message.mediaUrl.split('/').pop() as string;
      const stat = await this.storage.statObject(objectName);
      if (stat.size > TV_AUDIO_MAX_BYTES) throw new BadRequestException('El audio es demasiado grande para el tablero.');
      const chunks: Buffer[] = [];
      for await (const chunk of await this.storage.getObjectStream(objectName)) chunks.push(chunk as Buffer);
      mp3 = await transcodeToMp3(Buffer.concat(chunks));
      // El reproductor pide el archivo por partes: se guarda un momento para no convertirlo en cada pedido.
      const now = Date.now();
      for (const [k, v] of this.mp3Cache) if (v.at < now - 5 * 60_000) this.mp3Cache.delete(k);
      while (this.mp3Cache.size >= 20) this.mp3Cache.delete(this.mp3Cache.keys().next().value as string);
      this.mp3Cache.set(key, { data: mp3, at: now });
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=300');
    const match = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
    if (match && (match[1] || match[2])) {
      const size = mp3.length;
      const suffix = match[1] === '';
      const start = suffix ? Math.max(size - Number(match[2]), 0) : Number(match[1]);
      const end = suffix || !match[2] ? size - 1 : Math.min(Number(match[2]), size - 1);
      if (start > end || start >= size) { res.status(416).setHeader('Content-Range', `bytes */${size}`); res.end(); return; }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      res.setHeader('Content-Length', String(end - start + 1));
      res.end(mp3.subarray(start, end + 1));
      return;
    }
    res.setHeader('Content-Length', String(mp3.length));
    res.end(mp3);
  }

  // Foto de un cliente, para mostrarla en grande al llegar. Como con los audios: solo lo que
  // el tablero enseña (imágenes entrantes), nada de documentos.
  @Get('image/:messageId')
  @AllowTvDevice()
  async image(@CurrentUser() user: JwtUser, @Param('messageId') messageId: string, @Req() req: Request, @Res() res: Response) {
    await streamMessageMedia(this.prisma, this.storage, { id: messageId, companyId: user.companyId, type: 'IMAGE', direction: 'INBOUND' }, req, res);
  }

  // Video de un cliente, para reproducirlo solo al llegar (igual que las fotos).
  @Get('video/:messageId')
  @AllowTvDevice()
  async video(@CurrentUser() user: JwtUser, @Param('messageId') messageId: string, @Req() req: Request, @Res() res: Response) {
    await streamMessageMedia(this.prisma, this.storage, { id: messageId, companyId: user.companyId, type: 'VIDEO', direction: 'INBOUND' }, req, res);
  }

  // `from` = medianoche local de quien mira (igual que el resto del dashboard): "hoy" es el
  // día de Perú, no el de UTC.
  @Get()
  @AllowTvDevice()
  async board(@CurrentUser() user: JwtUser, @Query('from') from?: string) {
    const companyId = user.companyId;
    const { companyName, settings: stored } = await this.settingsOf(companyId);
    // Televisor sin permiso de música: recibe los ajustes sin canciones, como si no existieran.
    const settings = (user.role as string) === TV_DEVICE_ROLE && stored.musicOffDevices.includes(user.sub)
      ? { ...stored, music: { ...stored.music, enabled: false, items: [] } }
      : stored;
    const now = new Date();
    const parsed = from ? new Date(from) : null;
    const dayStart = parsed && !Number.isNaN(parsed.getTime()) && now.getTime() - parsed.getTime() < 48 * 3600_000 && parsed <= now
      ? parsed
      : new Date(now.getTime() - 24 * 3600_000);
    const windowStart = new Date(now.getTime() - settings.windowHours * 3600_000);
    const backlogStart = new Date(Math.min(windowStart.getTime(), now.getTime() - BACKLOG_DAYS * 24 * 3600_000));

    const attendingStart = new Date(now.getTime() - ATTENDING_MINUTES * 60_000);
    const [waitingRows, replyRows, attendingRows, newByUser, firstReply, users, callRows, lines, hourly, totals] = await Promise.all([
      this.waiting(companyId, settings, backlogStart),
      // Respuestas de hoy por chat y origen. Solo una de cada tres lleva usuario (2026-12-30: en
      // soporte, ninguna): el equipo contesta mucho desde el teléfono de la línea.
      this.prisma.$queryRaw<ReplyRow[]>`
        SELECT m."conversationId" AS cid, c."assignedUserId" AS assigned, m."sentByUserId" AS uid, ${ORIGIN_SQL} AS origin, count(*)::int AS n
        FROM "Message" m JOIN "Conversation" c ON c.id = m."conversationId" JOIN "Contact" ct ON ct.id = m."contactId"
        WHERE m."companyId" = ${companyId} AND m.direction = 'OUTBOUND' AND m.type <> 'CALL' AND m.deleted = false
          AND m."createdAt" >= ${dayStart}::timestamp
          ${this.lineFilter(settings, Prisma.sql`m."instanceId"`)} ${this.groupFilter(settings)}
        GROUP BY 1, 2, 3, 4`,
      this.attending(companyId, settings, attendingStart),
      this.prisma.$queryRaw<{ uid: string | null; n: number }[]>`
        SELECT c."assignedUserId" AS uid, count(*)::int AS n
        FROM "Conversation" c JOIN "Contact" ct ON ct.id = c."contactId"
        WHERE c."companyId" = ${companyId} AND c."createdAt" >= ${dayStart}::timestamp
          ${this.lineFilter(settings, Prisma.sql`c."instanceId"`)} ${this.groupFilter(settings)}
        GROUP BY 1`,
      // Primera respuesta: del primer mensaje del cliente hoy a la primera respuesta posterior.
      this.prisma.$queryRaw<{ asked: number; answered: number; median: number | null }[]>`
        WITH p AS (
          SELECT m."conversationId" AS cid, min(m."createdAt") AS entered
          FROM "Message" m JOIN "Contact" ct ON ct.id = m."contactId"
          WHERE m."companyId" = ${companyId} AND m.direction = 'INBOUND' AND m.type <> 'CALL' AND m.deleted = false
            AND m."createdAt" >= ${dayStart}::timestamp
            ${this.lineFilter(settings, Prisma.sql`m."instanceId"`)} ${this.groupFilter(settings)}
          GROUP BY 1
        )
        SELECT count(*)::int AS asked, count(r.at)::int AS answered,
          (percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM r.at - p.entered)))::float8 AS median
        FROM p LEFT JOIN LATERAL (
          SELECT min(m2."createdAt") AS at FROM "Message" m2
          WHERE m2."conversationId" = p.cid AND m2.direction = 'OUTBOUND' AND m2.type <> 'CALL' AND m2."createdAt" > p.entered
        ) r ON true`,
      this.prisma.user.findMany({
        where: { companyId, active: true, role: { not: UserRole.SUPERADMIN } },
        select: { id: true, name: true, role: true },
      }),
      this.prisma.$queryRaw<{ status: string | null; n: number }[]>`
        SELECT m.metadata->>'callStatus' AS status, count(*)::int AS n
        FROM "Message" m
        WHERE m."companyId" = ${companyId} AND m.type = 'CALL' AND m.direction = 'INBOUND' AND m."createdAt" >= ${dayStart}::timestamp
        GROUP BY 1`,
      this.prisma.whatsAppInstance.findMany({
        where: { companyId, active: true, ...(settings.instanceIds.length ? { id: { in: settings.instanceIds } } : {}) },
        select: { id: true, name: true, status: true, provider: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.$queryRaw<{ hour: Date; inbound: number; outbound: number }[]>`
        SELECT date_trunc('hour', m."createdAt") AS hour,
          count(*) FILTER (WHERE m.direction = 'INBOUND')::int AS inbound,
          count(*) FILTER (WHERE m.direction = 'OUTBOUND')::int AS outbound
        FROM "Message" m JOIN "Contact" ct ON ct.id = m."contactId"
        WHERE m."companyId" = ${companyId} AND m.type <> 'CALL' AND m."createdAt" >= ${dayStart}::timestamp
          ${this.lineFilter(settings, Prisma.sql`m."instanceId"`)} ${this.groupFilter(settings)}
        GROUP BY 1 ORDER BY 1`,
      this.prisma.$queryRaw<{ attended: number; newChats: number }[]>`
        SELECT
          (SELECT count(DISTINCT m."conversationId")::int FROM "Message" m JOIN "Contact" ct ON ct.id = m."contactId"
            WHERE m."companyId" = ${companyId} AND m.direction = 'OUTBOUND' AND m.type <> 'CALL' AND m."createdAt" >= ${dayStart}::timestamp
              ${this.lineFilter(settings, Prisma.sql`m."instanceId"`)} ${this.groupFilter(settings)}) AS attended,
          (SELECT count(*)::int FROM "Conversation" c JOIN "Contact" ct ON ct.id = c."contactId"
            WHERE c."companyId" = ${companyId} AND c."createdAt" >= ${dayStart}::timestamp
              ${this.lineFilter(settings, Prisma.sql`c."instanceId"`)} ${this.groupFilter(settings)}) AS "newChats"`,
    ]);

    // La ventana mira el ÚLTIMO mensaje, no el inicio de la espera: quien retoma hoy un chat
    // con un mensaje viejo sin responder tiene que verse, no quedar escondido en el rezago.
    const inWindow = waitingRows.filter((row) => row.lastAt >= windowStart);
    // Cada columna de la sala lleva lo suyo. Antes se mandaban los 60 que más esperaban: con
    // cientos de chats sin contestar eran todos «urgentes» de hace días y lo recién llegado no
    // salía nunca (2026-12-30). En Urgente va primero lo que espera desde hace pocas horas (del
    // más antiguo al más nuevo) y después lo viejo, de lo más reciente a lo más antiguo.
    const warnAt = now.getTime() - settings.warnMinutes * 60_000;
    const urgentAt = now.getTime() - settings.urgentMinutes * 60_000;
    const activeAt = now.getTime() - ACTIVE_WAIT_HOURS * 3600_000;
    const recent = inWindow.filter((row) => row.since.getTime() > warnAt).reverse();
    const pending = inWindow.filter((row) => row.since.getTime() <= warnAt && row.since.getTime() > urgentAt);
    const overdue = inWindow.filter((row) => row.since.getTime() <= urgentAt);
    const urgent = [...overdue.filter((row) => row.since.getTime() >= activeAt), ...overdue.filter((row) => row.since.getTime() < activeAt).reverse()];
    const shown = [...urgent.slice(0, WAITING_PER_COLUMN), ...pending.slice(0, WAITING_PER_COLUMN), ...recent.slice(0, WAITING_PER_COLUMN)];
    const waitingByUser = new Map<string, number>();
    for (const row of inWindow) if (row.assignedUserId) waitingByUser.set(row.assignedUserId, (waitingByUser.get(row.assignedUserId) || 0) + 1);
    // A quién se le cuenta cada respuesta: a quien la escribió en el panel; si salió del
    // teléfono, a quien tiene el chat asignado (no hay otra pista de quién fue).
    const AUTO = '__auto__';
    const NOBODY = '__nobody__';
    const tally = new Map<string, { chats: Set<string>; panel: Set<string>; phone: Set<string>; messages: number }>();
    const slot = (key: string) => {
      let entry = tally.get(key);
      if (!entry) { entry = { chats: new Set(), panel: new Set(), phone: new Set(), messages: 0 }; tally.set(key, entry); }
      return entry;
    };
    for (const row of replyRows) {
      const entry = slot(row.origin === 'auto' ? AUTO : row.origin === 'panel' ? row.uid || NOBODY : row.assigned || NOBODY);
      entry.chats.add(row.cid);
      if (row.origin === 'panel') entry.panel.add(row.cid);
      if (row.origin === 'phone') entry.phone.add(row.cid);
      entry.messages += row.n;
    }
    const attendingByUser = new Map<string, number>();
    for (const row of attendingRows) {
      const key = row.origin === 'auto' ? AUTO : row.origin === 'panel' ? row.uid || NOBODY : row.assigned || NOBODY;
      attendingByUser.set(key, (attendingByUser.get(key) || 0) + 1);
    }
    const newChats = new Map(newByUser.map((row) => [row.uid || NOBODY, row.n]));
    const agentOf = (key: string, name: string, role: string, waiting: number) => ({
      id: key,
      name,
      role,
      attended: tally.get(key)?.chats.size ?? 0,
      fromPanel: tally.get(key)?.panel.size ?? 0,
      fromPhone: tally.get(key)?.phone.size ?? 0,
      messages: tally.get(key)?.messages ?? 0,
      attending: attendingByUser.get(key) ?? 0,
      newChats: newChats.get(key) ?? 0,
      waiting,
    });
    const unassignedWaiting = inWindow.filter((row) => !row.assignedUserId).length;
    const extraRows = [
      agentOf(NOBODY, 'Sin asignar', 'NONE', unassignedWaiting),
      { ...agentOf(AUTO, 'Respuestas automáticas', 'AUTO', 0), newChats: 0 },
    ].filter((row) => row.attended || row.attending || row.waiting || row.newChats);
    const humanAttending = attendingRows.filter((row) => row.origin !== 'auto');
    const calls = { total: 0, answered: 0, missed: 0, declined: 0 };
    for (const row of callRows) {
      calls.total += row.n;
      if (row.status === 'answered') calls.answered += row.n;
      else if (row.status === 'declined') calls.declined += row.n;
      else calls.missed += row.n;
    }

    return {
      serverTime: now.toISOString(),
      companyName,
      settings,
      musicJump: this.musicJumpOf(companyId),
      kpis: {
        waiting: inWindow.length,
        longestSince: (urgent[0] ?? pending[0] ?? recent[recent.length - 1])?.since.toISOString() ?? null,
        unassigned: unassignedWaiting,
        attending: humanAttending.length,
        askedToday: firstReply[0]?.asked ?? 0,
        answeredOfAsked: firstReply[0]?.answered ?? 0,
        firstReplySeconds: firstReply[0]?.median == null ? null : Math.round(firstReply[0].median),
        backlog: waitingRows.length - inWindow.length,
        attendedToday: totals[0]?.attended ?? 0,
        newChatsToday: totals[0]?.newChats ?? 0,
        inboundToday: hourly.reduce((sum, row) => sum + row.inbound, 0),
        outboundToday: hourly.reduce((sum, row) => sum + row.outbound, 0),
      },
      waitingCounts: { urgente: urgent.length, esperando: pending.length, reciente: recent.length },
      waiting: shown.map((row) => ({
        id: row.id,
        instanceId: row.instanceId,
        departmentId: row.departmentId,
        name: row.name || row.pushName || null,
        phone: row.phone,
        avatarUrl: row.avatarUrl,
        isGroup: row.isGroup,
        line: row.line,
        agent: row.agent,
        lastMessageId: row.lastId,
        type: row.type,
        text: row.body || row.caption || row.fileName || null,
        since: row.since.toISOString(),
      })),
      attending: humanAttending.slice(0, ATTENDING_LIMIT).map((row) => ({
        id: row.id,
        name: row.name || row.pushName || null,
        phone: row.phone,
        avatarUrl: row.avatarUrl,
        line: row.line,
        agent: row.origin === 'panel' ? row.senderName : row.assignedName,
        origin: row.origin,
        at: row.at.toISOString(),
      })),
      agents: [
        ...users
          .map((item) => agentOf(item.id, item.name, item.role, waitingByUser.get(item.id) ?? 0))
          .sort((a, b) => b.attended - a.attended || b.attending - a.attending || b.waiting - a.waiting || a.name.localeCompare(b.name)),
        ...extraRows,
      ],
      calls,
      lines,
      hourly: hourly.map((row) => ({ hour: row.hour.toISOString(), inbound: row.inbound, outbound: row.outbound })),
    };
  }

  private lineFilter(settings: TvSettings, column: Prisma.Sql) {
    return settings.instanceIds.length ? Prisma.sql`AND ${column} IN (${Prisma.join(settings.instanceIds)})` : Prisma.empty;
  }

  private groupFilter(settings: TvSettings) {
    return settings.includeGroups ? Prisma.empty : Prisma.sql`AND ct."waId" NOT LIKE '%@g.us'`;
  }

  // "En atención" = el último mensaje del chat es una respuesta nuestra de hace pocos minutos:
  // la conversación sigue viva y alguien la lleva. Es lo que la sala de espera no enseña.
  private attending(companyId: string, settings: TvSettings, since: Date) {
    const departments = settings.departmentIds.length
      ? Prisma.sql`AND c."departmentId" IN (${Prisma.join(settings.departmentIds)})`
      : Prisma.empty;
    return this.prisma.$queryRaw<AttendingRow[]>`
      SELECT c.id, ct.name, ct."pushName", ct.phone, ct."avatarUrl", i.name AS line,
        c."assignedUserId" AS assigned, u.name AS "assignedName", lm.uid, su.name AS "senderName", lm.origin, lm.at
      FROM "Conversation" c
      JOIN "Contact" ct ON ct.id = c."contactId"
      JOIN "WhatsAppInstance" i ON i.id = c."instanceId"
      LEFT JOIN "User" u ON u.id = c."assignedUserId"
      JOIN LATERAL (
        SELECT m.direction, m."sentByUserId" AS uid, m."createdAt" AS at, ${ORIGIN_SQL} AS origin
        FROM "Message" m
        WHERE m."conversationId" = c.id AND m.type <> 'CALL' AND m.deleted = false
        ORDER BY m."createdAt" DESC LIMIT 1
      ) lm ON true
      LEFT JOIN "User" su ON su.id = lm.uid
      WHERE c."companyId" = ${companyId} AND c.archived = false AND c."lastMessageAt" >= ${since}::timestamp
        AND lm.direction = 'OUTBOUND' AND lm.at >= ${since}::timestamp
        ${this.lineFilter(settings, Prisma.sql`c."instanceId"`)} ${departments} ${this.groupFilter(settings)}
      ORDER BY lm.at DESC`;
  }

  // "Sin contestar" = el último mensaje del chat es del cliente. No se puede usar el estado
  // del chat: en la práctica nadie los cierra (2026-12-29: los 2083 de soporte seguían
  // abiertos). `since` = desde cuándo espera: el primer mensaje del cliente después de la
  // última respuesta, sin retroceder más de 12 h desde su último mensaje. Sin ese tope, un
  // «gracias» que nadie contestó hace un mes hacía que el mensaje de hoy contara como una
  // espera de un mes y no saliera en la sala (2026-12-30). Las llamadas no cuentan como
  // mensaje ni como respuesta.
  private waiting(companyId: string, settings: TvSettings, since: Date) {
    const departments = settings.departmentIds.length
      ? Prisma.sql`AND c."departmentId" IN (${Prisma.join(settings.departmentIds)})`
      : Prisma.empty;
    return this.prisma.$queryRaw<WaitingRow[]>`
      SELECT c.id, c."instanceId", c."departmentId", c."assignedUserId",
        ct.name, ct."pushName", ct.phone, ct."avatarUrl", (ct."waId" LIKE '%@g.us') AS "isGroup",
        i.name AS line, u.name AS agent,
        lm.id AS "lastId", lm.type::text AS type, lm.body, lm.caption, lm."fileName", lm.at AS "lastAt", w.since
      FROM "Conversation" c
      JOIN "Contact" ct ON ct.id = c."contactId"
      JOIN "WhatsAppInstance" i ON i.id = c."instanceId"
      LEFT JOIN "User" u ON u.id = c."assignedUserId"
      JOIN LATERAL (
        SELECT m.id, m.type, m.body, m.caption, m."fileName", m.direction, m."createdAt" AS at
        FROM "Message" m
        WHERE m."conversationId" = c.id AND m.type <> 'CALL' AND m.deleted = false
        ORDER BY m."createdAt" DESC LIMIT 1
      ) lm ON true
      JOIN LATERAL (
        SELECT min(m2."createdAt") AS since
        FROM "Message" m2
        WHERE m2."conversationId" = c.id AND m2.direction = 'INBOUND' AND m2.type <> 'CALL' AND m2.deleted = false
          AND m2."createdAt" > GREATEST(coalesce((
            SELECT max(m3."createdAt") FROM "Message" m3
            WHERE m3."conversationId" = c.id AND m3.direction = 'OUTBOUND' AND m3.type <> 'CALL'
          ), '-infinity'::timestamp), lm.at - interval '12 hours')
      ) w ON true
      WHERE c."companyId" = ${companyId} AND c.archived = false AND c.status IN ('OPEN', 'PENDING')
        AND c."lastMessageAt" >= ${since}::timestamp
        AND lm.direction = 'INBOUND' AND w.since IS NOT NULL
        ${this.lineFilter(settings, Prisma.sql`c."instanceId"`)} ${departments} ${this.groupFilter(settings)}
      ORDER BY w.since ASC`;
  }
}
