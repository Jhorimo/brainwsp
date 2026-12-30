import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanCode, hashSecret, newCode, RateLimiter, sameSecret } from './tv-device';

test('el código tiene 6 dígitos y evita los que ya están en pantalla', () => {
  const values = [42, 42, 7];
  const code = newCode(new Set(['000042']), () => values.shift()!);
  assert.equal(code, '000007');
  assert.match(newCode(new Set()), /^\d{6}$/);
});

test('el secreto se compara contra su hash', () => {
  const hash = hashSecret('abc');
  assert.equal(sameSecret('abc', hash), true);
  assert.equal(sameSecret('abd', hash), false);
  assert.equal(sameSecret('abc', 'corto'), false);
});

test('el código escrito a mano se limpia y el límite corta el exceso', () => {
  assert.equal(cleanCode(' 123 456 '), '123456');
  assert.equal(cleanCode(undefined), '');
  const limiter = new RateLimiter(2, 1000);
  assert.deepEqual([limiter.allow('a', 0), limiter.allow('a', 1), limiter.allow('a', 2), limiter.allow('b', 2), limiter.allow('a', 1001)], [true, true, false, true, true]);
});
