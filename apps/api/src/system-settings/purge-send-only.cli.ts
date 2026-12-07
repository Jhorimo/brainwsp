import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { MediaDedupService } from './media-dedup.service';
import { SystemSettingsService } from './system-settings.service';

// Limpieza de las empresas "solo envío" ya, sin esperar a la tarea de las 4:30. Muestra qué
// se borraría; con `--apply` borra de verdad. Uso en el servidor (contenedor de la API):
//   node apps/api/dist/system-settings/purge-send-only.cli.js           # solo cuenta
//   node apps/api/dist/system-settings/purge-send-only.cli.js --apply   # borrar
async function main() {
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaService();
  try {
    const companies = await prisma.company.findMany({ where: { sendOnly: true }, select: { id: true, name: true } });
    if (companies.length === 0) {
      console.log('No hay ninguna empresa en modo solo envío (se activa en /admin/clients).');
      return;
    }
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    for (const company of companies) {
      const where = { companyId: company.id, OR: [{ direction: 'INBOUND' as const }, { createdAt: { lt: cutoff } }] };
      const [messages, withFile] = await Promise.all([
        prisma.message.count({ where }),
        prisma.message.count({ where: { ...where, mediaUrl: { not: null } } }),
      ]);
      console.log(`${company.name}: ${messages} mensajes a borrar, ${withFile} con archivo`);
    }
    if (!apply) {
      console.log('\nSOLO CONTEO (no se borró nada). Para borrar: agregar --apply');
      return;
    }
    const storage = new StorageService();
    const service = new SystemSettingsService(prisma, storage, new MediaDedupService(prisma, storage));
    const failed = await service.purgeSendOnly();
    if (failed.length) {
      console.log(`\nBORRADO INCOMPLETO: falló en ${failed.join(', ')} (ver el error arriba). Se puede volver a lanzar: retoma donde quedó.`);
      process.exitCode = 1;
      return;
    }
    console.log('\nBORRADO TERMINADO');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
