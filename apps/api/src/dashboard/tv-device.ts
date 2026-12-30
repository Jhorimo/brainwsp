import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

// Televisores conectados con código de acceso: la parte que no toca la base, para probarla sola.
export const TV_CODE_TTL_MS = 2 * 60_000;
export const TV_DEVICE_TTL_DAYS = 30;
export const TV_MAX_DEVICES = 10;

// La firma de un televisor usa otra clave que la de los usuarios: así su credencial no
// pasa por el guard normal y no sirve en ninguna otra parte del sistema.
export function tvDeviceSecret() {
  return `${process.env.JWT_SECRET || 'development-only-secret-change-me'}:tv-device`;
}

export function newDeviceSecret() {
  return randomBytes(32).toString('hex');
}

export function hashSecret(secret: string) {
  return createHash('sha256').update(secret).digest('hex');
}

export function sameSecret(secret: string, hash: string) {
  const given = Buffer.from(hashSecret(secret));
  const stored = Buffer.from(hash);
  return given.length === stored.length && timingSafeEqual(given, stored);
}

// Seis dígitos, sin repetir ninguno de los que están en pantalla en otros televisores.
export function newCode(taken: Set<string>, random: () => number = () => randomInt(0, 1_000_000)) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const code = String(random()).padStart(6, '0');
    if (!taken.has(code)) return code;
  }
  throw new Error('No se pudo generar un código libre');
}

export function cleanCode(input: unknown) {
  return typeof input === 'string' ? input.replace(/\D/g, '') : '';
}

// Límite simple por dirección para los dos endpoints públicos (pedir código y consultar).
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly max: number, private readonly windowMs: number) {}

  allow(key: string, now = Date.now()) {
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) { this.hits.set(key, { count: 1, resetAt: now + this.windowMs }); return true; }
    entry.count += 1;
    return entry.count <= this.max;
  }
}
