import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, UserRole } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import type { JwtUser } from '../common/types/jwt-user';
import { PrismaService } from '../prisma/prisma.service';
import { normalizeTvSettings, type TvSettings } from './tv-settings';

// Cuánto hacia atrás se cuenta el "rezago" (chats sin contestar más viejos que la ventana de
// la sala de espera). Más allá es historia que nadie va a atender desde el televisor.
const BACKLOG_DAYS = 30;
const WAITING_LIMIT = 60;

type WaitingRow = {
  id: string; instanceId: string; departmentId: string | null; assignedUserId: string | null;
  name: string | null; pushName: string | null; phone: string | null; avatarUrl: string | null; isGroup: boolean;
  line: string; agent: string | null; lastId: string; type: string; body: string | null; caption: string | null; fileName: string | null;
  since: Date;
};

// Tablero para el televisor de la oficina (/tv). Muestra datos de toda la empresa, así que es
// solo para quien no está restringido por área. Una sola consulta devuelve todo lo que pinta
// la pantalla: el TV la repite cada pocos segundos.
@ApiTags('Dashboard')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.ADMIN, UserRole.SUPERVISOR)
@Controller('dashboard/tv')
export class TvController {
  constructor(private readonly prisma: PrismaService) {}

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
    await this.prisma.company.update({ where: { id: user.companyId }, data: { tvSettings: settings as unknown as Prisma.InputJsonValue } });
    return { settings };
  }

  // `from` = medianoche local de quien mira (igual que el resto del dashboard): "hoy" es el
  // día de Perú, no el de UTC.
  @Get()
  async board(@CurrentUser() user: JwtUser, @Query('from') from?: string) {
    const companyId = user.companyId;
    const { companyName, settings } = await this.settingsOf(companyId);
    const now = new Date();
    const parsed = from ? new Date(from) : null;
    const dayStart = parsed && !Number.isNaN(parsed.getTime()) && now.getTime() - parsed.getTime() < 48 * 3600_000 && parsed <= now
      ? parsed
      : new Date(now.getTime() - 24 * 3600_000);
    const windowStart = new Date(now.getTime() - settings.windowHours * 3600_000);
    const backlogStart = new Date(Math.min(windowStart.getTime(), now.getTime() - BACKLOG_DAYS * 24 * 3600_000));

    const [waitingRows, agentRows, users, callRows, lines, hourly, totals] = await Promise.all([
      this.waiting(companyId, settings, backlogStart),
      this.prisma.$queryRaw<{ uid: string; chats: number; messages: number }[]>`
        SELECT m."sentByUserId" AS uid, count(DISTINCT m."conversationId")::int AS chats, count(*)::int AS messages
        FROM "Message" m
        WHERE m."companyId" = ${companyId} AND m."sentByUserId" IS NOT NULL AND m."createdAt" >= ${dayStart}::timestamp
        GROUP BY 1`,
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

    const inWindow = waitingRows.filter((row) => row.since >= windowStart);
    const waitingByUser = new Map<string, number>();
    for (const row of inWindow) if (row.assignedUserId) waitingByUser.set(row.assignedUserId, (waitingByUser.get(row.assignedUserId) || 0) + 1);
    const perf = new Map(agentRows.map((row) => [row.uid, row]));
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
      kpis: {
        waiting: inWindow.length,
        longestSince: inWindow[0]?.since.toISOString() ?? null,
        unassigned: inWindow.filter((row) => !row.assignedUserId).length,
        backlog: waitingRows.length - inWindow.length,
        attendedToday: totals[0]?.attended ?? 0,
        newChatsToday: totals[0]?.newChats ?? 0,
        inboundToday: hourly.reduce((sum, row) => sum + row.inbound, 0),
        outboundToday: hourly.reduce((sum, row) => sum + row.outbound, 0),
      },
      waiting: inWindow.slice(0, WAITING_LIMIT).map((row) => ({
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
      agents: users
        .map((item) => ({
          id: item.id,
          name: item.name,
          role: item.role,
          attended: perf.get(item.id)?.chats ?? 0,
          messages: perf.get(item.id)?.messages ?? 0,
          waiting: waitingByUser.get(item.id) ?? 0,
        }))
        .sort((a, b) => b.attended - a.attended || b.waiting - a.waiting || a.name.localeCompare(b.name)),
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

  // "Sin contestar" = el último mensaje del chat es del cliente. No se puede usar el estado
  // del chat: en la práctica nadie los cierra (2026-12-29: los 2083 de soporte seguían
  // abiertos). `since` = desde cuándo espera: el primer mensaje del cliente después de la
  // última respuesta. Las llamadas no cuentan como mensaje ni como respuesta.
  private waiting(companyId: string, settings: TvSettings, since: Date) {
    const departments = settings.departmentIds.length
      ? Prisma.sql`AND c."departmentId" IN (${Prisma.join(settings.departmentIds)})`
      : Prisma.empty;
    return this.prisma.$queryRaw<WaitingRow[]>`
      SELECT c.id, c."instanceId", c."departmentId", c."assignedUserId",
        ct.name, ct."pushName", ct.phone, ct."avatarUrl", (ct."waId" LIKE '%@g.us') AS "isGroup",
        i.name AS line, u.name AS agent,
        lm.id AS "lastId", lm.type::text AS type, lm.body, lm.caption, lm."fileName", w.since
      FROM "Conversation" c
      JOIN "Contact" ct ON ct.id = c."contactId"
      JOIN "WhatsAppInstance" i ON i.id = c."instanceId"
      LEFT JOIN "User" u ON u.id = c."assignedUserId"
      JOIN LATERAL (
        SELECT m.id, m.type, m.body, m.caption, m."fileName", m.direction
        FROM "Message" m
        WHERE m."conversationId" = c.id AND m.type <> 'CALL' AND m.deleted = false
        ORDER BY m."createdAt" DESC LIMIT 1
      ) lm ON true
      JOIN LATERAL (
        SELECT min(m2."createdAt") AS since
        FROM "Message" m2
        WHERE m2."conversationId" = c.id AND m2.direction = 'INBOUND' AND m2.type <> 'CALL' AND m2.deleted = false
          AND m2."createdAt" > coalesce((
            SELECT max(m3."createdAt") FROM "Message" m3
            WHERE m3."conversationId" = c.id AND m3.direction = 'OUTBOUND' AND m3.type <> 'CALL'
          ), '-infinity'::timestamp)
      ) w ON true
      WHERE c."companyId" = ${companyId} AND c.archived = false AND c.status IN ('OPEN', 'PENDING')
        AND c."lastMessageAt" >= ${since}::timestamp
        AND lm.direction = 'INBOUND' AND w.since IS NOT NULL
        ${this.lineFilter(settings, Prisma.sql`c."instanceId"`)} ${departments} ${this.groupFilter(settings)}
      ORDER BY w.since ASC`;
  }
}
