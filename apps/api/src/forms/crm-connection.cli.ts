// Conecta la plataforma con un CRM para «Formularios». Se corre a mano en el servidor:
//
//   node apps/api/dist/forms/crm-connection.cli.js list
//   node apps/api/dist/forms/crm-connection.cli.js add <nombre> <https://url-del-crm> <https://url-de-esta-api> <archivo>
//   node apps/api/dist/forms/crm-connection.cli.js off <id>
//
// `add` deja en <archivo> (nuevo, permisos 600) las líneas para el .env del CRM; en pantalla no
// sale ningún secreto. Del token solo se escribe su SHA-256; el token queda cifrado aquí. Sobre un
// nombre que ya existe cambia las claves y conserva el id y las cuentas habilitadas.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { encryptApiSecret } from '../common/utils/secret';

export function serverUrl(value: string): string {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('Las direcciones deben empezar con https://');
  if (url.username || url.search || url.hash) throw new Error('Las direcciones no deben llevar usuario ni parámetros');
  return url.href.replace(/\/+$/, '');
}

export async function add(prisma: PrismaClient, name: string, crmAddress: string, apiAddress: string, file: string) {
  if (!process.env.CREDENTIAL_ENCRYPTION_KEY) throw new Error('Falta CREDENTIAL_ENCRYPTION_KEY en el entorno');
  const baseUrl = serverUrl(crmAddress);
  // El CRM le añade /api.
  const apiUrl = serverUrl(apiAddress).replace(/\/api$/, '');
  const id = (await prisma.crmConnection.findUnique({ where: { name }, select: { id: true } }))?.id ?? randomUUID();
  const token = randomBytes(36).toString('base64url');
  const secret = randomBytes(36).toString('base64url');
  // Primero el archivo: si no se puede escribir (o ya existe), las claves actuales siguen valiendo.
  writeFileSync(file, [
    `BRAINWSP_CRM_TOKEN_SHA256=${createHash('sha256').update(token).digest('hex')}`,
    `BRAINWSP_CRM_URL=${apiUrl}`,
    `BRAINWSP_CRM_CONEXION_ID=${id}`,
    `BRAINWSP_CRM_SECRETO=${secret}`,
    '',
  ].join('\n'), { mode: 0o600, flag: 'wx' });
  try {
    const data = { baseUrl, tokenEncrypted: encryptApiSecret(token), secretEncrypted: encryptApiSecret(secret), active: true };
    await prisma.crmConnection.upsert({ where: { name }, update: data, create: { id, name, ...data } });
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  }
  return id;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const prisma = new PrismaClient();
  try {
    if (command === 'list') {
      const rows = await prisma.crmConnection.findMany({ include: { _count: { select: { users: true } } }, orderBy: { createdAt: 'asc' } });
      for (const row of rows) console.log([row.id, row.name, row.baseUrl, row.active ? 'activa' : 'apagada', `${row._count.users} cuentas`].join('  '));
      if (!rows.length) console.log('Sin conexiones');
    } else if (command === 'add' && args.length === 4) {
      const [name, crm, api, file] = args;
      const id = await add(prisma, name, crm, api, file);
      console.log(`Conexión «${name}»: ${id}`);
      console.log(`Líneas para el .env de ese CRM en ${file}. Cópialas y borra el archivo.`);
    } else if (command === 'off' && args.length === 1) {
      await prisma.crmConnection.update({ where: { id: args[0] }, data: { active: false } });
      console.log('Apagada');
    } else {
      console.error('Uso: list | add <nombre> <url-del-crm> <url-de-esta-api> <archivo> | off <id>');
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    const exists = (error as NodeJS.ErrnoException)?.code === 'EEXIST';
    console.error(exists ? 'El archivo ya existe: usa otro o bórralo.' : error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
