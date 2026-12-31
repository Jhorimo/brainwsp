// Lógica del tablero para el televisor (/tv) que no depende del navegador: se prueba sola.
export type TvView = 'espera' | 'agentes' | 'llamadas' | 'resumen';
export type TvTone = 'campana' | 'ding' | 'pop' | 'triple';

export type TvSettings = {
  title: string;
  theme: 'light' | 'dark';
  windowHours: number;
  warnMinutes: number;
  urgentMinutes: number;
  includeGroups: boolean;
  instanceIds: string[];
  departmentIds: string[];
  sound: { enabled: boolean; volume: number; tone: TvTone; onEvery: 'message' | 'chat' };
  audio: { autoplay: boolean; maxSeconds: number; quietFrom: string | null; quietTo: string | null };
  images: { autoShow: boolean; seconds: number };
  videos: { autoShow: boolean; maxSeconds: number };
  music: { enabled: boolean; volume: number; intro: boolean; items: TvSong[] };
  musicOffDevices?: string[];
  privacy: { hideText: boolean; maskPhone: boolean };
  rotation: { enabled: boolean; seconds: number; views: TvView[] };
};

export type TvSong = { id: string; title: string };
export type TvMusicJump = { id: string; at: number };

export type TvWaiting = {
  id: string; instanceId: string; departmentId: string | null; name: string | null; phone: string | null; avatarUrl: string | null;
  isGroup: boolean; line: string; agent: string | null; lastMessageId: string; type: string; text: string | null; since: string;
};

// Chat que alguien está respondiendo ahora. `origin`: desde dónde salió la última respuesta.
export type TvAttending = {
  id: string; name: string | null; phone: string | null; avatarUrl: string | null; line: string; agent: string | null;
  origin: 'panel' | 'phone' | 'auto'; at: string;
};

export type TvChatPreview = {
  id: string; name: string | null; phone: string | null; avatarUrl: string | null; line: string; agent: string | null;
  messages: Array<{ id: string; direction: string; type: string; text: string | null; hasMedia: boolean; at: string; by: string | null }>;
};

// El mensaje más reciente con foto o video: es lo que la vista previa enseña en grande.
export function featuredMedia(messages: TvChatPreview['messages']) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.hasMedia && (message.type === 'IMAGE' || message.type === 'VIDEO')) return message;
  }
  return null;
}

export type TvBoard = {
  serverTime: string;
  companyName: string;
  musicJump?: TvMusicJump | null;
  settings: TvSettings;
  kpis: { waiting: number; longestSince: string | null; unassigned: number; attending: number; askedToday: number; answeredOfAsked: number; firstReplySeconds: number | null; backlog: number; attendedToday: number; newChatsToday: number; inboundToday: number; outboundToday: number };
  waiting: TvWaiting[];
  waitingCounts?: { urgente: number; esperando: number; reciente: number };
  attending: TvAttending[];
  agents: Array<{ id: string; name: string; role: string; attended: number; fromPanel: number; fromPhone: number; messages: number; attending: number; newChats: number; waiting: number }>;
  calls: { total: number; answered: number; missed: number; declined: number };
  lines: Array<{ id: string; name: string; status: string; provider: string }>;
  hourly: Array<{ hour: string; inbound: number; outbound: number }>;
};

export const TV_VIEW_LABELS: Record<TvView, string> = { espera: 'Sala de espera', agentes: 'Agentes', llamadas: 'Llamadas y líneas', resumen: 'Resumen del día' };
export const TV_TONE_LABELS: Record<TvTone, string> = { campana: 'Campana', ding: 'Ding', pop: 'Pop', triple: 'Tres notas' };

export type Bucket = 'reciente' | 'esperando' | 'urgente';

export function bucketOf(sinceMs: number, nowMs: number, warnMinutes: number, urgentMinutes: number): Bucket {
  const minutes = (nowMs - sinceMs) / 60_000;
  if (minutes >= urgentMinutes) return 'urgente';
  return minutes >= warnMinutes ? 'esperando' : 'reciente';
}

