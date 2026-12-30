import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { createResumeToken, verifyResumeToken } from '../widget/resume-token';
import { classify, COLUMNS, run } from './credential-key.cli';
import { decryptApiSecret, encryptApiSecret, FALLBACK_ENCRYPTION_KEY } from './utils/secret';

function use(current?: string, previous?: string) {
  for (const [name, value] of [['CREDENTIAL_ENCRYPTION_KEY', current], ['CREDENTIAL_ENCRYPTION_KEY_PREVIOUS', previous]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}
beforeEach(() => use());

test('al cambiar de clave se sigue leyendo lo anterior y se escribe con la nueva', () => {
  const old = encryptApiSecret('dato');
  use('nueva');
  assert.throws(() => decryptApiSecret(old));
  use('nueva', FALLBACK_ENCRYPTION_KEY);
  assert.equal(decryptApiSecret(old), 'dato');
  const fresh = encryptApiSecret('dato 2');
  use('nueva');
  assert.equal(decryptApiSecret(fresh), 'dato 2');
});

test('los enlaces de correos ya enviados valen mientras esté la clave anterior', () => {
  const link = createResumeToken('empresa', 'contacto');
  use('nueva', FALLBACK_ENCRYPTION_KEY);
  assert.equal(verifyResumeToken('empresa', link), 'contacto');
  assert.equal(verifyResumeToken('otra', link), null);
  assert.notEqual(createResumeToken('empresa', 'contacto'), link);
  use('nueva');
  assert.equal(verifyResumeToken('empresa', link), null);
});

test('distingue al día, pendiente e ilegible', () => {
  const old = encryptApiSecret('dato');
  use('nueva');
  const fresh = encryptApiSecret('dato');
  assert.deepEqual(classify(old, ['nueva', FALLBACK_ENCRYPTION_KEY]), { state: 'pendiente', plain: 'dato' });
  assert.deepEqual(classify(fresh, ['nueva', FALLBACK_ENCRYPTION_KEY]), { state: 'al día' });
  assert.equal(classify(old, ['nueva']).state, 'ilegible');
  assert.equal(classify('basura', ['nueva', 'otra']).state, 'ilegible');
});

test('check no escribe; apply cifra una vez y no pisa lo que cambió entre medias', async () => {
  const rows = [{ id: 'a', authKeyEncrypted: encryptApiSecret('uno') }, { id: 'b', authKeyEncrypted: encryptApiSecret('dos') }, { id: 'c', authKeyEncrypted: null }];
  use('nueva', FALLBACK_ENCRYPTION_KEY);
  let writes = 0;
  const empty = { findMany: async () => [] };
  const prisma = {
    googleCalendarIntegration: empty, systemSettings: empty, crmConnection: empty,
    apiCredential: {
      findMany: async () => rows.map((row) => ({ ...row })),
      updateMany: async ({ where, data }: { where: { id: string; authKeyEncrypted: string }; data: { authKeyEncrypted: string } }) => {
        writes++;
        const row = rows.find((r) => r.id === where.id)!;
        if (writes === 2) row.authKeyEncrypted = encryptApiSecret('cambiado');
        if (row.authKeyEncrypted !== where.authKeyEncrypted) return { count: 0 };
        row.authKeyEncrypted = data.authKeyEncrypted;
        return { count: 1 };
      },
    },
  } as never;
  const lines: string[] = [];
  assert.deepEqual(await run(prisma, false, (l) => lines.push(l)), { pending: 2, unreadable: 0 });
  assert.equal(writes, 0);
  assert.deepEqual(await run(prisma, true, (l) => lines.push(l)), { pending: 1, unreadable: 0 });
  assert.deepEqual(await run(prisma, true, (l) => lines.push(l)), { pending: 0, unreadable: 0 });
  assert.equal(writes, 2);
  use('nueva');
  assert.deepEqual(rows.slice(0, 2).map((r) => decryptApiSecret(r.authKeyEncrypted!)), ['uno', 'cambiado']);
  assert.equal(/uno|dos|cambiado|nueva/.test(lines.join('\n').replace(/cifrados de nuevo/g, '')), false);
});

test('toda columna cifrada del esquema está en la lista', () => {
  const schema = readFileSync(join(__dirname, '../../../../packages/database/schema.prisma'), 'utf8');
  const found: string[] = [];
  let model = '';
  for (const line of schema.split('\n')) {
    model = /^model (\w+)/.exec(line)?.[1] ?? model;
    const column = /^\s+(\w*Encrypted|\w+Enc)\s/.exec(line)?.[1];
    if (column) found.push(`${model}.${column}`);
  }
  const names = COLUMNS.map((c) => c.name);
  assert.deepEqual(found.filter((name) => !names.includes(name)), []);
  assert.equal(found.length, 4);
});
