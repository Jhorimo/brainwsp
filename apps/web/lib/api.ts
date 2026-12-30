export const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';
export const SOCKET_URL = process.env.NEXT_PUBLIC_SOCKET_URL || 'http://localhost:4000';

const AUTH_KEYS = ['brainwsp_token', 'brainwsp_user', 'brainwsp_company'] as const;

// "Recuérdame" decide dónde vive la sesión: localStorage (persiste entre reinicios del
// navegador) o sessionStorage (se borra al cerrar la pestaña/navegador). Se lee de ambos
// storages porque distintas partes de la app (login, registro, impersonación) escriben
// con distinta persistencia, y cualquiera de las dos puede tener la sesión vigente.
function readAuthItem(key: string): string | null {
  if (typeof window === 'undefined') return null;
  return sessionStorage.getItem(key) ?? localStorage.getItem(key);
}

function writeAuthItem(key: string, value: string, persist: boolean) {
  (persist ? localStorage : sessionStorage).setItem(key, value);
  (persist ? sessionStorage : localStorage).removeItem(key);
}

export function getToken() {
  return readAuthItem('brainwsp_token') || '';
}

export function getStoredUser<T = Record<string, unknown>>(): T {
  try { return JSON.parse(readAuthItem('brainwsp_user') || '{}') as T; } catch { return {} as T; }
}

export function getStoredCompany<T = Record<string, unknown>>(): T {
  try { return JSON.parse(readAuthItem('brainwsp_company') || '{}') as T; } catch { return {} as T; }
}

// Escuchado por AnnouncementsProvider: la sesion activa cambio (login, o SUPERADMIN
// entrando/saliendo del panel de un usuario via impersonacion), asi que hay que revisar
// anuncios sin leer para el usuario QUE AHORA esta activo. No se dispara en cada
// navegacion del menu (router.push entre paginas del panel) — sino solo aca, en el unico
// lugar donde el token realmente cambia de identidad.
function notifySessionChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('brainwsp:session-changed'));
}

export function setAuthSession(data: { accessToken: string; user: unknown; company?: unknown }, persist: boolean) {
  writeAuthItem('brainwsp_token', data.accessToken, persist);
  writeAuthItem('brainwsp_user', JSON.stringify(data.user), persist);
  if (data.company !== undefined) writeAuthItem('brainwsp_company', JSON.stringify(data.company), persist);
  notifySessionChanged();
}

// Patches the stored user/company object in place (same storage it was already in) so a
// profile edit shows up immediately without forcing a re-login to refresh the JWT payload.
function patchAuthItem(key: string, patch: Record<string, unknown>) {
  if (typeof window === 'undefined') return;
  const persist = localStorage.getItem(key) !== null;
  const current = JSON.parse(readAuthItem(key) || '{}');
  writeAuthItem(key, JSON.stringify({ ...current, ...patch }), persist);
}

export function updateStoredUser(patch: Record<string, unknown>) { patchAuthItem('brainwsp_user', patch); }
export function updateStoredCompany(patch: Record<string, unknown>) { patchAuthItem('brainwsp_company', patch); }

// El tablero del televisor (/tv) se queda con su propia copia de la sesión, en el
// sessionStorage de su ventana. Sin esto dependía de la pestaña del panel: con «Recuérdame»
// la sesión vive en localStorage, compartido, y cuando el panel se cerraba por inactividad
// (20 min sin tocarlo) borraba también la del tablero, que volvía al login en pleno día
// (2026-12-30). Una ventana fijada tampoco borra la sesión de las demás si su token vence.
let sessionPinned = false;
export function pinSessionToWindow() {
  if (typeof window === 'undefined') return;
  sessionPinned = true;
  for (const key of AUTH_KEYS) {
    const value = readAuthItem(key);
    if (value !== null) sessionStorage.setItem(key, value);
  }
}

export function clearAuthSession() {
  for (const key of AUTH_KEYS) {
    sessionStorage.removeItem(key);
    if (!sessionPinned) localStorage.removeItem(key);
  }
}

const IMPERSONATOR_PREFIX = 'brainwsp_impersonator_';

