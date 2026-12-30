// Vuelve a cifrar con CREDENTIAL_ENCRYPTION_KEY lo que se cifró con CREDENTIAL_ENCRYPTION_KEY_PREVIOUS.
// Se corre a mano en el servidor (ver docs/SECURITY.md). Nunca muestra valores.
//
//   node apps/api/dist/common/credential-key.cli.js check   → solo cuenta, no cambia nada
//   node apps/api/dist/common/credential-key.cli.js apply   → vuelve a cifrar; se puede repetir
import { PrismaClient } from '@prisma/client';
import { credentialKeys, decryptWithKey, encryptApiSecret, FALLBACK_ENCRYPTION_KEY } from './utils/secret';

type Row = { id: string | number; value: string | null };
type Column = {
  name: string;
  read: (prisma: PrismaClient) => Promise<Row[]>;
  // Solo si sigue valiendo lo que se leyó: el api puede renovar un token mientras esto corre.
  write: (prisma: PrismaClient, id: Row['id'], from: string, to: string) => Promise<{ count: number }>;
};

// Toda columna que use encryptApiSecret va aquí (lo comprueba credential-key.test.ts).
export const COLUMNS: Column[] = [
  {
    name: 'ApiCredential.authKeyEncrypted',
    read: async (p) => (await p.apiCredential.findMany({ select: { id: true, authKeyEncrypted: true } })).map((r) => ({ id: r.id, value: r.authKeyEncrypted })),
    write: (p, id, from, to) => p.apiCredential.updateMany({ where: { id: String(id), authKeyEncrypted: from }, data: { authKeyEncrypted: to } }),
  },
  {
    name: 'GoogleCalendarIntegration.accessToken',
    read: async (p) => (await p.googleCalendarIntegration.findMany({ select: { companyId: true, accessToken: true } })).map((r) => ({ id: r.companyId, value: r.accessToken })),
    write: (p, id, from, to) => p.googleCalendarIntegration.updateMany({ where: { companyId: String(id), accessToken: from }, data: { accessToken: to } }),
  },
  {
    name: 'GoogleCalendarIntegration.refreshToken',
    read: async (p) => (await p.googleCalendarIntegration.findMany({ select: { companyId: true, refreshToken: true } })).map((r) => ({ id: r.companyId, value: r.refreshToken })),
    write: (p, id, from, to) => p.googleCalendarIntegration.updateMany({ where: { companyId: String(id), refreshToken: from }, data: { refreshToken: to } }),
  },
  {
    name: 'SystemSettings.smtpPassEnc',
    read: async (p) => (await p.systemSettings.findMany({ select: { id: true, smtpPassEnc: true } })).map((r) => ({ id: r.id, value: r.smtpPassEnc })),
    write: (p, id, from, to) => p.systemSettings.updateMany({ where: { id: Number(id), smtpPassEnc: from }, data: { smtpPassEnc: to } }),
  },
  {
    name: 'CrmConnection.tokenEncrypted',
    read: async (p) => (await p.crmConnection.findMany({ select: { id: true, tokenEncrypted: true } })).map((r) => ({ id: r.id, value: r.tokenEncrypted })),
    write: (p, id, from, to) => p.crmConnection.updateMany({ where: { id: String(id), tokenEncrypted: from }, data: { tokenEncrypted: to } }),
  },
  {
    name: 'CrmConnection.secretEncrypted',
    read: async (p) => (await p.crmConnection.findMany({ select: { id: true, secretEncrypted: true } })).map((r) => ({ id: r.id, value: r.secretEncrypted })),
    write: (p, id, from, to) => p.crmConnection.updateMany({ where: { id: String(id), secretEncrypted: from }, data: { secretEncrypted: to } }),
  },
];

// `plain` solo cuando hay que volver a cifrarlo.
export function classify(value: string, [current, previous]: string[]): { state: 'al día' | 'pendiente' | 'ilegible'; plain?: string } {
  try { decryptWithKey(value, current); return { state: 'al día' }; } catch { /* sigue */ }
  if (previous) try { return { state: 'pendiente', plain: decryptWithKey(value, previous) }; } catch { /* sigue */ }
  return { state: 'ilegible' };
}

export async function run(prisma: PrismaClient, apply: boolean, log: (line: string) => void = console.log) {
  const keys = credentialKeys();
  const total = { pending: 0, unreadable: 0 };
  for (const column of COLUMNS) {
    let ok = 0, done = 0, pending = 0;
    const unreadable: Row['id'][] = [];
    for (const row of await column.read(prisma)) {
      if (!row.value) continue;
      const { state, plain } = classify(row.value, keys);
      if (state === 'al día') ok++;
      else if (state === 'ilegible') unreadable.push(row.id);
      else if (apply && (await column.write(prisma, row.id, row.value, encryptApiSecret(plain!))).count) done++;
      else pending++;
    }
    log(`${column.name}: ${ok} al día, ${apply ? `${done} cifrados de nuevo, ` : ''}${pending} pendientes, ${unreadable.length} ilegibles${unreadable.length ? ` (${unreadable.join(', ')})` : ''}`);
    total.pending += pending;
    total.unreadable += unreadable.length;
  }
  return total;
}

async function main() {
  const command = process.argv[2];
  if (command !== 'check' && command !== 'apply') throw new Error('Uso: check | apply');
  const [current, previous] = credentialKeys();
  const fallback = current === FALLBACK_ENCRYPTION_KEY;
  if (command === 'apply' && fallback) throw new Error('Falta CREDENTIAL_ENCRYPTION_KEY en el entorno');
  console.log(`Clave en uso: ${fallback ? 'la de reserva del código (sin CREDENTIAL_ENCRYPTION_KEY)' : 'CREDENTIAL_ENCRYPTION_KEY'}. Clave anterior: ${previous ? 'sí' : 'no'}.`);
  const prisma = new PrismaClient();
  try {
    const { pending, unreadable } = await run(prisma, command === 'apply');
    if (pending) console.log(command === 'apply' ? 'Cambiaron mientras se cifraban: vuelve a correr apply.' : 'Hay pendientes: corre apply.');
    if (unreadable) console.log('Los ilegibles no abren con ninguna de las dos claves; no se tocaron.');
    if (unreadable || (command === 'apply' && pending)) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
}