// "38 min", "2 h 05", "3 d": corto, para leerse de lejos.
export function waitLabel(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return 'ahora';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${String(minutes % 60).padStart(2, '0')}`;
  return `${Math.floor(hours / 24)} d`;
}

// Duración corta para un indicador: "45 s", "12 min", "3 h 20".
export function durationLabel(seconds: number | null | undefined) {
  if (seconds == null) return '—';
  return seconds < 60 ? `${Math.max(0, Math.round(seconds))} s` : waitLabel(seconds * 1000);
}

// La tabla de agentes tiene sitio para `limit` filas: primero las personas con más actividad,
// pero sin dejar fuera las filas que no son una persona (sin asignar, automáticas).
export function agentRows<T extends { role: string }>(agents: T[], limit: number): T[] {
  const extras = agents.filter((agent) => agent.role === 'NONE' || agent.role === 'AUTO');
  const people = agents.filter((agent) => !extras.includes(agent));
  return [...people.slice(0, Math.max(0, limit - extras.length)), ...extras].slice(0, limit);
}

export function initials(name: string | null | undefined) {
  const words = (name || '').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  // Sin nombre (solo teléfono): un signo neutro en vez de dos dígitos sueltos.
  if (words.length === 0 || /^\d/.test(words[0])) return '#';
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase();
}

// Siempre el mismo color para la misma persona, sin depender del orden en la lista.
const AVATAR_TONES = ['#2a78d6', '#c2540f', '#14805b', '#8a6500', '#b0457a', '#4a3aa7', '#b83232', '#0b7285'];
export function toneFor(key: string) {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

// "+51 9•• ••• 412": deja ver el país y el final, que es lo que usa un agente para ubicar al cliente.
export function maskPhone(phone: string | null | undefined) {
  const digits = (phone || '').replace(/\D/g, '');
  if (digits.length < 7) return digits ? '•••' : '';
  return `+${digits.slice(0, 2)} ${digits[2]}•• ••• ${digits.slice(-3)}`;
}

export function displayName(name: string | null | undefined, phone: string | null | undefined, mask: boolean) {
  if (name && name.trim()) return name.trim();
  if (!phone) return 'Sin nombre';
  return mask ? maskPhone(phone) : `+${phone.replace(/\D/g, '')}`;
}

const TYPE_LABELS: Record<string, string> = { AUDIO: 'Audio', IMAGE: 'Imagen', VIDEO: 'Video', DOCUMENT: 'Documento', STICKER: 'Sticker', LOCATION: 'Ubicación', CONTACT: 'Contacto' };

export function previewText(type: string, text: string | null | undefined, hideText: boolean) {
  const label = TYPE_LABELS[type];
  if (hideText) return label || 'Mensaje nuevo';
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (label) return clean && type !== 'AUDIO' ? `${label}: ${clean}` : label;
  return clean || 'Mensaje nuevo';
}

// Horario de silencio de los audios. Si la hora de fin es menor que la de inicio, cruza la
// medianoche (20:00 a 08:00).
export function inQuietHours(now: Date, from: string | null, to: string | null) {
  if (!from || !to || from === to) return false;
  const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
  const current = now.getHours() * 60 + now.getMinutes();
  const start = minutes(from);
  const end = minutes(to);
  return start < end ? current >= start && current < end : current >= start || current < end;
}

// El servidor agrupa por hora en UTC; aquí se pasa a la hora local de quien mira y se
// rellenan las horas sin mensajes, desde la primera con actividad (mínimo desde las 8) hasta
// `untilHour` (por defecto la hora actual; el tablero pide hasta las 20 para que el eje no se mueva).
export function hourlyLocal(hourly: TvBoard['hourly'], now: Date, untilHour = now.getHours()) {
  const byHour = new Map<number, { inbound: number; outbound: number }>();
  for (const row of hourly) {
    const date = new Date(row.hour);
    if (date.toDateString() !== now.toDateString()) continue;
    const slot = byHour.get(date.getHours()) || { inbound: 0, outbound: 0 };
    byHour.set(date.getHours(), { inbound: slot.inbound + row.inbound, outbound: slot.outbound + row.outbound });
  }
  const first = Math.min(8, now.getHours(), ...byHour.keys());
  const out: Array<{ hour: number; inbound: number; outbound: number }> = [];
  for (let hour = first; hour <= Math.max(untilHour, now.getHours()); hour += 1) out.push({ hour, ...(byHour.get(hour) || { inbound: 0, outbound: 0 }) });
  return out;
}

export function clockLabel(seconds: number) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}