// Al entrar como "soporte" al panel de un cliente (SUPERADMIN → OWNER de otra empresa),
// respaldamos la sesión actual bajo un prefijo aparte antes de reemplazarla, para poder
// restaurarla con un clic en vez de forzar un logout/login manual (ver stopImpersonation).
export function startImpersonation(session: { accessToken: string; user: unknown; company?: unknown }) {
  for (const key of AUTH_KEYS) {
    const value = readAuthItem(key);
    if (value) localStorage.setItem(IMPERSONATOR_PREFIX + key, value);
  }
  setAuthSession(session, true);
}

export function isImpersonating() {
  return typeof window !== 'undefined' && !!localStorage.getItem(IMPERSONATOR_PREFIX + 'brainwsp_token');
}

export function stopImpersonation() {
  for (const key of AUTH_KEYS) {
    const backupKey = IMPERSONATOR_PREFIX + key;
    const backup = localStorage.getItem(backupKey);
    if (backup) localStorage.setItem(key, backup);
    sessionStorage.removeItem(key);
    localStorage.removeItem(backupKey);
  }
  notifySessionChanged();
}

export function mediaUrl(messageId: string) {
  return `${API_URL}/media/${messageId}?token=${encodeURIComponent(getToken())}`;
}

export function stickerFileUrl(stickerId: string) {
  return `${API_URL}/stickers/${stickerId}/file?token=${encodeURIComponent(getToken())}`;
}

// index 0 = archivo principal; 1, 2, … = adjuntos extra.
export function quickReplyFileUrl(quickReplyId: string, index = 0) {
  return `${API_URL}/quick-replies/${quickReplyId}/file?token=${encodeURIComponent(getToken())}${index > 0 ? `&index=${index}` : ''}`;
}

export function paymentMethodQrUrl(methodId: string) {
  return `${API_URL}/billing/payment-methods/${methodId}/qr?token=${encodeURIComponent(getToken())}`;
}

export function adminPaymentMethodQrUrl(methodId: string) {
  return `${API_URL}/admin/payment-methods/${methodId}/qr?token=${encodeURIComponent(getToken())}`;
}

export function adminPaymentRequestProofUrl(requestId: string) {
  return `${API_URL}/admin/payment-requests/${requestId}/proof?token=${encodeURIComponent(getToken())}`;
}

// Turns a quick reply's stored attachment back into a real File, so it can flow through
// the same attach-and-send composer path as a freshly picked file.
export async function fetchAsFile(url: string, fileName: string, mimeType: string): Promise<File> {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!response.ok) throw new Error('No se pudo obtener el archivo');
  const blob = await response.blob();
  return new File([blob], fileName, { type: mimeType });
}

// Mensaje cuando el servidor no responde con JSON: durante un despliegue o una caída el proxy
// devuelve una página HTML (502/503/504) y response.json() mostraba "Unexpected token '<'".
const SERVER_UNAVAILABLE_MESSAGE = 'El sistema se está actualizando o no está disponible en este momento. Intenta de nuevo en unos segundos.';

const CONNECTION_LOST_MESSAGE = 'No se pudo conectar con el servidor. Revisa tu conexión a internet e intenta de nuevo.';
const CONNECTION_LOST_UPLOAD_MESSAGE = 'La subida se cortó antes de terminar. Revisa tu conexión a internet e intenta de nuevo; si el archivo es muy pesado, prueba con uno más liviano.';

// Lee la respuesta como JSON sin romperse si llega HTML u otra cosa.
export async function readJsonResponse<T = any>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    throw new Error(response.ok ? 'Respuesta inesperada del servidor. Intenta de nuevo.' : SERVER_UNAVAILABLE_MESSAGE);
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: {
        ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.headers || {}),
      },
    });
  } catch (error) {
    // El navegador no pudo completar la petición (se cortó la conexión, o no pudo leer el
    // archivo): su mensaje es "Failed to fetch", que a quien atiende no le dice nada.
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new Error(isFormData ? CONNECTION_LOST_UPLOAD_MESSAGE : CONNECTION_LOST_MESSAGE);
  }

  if (response.status === 401 && typeof window !== 'undefined') {
    clearAuthSession();
  }

  if (!response.ok) {
    let detail = response.status >= 502 ? SERVER_UNAVAILABLE_MESSAGE : `HTTP ${response.status}`;
    try {
      const data = await response.json();
      detail = Array.isArray(data.message) ? data.message.join(', ') : data.message || detail;
    } catch {}
    throw new Error(detail);
  }
  return response.json() as Promise<T>;
}
