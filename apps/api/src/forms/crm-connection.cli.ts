// Conecta una empresa con un CRM para «Formularios». Se corre a mano en el servidor:
//
//   node apps/api/dist/forms/crm-connection.cli.js list
//   node apps/api/dist/forms/crm-connection.cli.js add <slug-empresa> <nombre> <https://url-del-crm>
//   node apps/api/dist/forms/crm-connection.cli.js off <id>
//
// `add` sobre un nombre que ya existe le cambia las claves (conserva el id). Imprime lo que va
// en el .env del CRM: del token solo sale su SHA-256; el token queda cifrado aquí.
import { createHash, randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { encryptApiSecret } from '../common/utils/secret';

export function crmBaseUrl(value: string): string {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('La dirección del CRM debe empezar con https://');
  if (url.username || url.search || url.hash) throw new Error('La dirección del CRM no debe llevar usuario ni parámetros');
  return url.href.replace(/\/+$/, '');
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const prisma = new PrismaClient();
  try {
    if (command === 'list') {
      const rows = await prisma.crmConnection.findMany({ include: { company: { select: { slug: true } } }, orderBy: { createdAt: 'asc' } });
      for (const row of rows) console.log([row.id, row.company.slug, row.name, row.baseUrl, row.active ? 'activa' : 'apagada'].join('  '));
      if (!rows.length) console.log('Sin conexiones');
    } else if (command === 'add' && args.length === 3) {
      if (!process.env.CREDENTIAL_ENCRYPTION_KEY) throw new Error('Falta CREDENTIAL_ENCRYPTION_KEY en el entorno');
      const [slug, name, address] = args;
      const baseUrl = crmBaseUrl(address);
      const company = await prisma.company.findUnique({ where: { slug }, select: { id: true } });
      if (!company) throw new Error(`No existe la empresa «${slug}»`);
      const token = randomBytes(36).toString('base64url');
      const secret = randomBytes(36).toString('base64url');
      const data = { baseUrl, tokenEncrypted: encryptApiSecret(token), secretEncrypted: encryptApiSecret(secret), active: true };
      const row = await prisma.crmConnection.upsert({
        where: { companyId_name: { companyId: company.id, name } },
        update: data,
        create: { companyId: company.id, name, ...data },
      });
      console.log(`# .env del CRM «${name}»`);
      console.log(`BRAINWSP_CRM_TOKEN_SHA256=${createHash('sha256').update(token).digest('hex')}`);
      console.log('BRAINWSP_CRM_URL=<dirección pública de la API de BrainWSP, sin /api>');
      console.log(`BRAINWSP_CRM_CONEXION_ID=${row.id}`);
      console.log(`BRAINWSP_CRM_SECRETO=${secret}`);
    } else if (command === 'off' && args.length === 1) {
      await prisma.crmConnection.update({ where: { id: args[0] }, data: { active: false } });
      console.log('Apagada');
    } else {
      console.error('Uso: list | add <slug-empresa> <nombre> <url-del-crm> | off <id>');
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
}
