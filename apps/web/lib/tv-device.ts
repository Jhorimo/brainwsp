// Televisor conectado al tablero con un código de acceso (sin usuario ni contraseña).
// El aparato guarda su identidad en localStorage: sobrevive a apagar y encender el televisor.
import { API_URL } from './api';

const KEY = 'brainwsp_tv_device';
type Stored = { deviceId: string; secret: string; token?: string };

export class TvDeviceGone extends Error {}

function read(): Stored | null {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || 'null') as Stored | null;
    return value && typeof value.deviceId === 'string' && typeof value.secret === 'string' ? value : null;
  } catch {
    return null;
  }
}

export function tvDeviceToken() {
  return typeof window === 'undefined' ? null : read()?.token ?? null;
}

export function clearTvDevice() {
  localStorage.removeItem(KEY);
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

// Pide el código que se muestra en pantalla. Reutiliza la identidad guardada: el código
// cambia cada 2 minutos pero el aparato sigue siendo el mismo.
export async function requestTvCode() {
  const stored = read();
  const data = await post<{ deviceId: string; secret?: string; code: string; expiresInSeconds: number }>('/tv-devices/pair', stored ? { deviceId: stored.deviceId, secret: stored.secret } : {});
  const secret = data.secret ?? stored?.secret;
  if (secret) localStorage.setItem(KEY, JSON.stringify({ deviceId: data.deviceId, secret }));
  return { code: data.code, expiresInSeconds: data.expiresInSeconds };
}

export async function pollTvDevice(): Promise<'pending' | 'approved' | 'revoked'> {
  const stored = read();
  if (!stored) return 'revoked';
  const data = await post<{ status: 'pending' | 'approved' | 'revoked'; token?: string }>('/tv-devices/poll', { deviceId: stored.deviceId, secret: stored.secret });
  if (data.status === 'approved' && data.token) localStorage.setItem(KEY, JSON.stringify({ ...stored, token: data.token }));
  return data.status;
}

export async function tvDeviceFetch<T>(path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, { headers: { Authorization: `Bearer ${tvDeviceToken() ?? ''}` } });
  } catch {
    throw new Error('Sin conexión con el servidor');
  }
  if (response.status === 401) throw new TvDeviceGone('Este televisor ya no está conectado');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

// Aviso del televisor al servidor (qué canción suena). Si falla no importa: es informativo.
export function tvDevicePost(path: string, body: unknown) {
  void fetch(`${API_URL}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${tvDeviceToken() ?? ''}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
}

export function tvImageUrl(messageId: string) {
  return `${API_URL}/dashboard/tv/image/${messageId}?token=${encodeURIComponent(tvDeviceToken() ?? '')}`;
}

export function tvVideoUrl(messageId: string) {
  return `${API_URL}/dashboard/tv/video/${messageId}?token=${encodeURIComponent(tvDeviceToken() ?? '')}`;
}

export function tvMediaUrl(messageId: string) {
  return `${API_URL}/dashboard/tv/media/${messageId}?token=${encodeURIComponent(tvDeviceToken() ?? '')}`;
}
