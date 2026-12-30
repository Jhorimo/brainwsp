import { createHmac, timingSafeEqual } from 'node:crypto';

export const MAX_SKEW_SECONDS = 5 * 60;

// Firma de lo que el CRM pide a BrainWSP: HMAC(secreto, timestamp + "." + cuerpo).
export function signCrmRequest(secret: string, timestamp: string, body: string | Buffer = ''): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`;
}

export function verifyCrmRequest(secret: string, timestamp: string, signature: string, body: string | Buffer = '', nowMs = Date.now()): boolean {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const expected = Buffer.from(signCrmRequest(secret, timestamp, body));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
