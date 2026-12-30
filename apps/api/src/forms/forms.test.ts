import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decryptApiSecret } from '../common/utils/secret';
import { add, serverUrl } from './crm-connection.cli';
import { signCrmRequest, verifyCrmRequest } from './crm-signature';
import { escapeLike } from './forms.service';
import { mapFields, mapForm, mapResponse } from './forms.mapper';

const FIELDS = mapFields([
  { clave: 'nombre', etiqueta: 'Nombre', tipo: 'texto', paso_id: 1 },
  { clave: 'logo', etiqueta: 'Logo', tipo: 'archivo', paso_id: 2 },
  { clave: 'extras', etiqueta: 'Extras', tipo: 'opciones' },
  { clave: 'clave_sol', etiqueta: 'Clave SOL', tipo: 'secreto', paso_id: 3 },
  { clave: 'raro', etiqueta: 'Raro', tipo: 'tipo_nuevo' },
]);

test('un tipo de campo desconocido no se muestra', () => {
  assert.deepEqual(FIELDS.map((f) => f.clave), ['nombre', 'logo', 'extras', 'clave_sol']);
});

test('si el CRM enviara un secreto, se descarta en cualquier lugar y se avisa sin el valor', () => {
  const leaks: string[] = [];
  const item = {
    id: 5, formulario_id: 1, version: 2, titulo: 'La Olla', telefono: '51900000001',
    datos: { nombre: 'La Olla', clave_sol: 'SECRETO-1', raro: 'SECRETO-2', otro: 'SECRETO-3', logo: { nombre: 'l.png', mime: 'image/png', bytes: 9, path: 'SECRETO-4' }, extras: ['a', 'b'] },
    secretos: { clave_sol: 'SECRETO-5', otra: true }, historial: [{ fecha: 'x', quien: 'Ana', texto: 'La tomó', valor: 'SECRETO-6' }],
    interno: 'SECRETO-7',
  };
  const view = mapResponse(item, 'c1', FIELDS, (key) => leaks.push(key));
  assert.equal(JSON.stringify(view).includes('SECRETO'), false);
  assert.deepEqual(view.datos, { nombre: 'La Olla', logo: { nombre: 'l.png', mime: 'image/png', bytes: 9 }, extras: ['a', 'b'] });
  assert.deepEqual(view.secretos, { clave_sol: false });
  assert.deepEqual(leaks, ['clave_sol']);
});

test('un secreto recibido solo dice que se recibió', () => {
  assert.deepEqual(mapResponse({ id: 1, historial: [], secretos: { clave_sol: true } }, 'c1', FIELDS).secretos, { clave_sol: true });
  assert.equal('secretos' in mapResponse({ id: 1, secretos: { clave_sol: true } }, 'c1', FIELDS), false);
});

test('aguanta respuestas incompletas del CRM', () => {
  const form = mapForm({ id: 1, nombre: 'F', etapas: [{ id: 1, nombre: 'E', color: 'url(x)' }], vendedoras: [{ nombre: 'Sin usuario', correo: null }] }, { id: 'c1', name: 'Braintech' });
  assert.deepEqual([form.etapas[0].color, form.vendedoras, form.campos, form.pasos], [null, [], [], []]);
  const view = mapResponse({}, 'c1', []);
  assert.deepEqual([view.etapa, view.tomada_por, view.puede_tomar, view.puede_mover_a], [null, null, false, []]);
});

test('la firma del CRM vale 5 minutos y solo con su secreto', () => {
  const now = 1_800_000_000_000;
  const at = String(now / 1000);
  const signature = signCrmRequest('s', at);
  assert.equal(verifyCrmRequest('s', at, signature, '', now), true);
  assert.equal(verifyCrmRequest('s', at, signature, '', now + 299_000), true);
  assert.equal(verifyCrmRequest('s', at, signature, '', now + 301_000), false);
  assert.equal(verifyCrmRequest('s', at, signature, '', now - 301_000), false);
  assert.equal(verifyCrmRequest('otro', at, signature, '', now), false);
  assert.equal(verifyCrmRequest('s', at, signature, '{}', now), false);
  assert.equal(verifyCrmRequest('s', '', signature, '', now), false);
  assert.equal(verifyCrmRequest('s', at, '', '', now), false);
});

test('la dirección del CRM exige https', () => {
  assert.equal(serverUrl('https://crm.ejemplo.pe/'), 'https://crm.ejemplo.pe');
  assert.equal(serverUrl('http://127.0.0.1:8001'), 'http://127.0.0.1:8001');
  assert.throws(() => serverUrl('http://crm.ejemplo.pe'));
  assert.throws(() => serverUrl('https://a:b@crm.ejemplo.pe'));
});

test('la firma cubre el cuerpo tal como llegó', () => {
  const now = 1_800_000_000_000;
  const at = String(now / 1000);
  const body = Buffer.from('{"correo":"ana@ejemplo.pe"}');
  const signature = signCrmRequest('s', at, body.toString());
  assert.equal(verifyCrmRequest('s', at, signature, body, now), true);
  assert.equal(verifyCrmRequest('s', at, signature, Buffer.from('{"correo":"eva@ejemplo.pe"}'), now), false);
  assert.equal(verifyCrmRequest('s', at, signature, undefined, now), false);
});

test('un correo con «_» no hace de comodín', () => {
  assert.equal(escapeLike('ana_paz%\\@ejemplo.pe'), 'ana\\_paz\\%\\\\@ejemplo.pe');
});

test('conectar escribe las claves en un archivo 600, sin pisar otro ni dejarlo si falla la base', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crm-'));
  const file = join(dir, 'crm.env');
  type Data = { tokenEncrypted: string; secretEncrypted: string; baseUrl: string };
  let saved: Data | undefined;
  let fail = false;
  const prisma = { crmConnection: {
    findUnique: async () => null,
    upsert: async ({ create }: { create: Data }) => { if (fail) throw new Error('base'); saved = create; },
  } } as never;
  const before = process.env.CREDENTIAL_ENCRYPTION_KEY;
  try {
    delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    await assert.rejects(add(prisma, 'Braintech', 'https://crm.ejemplo.pe', 'https://api.ejemplo.pe', file), /CREDENTIAL_ENCRYPTION_KEY/);
    assert.equal(existsSync(file), false);

    process.env.CREDENTIAL_ENCRYPTION_KEY = 'prueba';
    const id = await add(prisma, 'Braintech', 'https://crm.ejemplo.pe/', 'https://api.ejemplo.pe/api', file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const env = Object.fromEntries(readFileSync(file, 'utf8').trim().split('\n').map((line) => line.split('=')));
    assert.deepEqual([env.BRAINWSP_CRM_URL, env.BRAINWSP_CRM_CONEXION_ID, env.BRAINWSP_CRM_SECRETO], ['https://api.ejemplo.pe', id, decryptApiSecret(saved!.secretEncrypted)]);
    assert.equal(readFileSync(file, 'utf8').includes(decryptApiSecret(saved!.tokenEncrypted)), false);

    await assert.rejects(add(prisma, 'Braintech', 'https://crm.ejemplo.pe', 'https://api.ejemplo.pe', file), { code: 'EEXIST' });
    fail = true;
    await assert.rejects(add(prisma, 'Braintech', 'https://crm.ejemplo.pe', 'https://api.ejemplo.pe', join(dir, 'otro.env')), /base/);
    assert.equal(existsSync(join(dir, 'otro.env')), false);
  } finally {
    if (before === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY; else process.env.CREDENTIAL_ENCRYPTION_KEY = before;
  }
});
