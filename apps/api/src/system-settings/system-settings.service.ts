import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { MessageDirection, MessageStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { MediaDedupService, objectNameFromUrl } from './media-dedup.service';

const SETTINGS_ROW_ID = 1;
const SEND_ONLY_KEEP_DAYS = 7;
const SEND_ONLY_BATCH = 2000;
const SEND_ONLY_CHAT_BATCH = 500;

@Injectable()
export class SystemSettingsService {
  private readonly logger = new Logger(SystemSettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly dedup: MediaDedupService,
  ) {}

  // Fila unica (id fijo): si nunca se configuro nada, la crea con los valores por
  // defecto del schema (7 dias, 64MB) en vez de que el resto de la app tenga que andar
  // manejando "aun no existe" en cada lugar que lee estos ajustes.
  async get() {
    return this.prisma.systemSettings.upsert({
      where: { id: SETTINGS_ROW_ID },
      update: {},
      create: { id: SETTINGS_ROW_ID },
    });
  }

  async update(patch: { mediaRetentionDays?: number; maxMediaSizeBytes?: number }) {
    return this.prisma.systemSettings.upsert({
      where: { id: SETTINGS_ROW_ID },
      update: patch,
      create: { id: SETTINGS_ROW_ID, ...patch },
    });
  }

  // Reusado por el worker via Prisma directo (mismo esquema, otro proceso) para el
  // limite en la descarga entrante — aca solo se usa para el envio saliente del panel.
  async maxMediaSizeBytes(): Promise<number> {
    const settings = await this.get();
    return settings.maxMediaSizeBytes;
  }

  // Una fila por archivo real en MinIO, no por mensaje: desde la unión de duplicados el
  // mismo archivo puede estar en muchos chats y antes aparecía repetido en la lista.
  // fileSize null se excluye a proposito: Postgres ordena NULL primero en un
  // "ORDER BY ... DESC" (no al final como uno esperaria), asi que sin este filtro los
  // 10 primeros eran mensajes SIN peso registrado (bug de larga data: gran parte de los
  // documentos/audios nunca guardo su fileSize al recibirse), no los realmente pesados.
  async heaviestFiles() {
    const rows = await this.prisma.$queryRaw<{ id: string; fileName: string | null; fileSize: number; type: string; createdAt: Date; uses: number; companies: string | null }[]>`
      SELECT (array_agg(m.id ORDER BY m."createdAt" DESC))[1] AS id,
             (array_agg(m."fileName" ORDER BY m."createdAt" DESC))[1] AS "fileName",
             max(m."fileSize")::float8 AS "fileSize",
             (array_agg(m.type::text ORDER BY m."createdAt" DESC))[1] AS type,
             max(m."createdAt") AS "createdAt",
             count(*)::int AS uses,
             string_agg(DISTINCT c.name, ', ') AS companies
      FROM "Message" m JOIN "Company" c ON c.id = m."companyId"
      WHERE m."mediaUrl" IS NOT NULL AND m."fileSize" IS NOT NULL
      GROUP BY m."mediaUrl"
      ORDER BY max(m."fileSize") DESC
      LIMIT 10`;
    return rows.map(({ companies, ...row }) => ({ ...row, company: companies ? { name: companies } : null }));
  }

  // Borra el archivo real: se quita de todos los mensajes que lo comparten (desde la unión
  // de duplicados pueden ser muchos chats) y se elimina de MinIO, salvo que lo siga usando
  // algo que no es un mensaje (respuesta rápida, sticker guardado, flujo…).
  async deleteFile(messageId: string) {
    return this.dedup.exclusive(async () => {
      const message = await this.prisma.message.findUniqueOrThrow({
        where: { id: messageId },
        select: { mediaUrl: true },
      });
      if (!message.mediaUrl) return { ok: true, messages: 0 };
      const sharing = await this.prisma.message.findMany({ where: { mediaUrl: message.mediaUrl }, select: { id: true } });
      const ids = sharing.map((m) => m.id);
      const unused = await this.dedup.unreferencedObjects([objectNameFromUrl(message.mediaUrl)], ids);
      await this.storage.removeObjects(unused);
      const { count } = await this.prisma.message.updateMany({ where: { id: { in: ids } }, data: { mediaUrl: null } });
      return { ok: true, messages: count };
    });
  }

  // Reemplaza al script manual /root/mipse/brainwsp/purgar-media-vieja.sh (armado y
  // probado el 2026-09-11, nunca activado en el cron del servidor a pedido del usuario):
  // ahora vive dentro de la app, lee el valor configurado en vez de un "7 dias" fijo, y
  // corre solo sin depender de un cron externo por SSH. Criterio: todo lo que no sea
  // IMAGE ni PDF, mas viejo que el limite configurado, se borra de MinIO y se limpia
  // mediaUrl para no volver a seleccionarlo el dia siguiente. Los PDF se conservan (son
  // cotizaciones/facturas que los clientes vuelven a abrir semanas despues); el superadmin
  // los borra a mano desde el panel si hace falta espacio.
  @Cron('30 4 * * *')
  async purgeOldMedia() {
    await this.dedup.exclusive(() => this.purgeOldMediaUnlocked());
    await this.purgeSendOnly();
  }

  // Empresas "solo envío" (Company.sendOnly): líneas que solo mandan por API y cuyos chats no
  // mira nadie. Se borra TODO lo recibido y lo enviado con más de SEND_ONLY_KEEP_DAYS (el
  // envío reciente se conserva: el worker lo necesita para reintentos y la API para informar
  // el estado). Por tandas, y el archivo solo se borra de MinIO si ya no lo usa nadie más.
  // Devuelve las empresas cuya limpieza falló (vacío = todo bien), para que quien la lanza
  // a mano no dé por terminado un borrado que se cortó a medias.
  async purgeSendOnly(): Promise<string[]> {
    return this.dedup.exclusive(async () => {
      const failed: string[] = [];
      const companies = await this.prisma.company.findMany({ where: { sendOnly: true }, select: { id: true, name: true } });
      for (const company of companies) {
        try {
          await this.purgeSendOnlyCompany(company);
        } catch (error) {
          failed.push(company.name);
          this.logger.error(`solo envío: falló la limpieza de ${company.name} — ${error instanceof Error ? error.message : error}`);
        }
      }
      return failed;
    });
  }

  private async purgeSendOnlyCompany(company: { id: string; name: string }) {
    const cutoff = new Date(Date.now() - SEND_ONLY_KEEP_DAYS * 24 * 60 * 60 * 1000);
    const where = {
      companyId: company.id,
      OR: [{ direction: MessageDirection.INBOUND }, { createdAt: { lt: cutoff } }],
      status: { notIn: [MessageStatus.QUEUED, MessageStatus.PROCESSING] },
    };
    let messages = 0;
    let files = 0;
    for (;;) {
      const batch = await this.prisma.message.findMany({ where, select: { id: true, mediaUrl: true }, take: SEND_ONLY_BATCH });
      if (batch.length === 0) break;
      const ids = batch.map((m) => m.id);
      const objectNames = batch.filter((m) => m.mediaUrl).map((m) => objectNameFromUrl(m.mediaUrl as string));
      if (objectNames.length) {
        const unused = await this.dedup.unreferencedObjects(objectNames, ids);
        await this.storage.removeObjects(unused);
        files += unused.length;
      }
      const { count } = await this.prisma.message.deleteMany({ where: { id: { in: ids } } });
      messages += count;
      if (count === 0) break;
    }
    // Chats que quedaron vacíos (con una hora de margen: un envío nuevo crea el chat antes
    // que su mensaje). Por tandas: borrar decenas de miles de chats en una sola sentencia
    // superaba el tiempo máximo de la base (2026-12-07) y no se borraba ninguno.
    const emptyBefore = new Date(Date.now() - 60 * 60 * 1000);
    let conversations = 0;
    for (;;) {
      const empty = await this.prisma.conversation.findMany({
        where: { companyId: company.id, messages: { none: {} }, updatedAt: { lt: emptyBefore } },
        select: { id: true },
        take: SEND_ONLY_CHAT_BATCH,
      });
      if (empty.length === 0) break;
      const { count } = await this.prisma.conversation.deleteMany({
        where: { id: { in: empty.map((c) => c.id) }, messages: { none: {} } },
      });
      conversations += count;
      if (count === 0) break;
    }
    this.logger.log(`solo envío: ${company.name} — ${messages} mensajes, ${files} archivos y ${conversations} chats vacíos borrados`);
  }

  private async purgeOldMediaUnlocked() {
    const { mediaRetentionDays } = await this.get();
    const cutoff = new Date(Date.now() - mediaRetentionDays * 24 * 60 * 60 * 1000);

    // El filtro de PDF se hace en JS y no con NOT{...} de Prisma: mimeType y fileName pueden
    // ser NULL (los envios por API no siempre traen mimeType) y un NOT sobre NULL excluiria
    // por error de la purga documentos que si deben borrarse.
    const candidates = await this.prisma.message.findMany({
      where: { mediaUrl: { not: null }, type: { not: 'IMAGE' }, createdAt: { lt: cutoff } },
      select: { id: true, mediaUrl: true, type: true, mimeType: true, fileName: true },
    });
    const toPurge = candidates.filter((m) => !(m.type === 'DOCUMENT' && (m.mimeType === 'application/pdf' || m.fileName?.toLowerCase().endsWith('.pdf'))));

    if (toPurge.length === 0) {
      this.logger.log('purga de media: nada que purgar');
      return;
    }

    // Un archivo compartido con un mensaje que no se purga (una imagen o PDF idéntico, un
    // reenvío reciente) o con un sticker/flujo se conserva: solo se quita de estos mensajes.
    const objectNames = toPurge.map((m) => objectNameFromUrl(m.mediaUrl as string));
    let removed = 0;
    try {
      const unused = await this.dedup.unreferencedObjects(objectNames, toPurge.map((m) => m.id));
      await this.storage.removeObjects(unused);
      removed = unused.length;
    } catch (error) {
      this.logger.error(`purga de media: fallo el borrado en MinIO, no se toca la base — ${error instanceof Error ? error.message : error}`);
      return;
    }

    const { count } = await this.prisma.message.updateMany({
      where: { id: { in: toPurge.map((m) => m.id) } },
      data: { mediaUrl: null },
    });
    this.logger.log(`purga de media: ${count} mensajes sin archivo, ${removed} archivos borrados del disco (retencion: ${mediaRetentionDays} dias)`);
  }
}
