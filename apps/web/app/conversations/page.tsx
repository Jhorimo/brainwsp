'use client';

import { Fragment, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type ReactNode, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { AlertCircle, AlertTriangle, Archive, ArchiveRestore, ArrowLeft, Ban, Bot, CalendarDays, Check, CheckCheck, CheckSquare, ChevronDown, ChevronUp, Clock, Copy, FileText, Forward, Globe, Handshake, Info, Kanban, Lightbulb, MapPin, Maximize2, Megaphone, MessageCircle, Mic, Minimize2, MoreHorizontal, Paperclip, Pencil, Phone, Pin, Plus, Reply, Search, Send, Settings, SlidersHorizontal, Smile, Sticker as StickerIcon, Square, StickyNote, Star, Tag as TagIcon, Trash2, User, Users, UserRoundCheck, Volume2, VolumeX, X, Zap, ZoomIn } from 'lucide-react';
import { io } from 'socket.io-client';
import { Theme as EmojiTheme, type EmojiClickData } from 'emoji-picker-react';
import type { EmojiData } from 'emoji-picker-react/dist/types/exposedTypes';
import emojiDataEsRaw from 'emoji-picker-react/dist/data/emojis-es.json';
import { useTheme } from '@/components/theme-provider';
import { AppShell } from '@/components/app-shell';
import { useConfirm } from '@/components/confirm-provider';
import { LinePicker } from '@/components/line-picker';
import { MultiSelectFilter } from '@/components/multi-select-filter';
import { playNotificationSound, readSoundPref, writeSoundPref } from '@/lib/notification-sound';
import { buildPhone, DEFAULT_COUNTRY, OTHER_COUNTRY, PHONE_COUNTRIES, splitPhone } from '@/lib/phone-countries';
import { linkSourceInfo } from '@/lib/link-sources';
import { apiFetch, fetchAsFile, getStoredCompany, getStoredUser, getToken, mediaUrl, quickReplyFileUrl, stickerFileUrl, SOCKET_URL } from '@/lib/api';

// Preferencia de sonido del panel de agentes — global para todo el navegador (a diferencia
// del widget, que la guarda por canal), ver notification-sound.ts.
const NOTIFICATION_SOUND_KEY = 'brainwsp_conversations_sound';

const EmojiPicker = dynamic(() => import('emoji-picker-react'), { ssr: false });
// El JSON de categorías tipa `category` como `string` plano — EmojiData lo quiere como el
// enum `Categories`. Son los mismos valores en runtime (el propio paquete los genera), así
// que el cast es seguro; sin esto el type-check de producción (`next build`) lo rechaza
// aunque en dev (Turbopack) no se nota.
const emojiDataEs = emojiDataEsRaw as unknown as EmojiData;

type Tag = { id: string; name: string; color: string };
type Stage = { id: string; name: string; color: string };
type Contact = { id: string; name?: string | null; pushName?: string | null; phone?: string | null; waId: string; notes?: string | null; avatarUrl?: string | null; email?: string | null; emailNotify?: boolean; source?: string | null; sourceUrl?: string | null; tags?: Array<{ tag: Tag }> };
type Author = { id: string; name?: string | null; pushName?: string | null; phone?: string | null };
type Conversation = {
  id: string;
  status: string;
  // Último aviso por correo al visitante de Clienera Chat (ver ClieneraMailNotifier).
  lastEmailNotifiedAt?: string | null;
  pinned: boolean;
  archived?: boolean;
  // Anuncio de origen guardado en el chat (también en chats viejos, tras el rellenado).
  adSourceUrl?: string | null;
  adTitle?: string | null;
  aiEnabled: boolean;
  unreadCount: number;
  lastMessageAt: string;
  contact: Contact;
  assignedUser?: { id: string; name: string } | null;
  department?: { id: string; name: string } | null;
  project?: { id: string; name: string } | null;
  stage?: Stage | null;
  instance: { id: string; name: string; slug: string; status: string; provider: string };
  messages: Array<{ id: string; waMessageId?: string | null; body?: string | null; caption?: string | null; type: string; direction: string; status: string; createdAt: string; deleted?: boolean; author?: Author | null; metadata?: MessageMetadata | null }>;
};
type Reaction = { id: string; emoji: string; fromMe: boolean; reactorJid: string; contactId?: string | null };
type MessageMetadata = { mediaError?: string; mediaRetries?: number; mediaRetryAt?: string | null; latitude?: number; longitude?: number; name?: string; address?: string; live?: boolean; edited?: boolean; mentions?: Array<{ digits: string; name: string }>; originalBody?: string | null; contacts?: Array<{ displayName?: string; vcard?: string }>; callType?: 'voice' | 'video'; callStatus?: string; rejectedByName?: string; durationSeconds?: number; callId?: string; ad?: AdOrigin; sentFromPhone?: boolean };
type AdOrigin = { title?: string; body?: string; sourceType?: string; sourceId?: string; sourceUrl?: string; thumbnailUrl?: string; ctwaClid?: string; conversionSource?: string; conversionApp?: string };
type LineSummary = { id: string; name: string; status: string; provider: string; phoneNumber?: string | null; lastConnectedAt: string | null; unreadChats: number };
const LINE_FILTER_KEY = 'brainwsp_line_filter';
const lineStatusLabel: Record<string, string> = { CONNECTED: 'conectada', CONNECTING: 'conectando', RECONNECTING: 'reconectando', QR_PENDING: 'esperando QR', DISCONNECTED: 'desconectada', LOGGED_OUT: 'sin vincular', ERROR: 'con error' };
type QuotedMessage = { id: string; type: string; body?: string | null; caption?: string | null; fileName?: string | null; direction: string; author?: Author | null };
// `waMessageId` es el id que asigna WhatsApp: el acuse de entrega/lectura llega
// identificado solo por él, sin el id interno, y es como se localiza el mensaje a parchear.
type Message = { id: string; waMessageId?: string; error?: string | null; body?: string | null; caption?: string | null; type: string; direction: string; status: string; createdAt: string; fileName?: string | null; fileSize?: number | null; mimeType?: string | null; mediaUrl?: string | null; author?: Author | null; pinned: boolean; starred: boolean; deleted?: boolean; reactions?: Reaction[]; metadata?: MessageMetadata | null; quotedMessageId?: string | null; quotedMessage?: QuotedMessage | null };
type TeamUser = { id: string; name: string; email: string; role: string; active: boolean };
type Department = { id: string; name: string; active: boolean; users?: Array<{ user: { id: string } }> };
type Project = { id: string; name: string; active: boolean };
type QuickReplyAttachment = { mediaUrl: string; fileName?: string | null; mimeType?: string | null; fileSize?: number | null };
type QuickReply = { id: string; shortcut: string; title: string; content?: string | null; active: boolean; mediaUrl?: string | null; fileName?: string | null; mimeType?: string | null; fileSize?: number | null; extraAttachments?: QuickReplyAttachment[] | null; departmentId?: string | null; department?: { id: string; name: string } | null; usageCount?: number };

// Orden alfabético por atajo, igual que la API. usageCount se sigue contando pero no ordena.
const byShortcut = (a: QuickReply, b: QuickReply) => a.shortcut.localeCompare(b.shortcut);
const normalizeText = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
// Variables que se reemplazan al insertar una respuesta rápida.
const QUICK_REPLY_VARIABLES = ['{{nombre}}', '{{agente}}', '{{empresa}}'];
// Hilo: el API devuelve los 500 más recientes y después páginas de 200 al subir.
const INITIAL_PAGE = 500;
const OLDER_PAGE = 200;
// Archivo en el formulario de respuestas rápidas. `savedIndex` = posición en la respuesta ya
// guardada (para la vista previa desde el servidor); los recién subidos traen `previewUrl`.
type QuickReplyDraftFile = { mediaUrl: string; fileName: string; mimeType: string; fileSize: number; previewUrl?: string; savedIndex?: number };

// Todos los archivos de una respuesta rápida, en orden: el principal y luego los extra.
// Escoba (lucide "brush-cleaning"; no viene en la versión de lucide-react instalada).
function BroomIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m16 22-1-4" /><path d="M19 13.99a1 1 0 0 0 1-1V12a2 2 0 0 0-2-2h-3a1 1 0 0 1-1-1V4a2 2 0 0 0-4 0v5a1 1 0 0 1-1 1H6a2 2 0 0 0-2 2v.99a1 1 0 0 0 1 1" /><path d="M5 14h14l1.973 6.767A1 1 0 0 1 20 22H4a1 1 0 0 1-.973-1.233z" /><path d="m8 22 1-4" />
    </svg>
  );
}

function quickReplyFiles(qr: QuickReply): QuickReplyAttachment[] {
  if (!qr.mediaUrl) return [];
  return [{ mediaUrl: qr.mediaUrl, fileName: qr.fileName, mimeType: qr.mimeType, fileSize: qr.fileSize }, ...(qr.extraAttachments ?? [])];
}

// Miniaturas (máx. 3) y total de archivos de una respuesta rápida, para la bandeja y el "/".
function QuickReplyThumbs({ qr }: { qr: QuickReply }) {
  const files = quickReplyFiles(qr);
  if (!files.length) return null;
  return (
    <span className="qr-thumbs">
      {files.slice(0, 3).map((file, index) => (
        file.mimeType?.startsWith('image/')
          ? <img key={index} src={quickReplyFileUrl(qr.id, index)} alt="" loading="lazy" />
          : <span key={index} className="qr-thumb-icon">{file.mimeType?.startsWith('video/') ? '▶' : <FileText size={11} />}</span>
      ))}
      {files.length > 1 && <span className="qr-thumbs-count">{files.length}</span>}
    </span>
  );
}

function fetchQuickReplyFiles(qr: QuickReply) {
  return Promise.all(quickReplyFiles(qr).map((file, index) =>
    fetchAsFile(quickReplyFileUrl(qr.id, index), file.fileName || `${qr.id}-${index}`, file.mimeType || 'application/octet-stream')));
}
type IncidentType = 'SUGGESTION' | 'BUG' | 'OTHER';
type IncidentStatus = 'PENDING' | 'IN_PROGRESS' | 'RESOLVED';
type Incident = {
  id: string;
  type: IncidentType;
  status: IncidentStatus;
  subject: string;
  message: string;
  createdAt: string;
  conversation: { id: string };
  department: { id: string; name: string };
  createdByUser: { id: string; name: string };
};

type Appointment = {
  id: string;
  title: string;
  description?: string | null;
  location?: string | null;
  startAt: string;
  endAt: string;
  conversation?: { id: string } | null;
  createdByUser?: { id: string; name: string } | null;
};

type Lead = {
  id: string;
  conversationId?: string | null;
  departmentId?: string | null;
  convertedDealId?: string | null;
};

// Same preset set as the Dashboard's range bar (apps/web/app/dashboard/page.tsx), minus
// "Personalizado" — here it just narrows which conversations the 100-most-recent cap lets
// through, not a chart range, so a plain "Todos" (no date filter) covers the custom case.
type DatePreset = 'all' | 'today' | 'yesterday' | '7d' | '30d' | 'month';
// "Todo el periodo" (no "Todos") para no repetir la pastilla "Todos" de .chat-quick-filters
// (esa es un filtro de estado, esta es de fecha — mismo texto confundía a simple vista).
const datePresetLabels: Record<DatePreset, string> = { all: 'Todo el periodo', today: 'Hoy', yesterday: 'Ayer', '7d': 'Últimos 7 días', '30d': 'Últimos 30 días', month: 'Este mes' };
// Combines the date-range pills with the free-text search box into the query string
// `loadConversations` sends the server — the server now owns text matching (contact
// name/phone AND message content, WhatsApp-Web-style), so there's no local re-filtering
// of the result on top of this.
// departmentIds/projectIds/stageIds/tagIds van al servidor (ver conversations.service.ts):
// a diferencia de filterAgent, que sigue siendo client-side sobre lo ya cargado, estos
// cuatro filtran TODA la conversacion de la empresa, no solo los ultimos 100 chats.
function conversationsQuery(
  preset: DatePreset,
  q: string,
  departmentIds: string[],
  projectIds: string[],
  stageIds: string[],
  tagIds: string[],
  contactsOnly?: boolean,
  archivedOnly?: boolean,
  instanceId?: string,
) {
  const params = new URLSearchParams();
  if (contactsOnly) params.set('contactsOnly', '1');
  if (archivedOnly) params.set('archived', 'only');
  if (instanceId) params.set('instanceId', instanceId);
  if (preset !== 'all') {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = new Date(today);
    const end = new Date(today);
    if (preset === 'yesterday') { start.setDate(start.getDate() - 1); end.setDate(end.getDate() - 1); }
    else if (preset === '7d') start.setDate(start.getDate() - 6);
    else if (preset === '30d') start.setDate(start.getDate() - 29);
    else if (preset === 'month') start.setDate(1);
    // `to` is an EXCLUSIVE upper bound (start of the next day) so "Hoy" still covers all of today.
    end.setDate(end.getDate() + 1);
    params.set('from', start.toISOString());
    params.set('to', end.toISOString());
  }
  if (q) params.set('q', q);
  if (departmentIds.length) params.set('departmentIds', departmentIds.join(','));
  if (projectIds.length) params.set('projectIds', projectIds.join(','));
  if (stageIds.length) params.set('stageIds', stageIds.join(','));
  if (tagIds.length) params.set('tagIds', tagIds.join(','));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

const INCIDENT_TYPES: Array<{ id: IncidentType; label: string; icon: typeof Lightbulb }> = [
  { id: 'BUG', label: 'Error', icon: AlertTriangle },
  { id: 'SUGGESTION', label: 'Sugerencia', icon: Lightbulb },
  { id: 'OTHER', label: 'Otro', icon: MessageCircle },
];
const incidentStatusLabels: Record<IncidentStatus, string> = { PENDING: 'Pendiente', IN_PROGRESS: 'En proceso', RESOLVED: 'Solucionado' };

function sortConversations(list: Conversation[]) {
  return [...list].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime()));
}
function isGroupContact(contact: Contact) {
  return contact.waId.endsWith('@g.us');
}

// "Sin responder": el último mensaje del chat es del cliente (entrante) y lleva al menos
// AWAITING_AMBER_HOURS sin que nadie del equipo conteste. Se excluyen los grupos (siempre
// tendrían un mensaje entrante reciente) y los chats resueltos/cerrados. Limitación conocida:
// solo mira el ÚLTIMO mensaje, así que si contestó un bot/automatización el chat deja de
// contar como pendiente aunque ningún agente haya hablado con el cliente.
const AWAITING_AMBER_HOURS = 24;
const AWAITING_RED_HOURS = 72;
function awaitingReply(conversation: Conversation): { level: 'amber' | 'red'; label: string } | null {
  const last = conversation.messages[0];
  if (!last || last.direction !== 'INBOUND') return null;
  if (conversation.status === 'RESOLVED' || conversation.status === 'CLOSED') return null;
  if (isGroupContact(conversation.contact)) return null;
  const hours = (Date.now() - new Date(conversation.lastMessageAt).getTime()) / 3_600_000;
  if (hours < AWAITING_AMBER_HOURS) return null;
  const days = Math.floor(hours / 24);
  return { level: hours >= AWAITING_RED_HOURS ? 'red' : 'amber', label: `${days} ${days === 1 ? 'día' : 'días'} sin responder` };
}
function displayName(contact: Contact) {
  return contact.name || contact.pushName || contact.phone || contact.waId.split('@')[0] || 'Cliente';
}
function authorName(author?: Author | null) {
  return author ? author.name || author.pushName || null : null;
}
function initials(contact: Contact) {
  const name = displayName(contact);
  return name.split(' ').slice(0, 2).map((part) => part[0]).join('').toUpperCase();
}
function avatarContent(contact: Contact, iconSize = 16) {
  const fallback = isGroupContact(contact) ? <Users size={iconSize} /> : initials(contact);
  if (!contact.avatarUrl) return fallback;
  // WhatsApp's avatar URL is a signed, time-limited link cached in the DB; once it expires the
  // browser's direct request 404s, so fall back to initials/icon instead of a broken-image glyph.
  return <>
    <img src={contact.avatarUrl} alt="" className="chat-avatar-img" onError={handleMediaError} />
    <span className="chat-avatar-fallback" style={{ display: 'none' }}>{fallback}</span>
  </>;
}
function formatCallDuration(seconds?: number) {
  const total = seconds || 0;
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

// Mismo texto en ambos lados (panel de agentes y el widget) — ver c/[slug]/page.tsx.
function callLabel(metadata?: MessageMetadata | null) {
  const video = metadata?.callType === 'video';
  switch (metadata?.callStatus) {
    case 'answered': return `${video ? 'Videollamada' : 'Llamada de voz'} · ${formatCallDuration(metadata?.durationSeconds)}`;
    case 'missed': return video ? 'Videollamada perdida' : 'Llamada perdida';
    case 'declined': return `${video ? 'Videollamada' : 'Llamada'} rechazada${metadata?.rejectedByName ? ` por ${metadata.rejectedByName}` : ''}`;
    case 'cancelled': return 'Llamada cancelada';
    case 'failed': return 'Llamada fallida';
    default: return video ? 'Videollamada' : 'Llamada de voz';
  }
}

function lastText(conversation: Conversation) {
  const message = conversation.messages[0];
  if (!message) return 'Sin mensajes';
  const prefix = authorName(message.author) ? `${authorName(message.author)}: ` : '';
  if (message.deleted) return prefix + 'Se eliminó este mensaje';
  if (message.body || message.caption) return prefix + (message.body || message.caption);
  switch (message.type) {
    case 'IMAGE': return prefix + '📷 Foto';
    case 'VIDEO': return prefix + '🎥 Video';
    case 'AUDIO': return prefix + '🎤 Audio';
    case 'DOCUMENT': return prefix + '📄 Documento';
    case 'STICKER': return prefix + '😀 Sticker';
    case 'LOCATION': return prefix + '📍 Ubicación';
    case 'CONTACT': return prefix + '👤 Contacto';
    case 'CALL': return prefix + '📞 ' + callLabel(message.metadata);
    default: return prefix + message.type;
  }
}
function statusIcon(status: string) {
  const labels: Record<string, string> = {
    READ: 'Leído', DELIVERED: 'Entregado', SENT: 'Enviado',
    FAILED: 'No se pudo enviar', QUEUED: 'Enviando...', PROCESSING: 'Enviando...',
  };
  const icon = status === 'READ' ? <CheckCheck size={12} className="status-read" />
    : status === 'DELIVERED' ? <CheckCheck size={12} />
    : status === 'SENT' ? <Check size={12} />
    : status === 'FAILED' ? <AlertCircle size={11} className="status-failed" />
    : <Clock size={10} />;
  return <span title={labels[status] || status}>{icon}</span>;
}
// Los acuses pueden llegar desordenados (un "entregado" después del "leído"): nunca se baja.
const STATUS_RANK: Record<string, number> = { QUEUED: 0, PROCESSING: 0, SENT: 1, DELIVERED: 2, READ: 3 };
function statusUpgrade(current: string, next: string) {
  return next === 'FAILED' || (STATUS_RANK[next] ?? 0) > (STATUS_RANK[current] ?? 0);
}
// Mensaje de texto que el agente ya envió pero el servidor todavía no confirmó (se muestra al
// instante con el reloj, como WhatsApp). Su id es local hasta que llega el real.
const TEMP_PREFIX = 'tmp-';
const isTempMessage = (id: string) => id.startsWith(TEMP_PREFIX);
// El servidor puede firmar el texto con el nombre del agente ("*Ana:*\n..."), así que el
// mensaje real termina con lo que se escribió.
const matchesTemp = (temp: Message, real: Message) =>
  isTempMessage(temp.id) && temp.status !== 'FAILED' && !!temp.body && !!real.body
  && (real.body === temp.body || real.body.endsWith(`\n${temp.body}`));
// Cambia el temporal por el real en su mismo lugar (o lo quita si el real ya llegó por socket).
function replaceTemp(current: Message[], tempId: string, real: Message) {
  return current.some((item) => item.id === real.id)
    ? current.filter((item) => item.id !== tempId)
    : current.map((item) => (item.id === tempId ? real : item));
}
// Fechas estilo WhatsApp. Los días se comparan por fecha calendario LOCAL (no por 24 h
// transcurridas), así "Ayer" es el día anterior aunque hayan pasado menos de 24 horas.
const DAY_MS = 86_400_000;
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
const daysAgo = (date: Date) => Math.round((startOfDay(new Date()) - startOfDay(date)) / DAY_MS);
const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const clockTime = (iso: string) => new Date(iso).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' });
const fullDateTime = (iso: string) => capitalize(new Date(iso).toLocaleString('es-PE', { dateStyle: 'full', timeStyle: 'short' }));
// Lista de chats: Hoy / Ayer / día de la semana (últimos 6 días) / dd/mm/aaaa.
function chatListDayLabel(iso: string) {
  const date = new Date(iso);
  const diff = daysAgo(date);
  if (diff <= 0) return 'Hoy';
  if (diff === 1) return 'Ayer';
  if (diff < 7) return capitalize(date.toLocaleDateString('es-PE', { weekday: 'long' }));
  return date.toLocaleDateString('es-PE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}
// Separador dentro del chat: igual, pero con la fecha escrita; el año solo si no es el actual.
function daySeparatorLabel(iso: string) {
  const date = new Date(iso);
  const diff = daysAgo(date);
  if (diff <= 0) return 'Hoy';
  if (diff === 1) return 'Ayer';
  if (diff < 7) return capitalize(date.toLocaleDateString('es-PE', { weekday: 'long' }));
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString('es-PE', sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' });
}
const isSameDay = (a: string, b: string) => startOfDay(new Date(a)) === startOfDay(new Date(b));
function formatTime(seconds: number) {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0');
  const s = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}
// Solo el dominio para la vista compacta del header (contact.sourceUrl trae dominio+ruta,
// ej. "https://gastromaq.erp.brainpos.pe/venta/orden/37") — la ruta completa queda en el
// title del elemento para quien la necesite.
function hostnameFromUrl(url: string) {
  try { return new URL(url).hostname; } catch { return url; }
}
// WhatsApp's own lightweight markup: *bold*, _italic_, ~strikethrough~, ```monospace```, plus
// bare URLs (with or without a protocol, e.g. "app.misire.pe") and phone numbers in
// international format (+51 970 445 971) — same things WhatsApp Web itself auto-links.
// Celular peruano sin "+": 9 dígitos que empiezan con 9, juntos o separados por espacio/guion
// (987654321, 987 654 321, 987-654-321), opcionalmente con 51 delante. Exigir el 9 inicial y
// que no haya más dígitos pegados evita marcar DNI (8), RUC (11), montos o códigos.
const FORMAT_PATTERN = /(https?:\/\/[^\s]+)|(\+\d[\d\s\-()]{6,18}\d|(?<![\d+])(?:51[\s-]?)?9\d{2}[\s-]?\d{3}[\s-]?\d{3}(?![\d]))|(\b(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,24}(?:\/[^\s]*)?\b)|\*([^\n*]+)\*|_([^\n_]+)_|~([^\n~]+)~|```([^`]+)```/g;
// `onPhoneClick`, when given, takes over left-clicking an auto-linked phone number — used to
// open this app's own "Nuevo chat" (pre-filled) instead of sending the agent out to wa.me.
function formatMessageText(text: string, onPhoneClick?: (digits: string) => void) {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  FORMAT_PATTERN.lastIndex = 0;
  while ((match = FORMAT_PATTERN.exec(text))) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const [full, url, phone, domain, bold, italic, strike, mono] = match;
    if (url) nodes.push(<a key={key++} href={url} target="_blank" rel="noreferrer" className="message-link">{url}</a>);
    else if (phone) {
      const raw = phone.replace(/[^\d]/g, '');
      const digits = raw.length === 9 ? `51${raw}` : raw;
      nodes.push(onPhoneClick
        ? <a key={key++} href={`https://wa.me/${digits}`} className="message-link message-phone" title="Abrir chat con este número" onClick={(e) => { e.preventDefault(); onPhoneClick(digits); }}>{phone}</a>
        : <a key={key++} href={`https://wa.me/${digits}`} target="_blank" rel="noreferrer" className="message-link message-phone">{phone}</a>);
    }
    else if (domain) nodes.push(<a key={key++} href={`https://${domain}`} target="_blank" rel="noreferrer" className="message-link">{domain}</a>);
    else if (bold !== undefined) nodes.push(<strong key={key++}>{bold}</strong>);
    else if (italic !== undefined) nodes.push(<em key={key++}>{italic}</em>);
    else if (strike !== undefined) nodes.push(<s key={key++}>{strike}</s>);
    else if (mono !== undefined) nodes.push(<code key={key++}>{mono}</code>);
    lastIndex = match.index + full.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}
function fileExtLabel(fileName?: string | null, mimeType?: string | null) {
  const fromName = fileName?.split('.').pop();
  if (fromName && fromName.length <= 5 && !fromName.includes(' ')) return fromName.toUpperCase();
  const subtype = mimeType?.split('/')[1]?.split(';')[0];
  return subtype ? subtype.replace(/^x-/, '').toUpperCase() : 'ARCHIVO';
}
// A colored badge per file type, same idea as WhatsApp's own document icon, so a PDF
// reads as red, a spreadsheet as green, etc. instead of one generic grey icon for
// everything. Falls back to a plain icon for anything outside this common set.
const FILE_TYPE_COLORS: Record<string, { bg: string; fg: string }> = {
  PDF: { bg: 'var(--doc-pdf-bg)', fg: 'var(--text-danger-4)' },
  DOC: { bg: 'var(--doc-word-bg)', fg: 'var(--text-info-13)' },
  DOCX: { bg: 'var(--doc-word-bg)', fg: 'var(--text-info-13)' },
  XLS: { bg: 'var(--doc-sheet-bg)', fg: 'var(--text-success-6)' },
  XLSX: { bg: 'var(--doc-sheet-bg)', fg: 'var(--text-success-6)' },
  CSV: { bg: 'var(--doc-sheet-bg)', fg: 'var(--text-success-6)' },
  PPT: { bg: 'var(--doc-slides-bg)', fg: 'var(--text-warning-6)' },
  PPTX: { bg: 'var(--doc-slides-bg)', fg: 'var(--text-warning-6)' },
  ZIP: { bg: 'var(--doc-archive-bg)', fg: 'var(--text-info-14)' },
  RAR: { bg: 'var(--doc-archive-bg)', fg: 'var(--text-info-14)' },
  TXT: { bg: 'var(--surface-neutral-28)', fg: 'var(--text-neutral-14)' },
};
// For pre-filling a <input type="datetime-local">, which needs local time with no
// timezone suffix — `toISOString()` would shift it to UTC and show the wrong hour.
function toDatetimeLocalValue(date: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function formatFileSize(bytes?: number | null) {
  if (!bytes) return '';
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 100) / 10} kB`;
  return `${Math.round(bytes / 100_000) / 10} MB`;
}
// A media message whose file failed to persist (e.g. a transient download error on the
// worker) renders an <img> with no valid src; swap it for a clear placeholder instead of
// the browser's broken-image icon sitting next to raw alt text.
// Motivo legible de un envío fallido (Message.error lo escribe el outbound-worker).
function sendFailureReason(error?: string | null) {
  if (!error) return 'WhatsApp no confirmó el envío.';
  if (/escanear el QR|QR nuevo|sesión de WhatsApp fue cerrada/i.test(error)) return 'La línea está desconectada: hay que escanear el QR en WhatsApp → líneas.';
  if (/no se reconectó/i.test(error)) return 'La línea no se reconectó a tiempo.';
  if (/Media upload failed/i.test(error)) return 'WhatsApp no aceptó el archivo al subirlo.';
  if (/aún no está conectado/i.test(error)) return 'La línea no estaba conectada.';
  return error.length > 120 ? `${error.slice(0, 120)}…` : error;
}

const MEDIA_LABELS: Record<string, string> = { IMAGE: 'Imagen', VIDEO: 'Video', AUDIO: 'Audio', DOCUMENT: 'Documento', STICKER: 'Sticker' };

// Adjunto que no se pudo guardar al llegar (mediaUrl vacío): en vez de un "no disponible"
// mudo, se dice qué pasó y se ofrece reintentar. El worker además lo reintenta solo
// (2 min, 10 min, 30 min, 2 h, 6 h) — ver apps/worker/src/media-recovery.ts.
function MediaUnavailable({ message, retrying, onRetry }: { message: Message; retrying: boolean; onRetry: () => void }) {
  const label = MEDIA_LABELS[message.type] || 'Archivo';
  const error = message.metadata?.mediaError;
  const autoRetry = message.metadata?.mediaRetryAt && new Date(message.metadata.mediaRetryAt).getTime() > Date.now();
  const reason = !error ? null
    : /no está conectada/.test(error) ? 'La línea no está conectada en este momento.'
    : /no guardó los datos/.test(error) ? 'Este mensaje es antiguo y no se puede volver a descargar.'
    : 'WhatsApp no entregó el archivo al recibirlo.';
  return (
    <div className="media-unavailable" role="group" aria-label={`${label} no disponible`}>
      <AlertCircle size={18} aria-hidden="true" />
      <div className="media-unavailable-copy">
        <strong>{label} no disponible</strong>
        {reason && <span>{reason}{autoRetry ? ' Se reintentará automáticamente.' : ''}</span>}
        {message.caption && <span className="media-unavailable-caption">{message.caption}</span>}
      </div>
      <button type="button" className="button small" disabled={retrying} onClick={onRetry}>
        {retrying ? 'Descargando…' : 'Reintentar descarga'}
      </button>
    </div>
  );
}

function handleMediaError(e: SyntheticEvent<HTMLImageElement>) {
  e.currentTarget.style.display = 'none';
  const fallback = e.currentTarget.nextElementSibling as HTMLElement | null;
  if (fallback) fallback.style.display = 'flex';
}
// Muchos anuncios comparten título ("Chatea con nosotros"); lo que los distingue es el código del
// enlace corto (fb.me/XXXX), así que se agrega al texto del chip.
// Tarjeta del anuncio dentro del primer mensaje, como la muestra WhatsApp en un chat que llegó
// por un anuncio de Click-to-WhatsApp: miniatura, título, texto y enlace al anuncio. La miniatura
// es una URL del CDN de Facebook que caduca; si ya no carga, la tarjeta queda sin imagen.
function AdReplyCard({ ad }: { ad: AdOrigin }) {
  // externalAdReply también lo usan vistas previas que no son anuncios: solo se muestra si es un
  // anuncio de verdad (sourceType 'ad' o trae el id de clic de Click-to-WhatsApp).
  if (ad.sourceType !== 'ad' && !ad.ctwaClid) return null;
  if (!ad.title && !ad.body && !ad.sourceUrl) return null;
  const app = ad.conversionApp?.toLowerCase().includes('instagram') ? 'Instagram' : 'Facebook';
  const content = (
    <>
      {ad.thumbnailUrl && <img className="ad-reply-thumb" src={ad.thumbnailUrl} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
      <span className="ad-reply-copy">
        <span className="ad-reply-kicker"><Megaphone size={11} />Anuncio de {app}</span>
        {ad.title && <strong>{ad.title}</strong>}
        {ad.body && <span className="ad-reply-body">{ad.body}</span>}
        {ad.sourceUrl && <span className="ad-reply-link">{hostnameFromUrl(ad.sourceUrl)} · Ver anuncio</span>}
      </span>
    </>
  );
  return ad.sourceUrl
    ? <a className="ad-reply-card" href={ad.sourceUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="Abrir el anuncio">{content}</a>
    : <div className="ad-reply-card">{content}</div>;
}
function adOriginLabel(ad: AdOrigin) {
  const code = ad.sourceUrl?.replace(/[?#].*$/, '').split('/').filter(Boolean).pop();
  return `Anuncio${ad.title ? `: ${ad.title}` : ''}${code ? ` (${code})` : ''}`;
}
function parseVCard(vcard?: string) {
  if (!vcard) return { name: undefined as string | undefined, phones: [] as string[] };
  // Desdobla líneas partidas (RFC 6350) y acepta prefijos de grupo de iPhone ("item1.TEL;...").
  const lines = vcard.replace(/\r?\n[ \t]/g, '').split(/\r?\n/).map((line) => line.replace(/^[\w-]+\./, ''));
  const value = (line: string) => line.slice(line.indexOf(':') + 1).trim();
  const name = lines.find((line) => /^FN[;:]/i.test(line));
  const phones = lines
    .filter((line) => /^TEL[;:]/i.test(line))
    .map((line) => value(line) || line.match(/waid=(\d+)/i)?.[1] || '')
    .filter(Boolean);
  return { name: name ? value(name) || undefined : undefined, phones };
}
// Adjuntos pendientes del compositor: se acumulan (arrastrar/pegar/elegir) y se envían juntos.
type PendingAttachment = { id: string; file: File; previewUrl: string | null };
const MAX_PENDING_FILES = 10;
function isImageFile(file: File) { return file.type.startsWith('image/'); }
function isVideoFile(file: File) { return file.type.startsWith('video/'); }

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];


// Lista de mensajes y filas de chats extraídas y memoizadas: escribir en el compositor cambia
// el estado de la página en cada tecla, y sin esto se redibujaban todas las burbujas y todos los
// chats en cada pulsación. `api` es estable (delega en la última versión de cada handler), por
// eso lo que cambia el dibujado se pasa como props (invalidators) y no dentro de `api`.
type MessageListApi = {
  renderMessageBody: (message: Message) => ReactNode;
  toggleMessageSelected: (id: string) => void;
  startReply: (message: Message) => void;
  toggleMessageMenu: (e: { currentTarget: HTMLElement }, id: string) => void;
  toggleReactionMenu: (e: { currentTarget: HTMLElement }, id: string) => void;
  scrollToMessage: (id: string) => void;
  quoteSenderLabel: (quoted: { direction: string; author?: Author | null }) => string;
  quoteSnippet: (quoted: { type: string; body?: string | null; caption?: string | null; fileName?: string | null }) => string;
  openAuthorChat: (author: Author) => void;
};
// Avisos del chat para los agentes (ConversationEvent): presencia del visitante de Clienera Chat.
type ChatEvent = { id: string; conversationId: string; type: string; data?: { via?: string | null } | null; createdAt: string };

function viaLabel(via?: string | null) {
  if (!via) return '';
  if (via === 'widget') return 'desde el widget de la web';
  if (via === 'email') return 'desde el enlace del correo';
  if (via === 'code') return 'desde otro dispositivo, verificado con código';
  if (via === 'unverified') return 'desde otro dispositivo, sin verificar (no ve el historial anterior)';
  const origin = linkSourceInfo(via);
  return origin ? (via === 'link' ? 'por el enlace' : `vía ${origin.label}`) : '';
}

function ChatEventRow({ event }: { event: ChatEvent }) {
  const joined = event.type === 'visitor_joined';
  const via = joined ? viaLabel(event.data?.via) : '';
  return (
    <div className={`chat-event ${joined ? 'joined' : 'left'}${event.data?.via === 'unverified' ? ' unverified' : ''}`} title={fullDateTime(event.createdAt)}>
      <span className="chat-event-dot" aria-hidden="true" />
      <span>{joined ? 'El cliente se conectó' : 'El cliente salió del chat'}{via ? ` · ${via}` : ''} · {clockTime(event.createdAt)}</span>
    </div>
  );
}

const MessageList = memo(function MessageList({ messages, events, selectMode, selectedMessageIds, highlightMessageId, api }: {
  messages: Message[];
  events: ChatEvent[];
  selectMode: boolean;
  selectedMessageIds: Set<string>;
  highlightMessageId: string | null;
  // Solo para invalidar: renderMessageBody / quoteSenderLabel leen estas cosas de la página.
  savedStickerMsgIds: Set<string>;
  retryingMedia: Set<string>;
  resendingIds: Set<string>;
  conversations: Conversation[];
  selectedId: string | null;
  api: MessageListApi;
}) {
  // Cada aviso va justo antes del primer mensaje posterior; los más nuevos que el último
  // mensaje van al final. Los anteriores al mensaje más antiguo cargado no se muestran
  // hasta cargar esa página ("cargar mensajes anteriores").
  const { eventsBefore, trailingEvents } = useMemo(() => {
    const before = new Map<string, ChatEvent[]>();
    const trailing: ChatEvent[] = [];
    if (!messages.length) return { eventsBefore: before, trailingEvents: events };
    const oldest = messages[0].createdAt;
    let i = 0;
    for (const event of events) {
      if (event.createdAt < oldest) continue;
      while (i < messages.length && messages[i].createdAt < event.createdAt) i += 1;
      if (i >= messages.length) { trailing.push(event); continue; }
      const list = before.get(messages[i].id) ?? [];
      list.push(event);
      before.set(messages[i].id, list);
    }
    return { eventsBefore: before, trailingEvents: trailing };
  }, [messages, events]);
  return (
    <>
{messages.map((message, index) => (
                  <Fragment key={message.id}>
                  {(index === 0 || !isSameDay(messages[index - 1].createdAt, message.createdAt)) && (
                    <div className="day-separator" title={fullDateTime(message.createdAt)}><span>{daySeparatorLabel(message.createdAt)}</span></div>
                  )}
                  {eventsBefore.get(message.id)?.map((event) => <ChatEventRow key={event.id} event={event} />)}
                  <div
                    id={`msg-${message.id}`}
                    className={`message-bubble ${message.direction === 'OUTBOUND' ? 'out' : ''} ${highlightMessageId === message.id ? 'highlight' : ''} ${selectedMessageIds.has(message.id) ? 'selected' : ''}`}
                    onClick={() => { if (selectMode) api.toggleMessageSelected(message.id); }}
                    onDoubleClick={(e) => {
                      // Doble clic en la burbuja = "Responder". Se ignora sobre lo que ya hace algo
                      // con el clic (botones, enlaces, media, la cita) y en modo selección.
                      if (selectMode) return;
                      if ((e.target as HTMLElement).closest('button, a, input, video, audio, img, textarea, select')) return;
                      window.getSelection()?.removeAllRanges();
                      api.startReply(message);
                    }}
                  >
                    {selectMode && (
                      <input
                        type="checkbox"
                        className="message-select-checkbox"
                        checked={selectedMessageIds.has(message.id)}
                        onChange={() => api.toggleMessageSelected(message.id)}
                        onClick={(e) => e.stopPropagation()}
                      />
                    )}
                    {!selectMode && !isTempMessage(message.id) && (
                      <>
                        <button className="message-menu-trigger" onClick={(e) => api.toggleMessageMenu(e, message.id)} title="Más opciones"><ChevronDown size={13} /></button>
                        <button className="message-react-trigger" onClick={(e) => api.toggleReactionMenu(e, message.id)} title="Reaccionar"><Smile size={13} /></button>
                      </>
                    )}
                    {message.direction === 'INBOUND' && authorName(message.author) && (
                      <button className="message-author" onClick={(e) => { e.stopPropagation(); api.openAuthorChat(message.author!); }} title="Abrir el chat con esta persona">{authorName(message.author)}</button>
                    )}
                    {message.direction === 'OUTBOUND' && message.metadata?.sentFromPhone && (
                      <span className="message-from-phone" title="Escrito directamente desde el teléfono de la línea, no desde el panel">📱 Desde el teléfono</span>
                    )}
                    {message.quotedMessage && (
                      <button className="message-quote" onClick={(e) => { e.stopPropagation(); api.scrollToMessage(message.quotedMessage!.id); }}>
                        <strong>{api.quoteSenderLabel(message.quotedMessage)}</strong>
                        <span>{api.quoteSnippet(message.quotedMessage)}</span>
                      </button>
                    )}
                    {message.metadata?.ad && <AdReplyCard ad={message.metadata.ad} />}
                    {api.renderMessageBody(message)}
                    {message.reactions && message.reactions.length > 0 && (
                      <div className="message-reactions">{[...new Set(message.reactions.map((r) => r.emoji))].join(' ')}</div>
                    )}
                    <div className="message-time" title={fullDateTime(message.createdAt)}>
                      {message.pinned && <Pin size={10} className="message-badge-pin" />}
                      {message.starred && <Star size={10} className="message-badge-star" />}
                      {/* No se muestra el texto original, igual que hace WhatsApp: solo un
                          aviso de que este mensaje ya no es el que se envio primero. El
                          texto viejo se guarda en metadata.originalBody solo para auditoria. */}
                      {message.metadata?.edited && (
                        <span className="message-edited" title="Mensaje editado">
                          <Pencil size={10} /> editado
                        </span>
                      )}
                      {clockTime(message.createdAt)}
                      {message.direction === 'OUTBOUND' && statusIcon(message.status)}
                    </div>
                  </div>
                  </Fragment>
                ))}
      {trailingEvents.map((event) => <ChatEventRow key={event.id} event={event} />)}
    </>
  );
});

const ChatRow = memo(function ChatRow({ conversation, active, showAgent, typing, onOpen, onTogglePin, onToggleArchive }: {
  conversation: Conversation;
  active: boolean;
  showAgent: boolean;
  typing: boolean;
  onOpen: (id: string) => void;
  onTogglePin: (e: { stopPropagation: () => void }, conversation: Conversation) => void;
  onToggleArchive: (conversation: Conversation) => void;
}) {
  const waiting = awaitingReply(conversation);
  const lastMessage = conversation.messages[0];
  return (

              <button className={`chat-row ${active ? 'active' : ''} ${conversation.pinned ? 'pinned' : ''}`} key={conversation.id} style={{ borderLeftColor: conversation.stage?.color || 'transparent' }} onClick={() => onOpen(conversation.id)}>
                <div className="chat-avatar">{avatarContent(conversation.contact)}</div>
                <div className="chat-copy">
                  <div className="chat-copy-name-row">
                    <strong>{displayName(conversation.contact)}</strong>
                    {conversation.instance.provider === 'CLIENERA_CHAT' && (
                      <span className="channel-badge" title="Clienera Chat">💬</span>
                    )}
                    {conversation.archived && <span className="chat-archived-tag" title="Chat archivado">Archivado</span>}
                    {conversation.contact.tags && conversation.contact.tags.length > 0 && (
                      <span className="chat-row-tags">
                        {conversation.contact.tags.slice(0, 4).map(({ tag }) => <span key={tag.id} className="tag-dot" style={{ background: tag.color }} title={tag.name} />)}
                      </span>
                    )}
                  </div>
                  <span className={typing ? 'chat-row-typing' : undefined}>
                    {/* Checks del último mensaje si lo enviamos nosotros, como en la lista de WhatsApp. */}
                    {!typing && lastMessage?.direction === 'OUTBOUND' && !lastMessage.deleted && (
                      <span className={`chat-row-status ${lastMessage.status.toLowerCase()}`}>{statusIcon(lastMessage.status)}</span>
                    )}
                    {typing ? 'Escribiendo...' : lastText(conversation)}
                  </span>
                  {showAgent && (
                    <span className={`chat-row-agent ${conversation.assignedUser ? '' : 'unassigned'}`} title={conversation.assignedUser ? `Asignado a ${conversation.assignedUser.name}` : 'Sin asignar'}>
                      <User size={10} />
                      {conversation.assignedUser ? conversation.assignedUser.name : 'Sin asignar'}
                    </span>
                  )}
                  {waiting && <span className={`chat-awaiting ${waiting.level}`}>⏰ {waiting.label}</span>}
                </div>
                <div>
                  <div className={`chat-time ${waiting ? `awaiting-${waiting.level}` : ''}`} title={fullDateTime(conversation.lastMessageAt)}><span className="chat-time-day">{chatListDayLabel(conversation.lastMessageAt)}</span><span>{clockTime(conversation.lastMessageAt)}</span></div>
                  {conversation.unreadCount > 0 && <div className="chat-unread">{conversation.unreadCount > 9 ? '9+' : conversation.unreadCount}</div>}
                </div>
                <span className="chat-row-actions">
                  <span
                    className="chat-pin-toggle"
                    role="button"
                    tabIndex={0}
                    onClick={(e) => void onTogglePin(e, conversation)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void onTogglePin(e, conversation); } }}
                    title={conversation.pinned ? 'Desfijar chat' : 'Fijar chat'}
                  ><Pin size={13} /></span>
                  <span
                    className="chat-archive-toggle"
                    role="button"
                    tabIndex={0}
                    onClick={(e) => { e.stopPropagation(); onToggleArchive(conversation); }}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onToggleArchive(conversation); } }}
                    title={conversation.archived ? 'Desarchivar chat (solo en el panel)' : 'Archivar chat (solo en el panel; no cambia el WhatsApp del teléfono)'}
                  >{conversation.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}</span>
                </span>
              </button>
  );
});

export default function ConversationsPage() {
  const { theme } = useTheme();
  const confirm = useConfirm();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Below ~850px the list and the open chat can't share the screen (WhatsApp's own mobile
  // pattern): only one is visible at a time, this tracks which. Starts closed so a phone
  // lands on the conversation list first, not whatever conversation auto-selected on load.
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  // Debajo de 1200px el panel de contacto (etiquetas, notas, incidencias, asignación) no
  // cabe como tercera columna y se oculta por completo en el CSS — este estado lo muestra
  // como un panel deslizable bajo demanda en vez de dejarlo inalcanzable en tablet/celular.
  const [contactPanelOpen, setContactPanelOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const messagesRef = useRef<Message[]>(messages);
  messagesRef.current = messages;
  const [search, setSearch] = useState('');
  // La búsqueda vive escondida detrás de la lupa (como WhatsApp) para no gastar una fila entera.
  const [searchOpen, setSearchOpen] = useState(false);
  // "Pantalla grande": la bandeja tapa el menú lateral y la barra superior dentro de la misma
  // pestaña (no es la pantalla completa del navegador). Se recuerda por navegador.
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { try { setExpanded(localStorage.getItem('brainwsp_inbox_expanded') === '1'); } catch {} }, []);
  const toggleExpanded = () => setExpanded((current) => {
    try { localStorage.setItem('brainwsp_inbox_expanded', current ? '0' : '1'); } catch {}
    return !current;
  });
  const [filterAgent, setFilterAgent] = useState('');
  // Multi-seleccion, resueltas en el servidor (ver conversationsQuery) — no solo sobre lo
  // ya cargado en pantalla, a diferencia de filterAgent de arriba.
  const [filterDept, setFilterDept] = useState<string[]>([]);
  const [filterProject, setFilterProject] = useState<string[]>([]);
  const [filterStage, setFilterStage] = useState<string[]>([]);
  const [filterTags, setFilterTags] = useState<string[]>([]);
  const [dateFilter, setDateFilter] = useState<DatePreset>('all');
  const [quickFilter, setQuickFilter] = useState<string>('all');
  // Selector de línea: con varios números en la cuenta, la bandeja muestra uno a la vez ('' =
  // todas). Por defecto el último elegido en este navegador, o la primera línea vinculada.
  const [lines, setLines] = useState<LineSummary[]>([]);
  const [lineFilter, setLineFilter] = useState('');
  const [linesReady, setLinesReady] = useState(false);
  const lineFilterRef = useRef('');
  useEffect(() => { lineFilterRef.current = lineFilter; }, [lineFilter]);
  // Re-evalúa "sin responder" (depende de la hora actual) sin esperar a que llegue un mensaje.
  const [, setAwaitingTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setAwaitingTick((n) => n + 1), 5 * 60_000);
    return () => clearInterval(timer);
  }, []);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [quickMenuOpen, setQuickMenuOpen] = useState(false);
  const quickMenuRef = useRef<HTMLDivElement>(null);
  const [chatHeaderMenuOpen, setChatHeaderMenuOpen] = useState(false);
  const chatHeaderMenuRef = useRef<HTMLDivElement>(null);
  const quickMenuButtonRef = useRef<HTMLButtonElement>(null);
  const [quickMenuPos, setQuickMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [teamUsers, setTeamUsers] = useState<TeamUser[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [converting, setConverting] = useState(false);
  const [companyTags, setCompanyTags] = useState<Tag[]>([]);
  const [stagesByDept, setStagesByDept] = useState<Record<string, Stage[]>>({});
  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const [newTagName, setNewTagName] = useState('');
  const [newTagColor, setNewTagColor] = useState('#6b8afd');
  const [editingTagId, setEditingTagId] = useState<string | null>(null);
  const [editingTagName, setEditingTagName] = useState('');
  // Escape must discard the edit, not save it — but the input's onBlur (which saves) fires
  // right after Escape unmounts it, so this flag tells that blur "this close was a cancel".
  const cancelTagEditRef = useRef(false);
  const tagMenuRef = useRef<HTMLDivElement>(null);
  const [aiPromptModal, setAiPromptModal] = useState(false);
  const [aiPromptDraft, setAiPromptDraft] = useState('');
  const [aiPromptSaving, setAiPromptSaving] = useState(false);
  const [knowledgeEntries, setKnowledgeEntries] = useState<Array<{ id: string; title: string; content: string }>>([]);
  const [newKnowledgeTitle, setNewKnowledgeTitle] = useState('');
  const [newKnowledgeContent, setNewKnowledgeContent] = useState('');
  const [knowledgeSaving, setKnowledgeSaving] = useState(false);
  const [identity, setIdentity] = useState({ id: '', role: '' });

  const [pendingFiles, setPendingFiles] = useState<PendingAttachment[]>([]);
  // Espejo del estado para poder liberar las URLs locales y contar el cupo sin esperar al render.
  const pendingFilesRef = useRef<PendingAttachment[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const dragCounterRef = useRef(0);
  // The four composer actions (adjuntar/emoji/stickers/respuestas rápidas) used to be four
  // separate icon buttons crowding the bar above the textarea — now they live behind one
  // "+" button, and this is the single anchor every one of their popovers positions itself
  // from (see the position-calc effects below, which all read composerMenuButtonRef).
  const [showComposerMenu, setShowComposerMenu] = useState(false);
  const [composerMenuPos, setComposerMenuPos] = useState<{ top: number; left: number } | null>(null);
  const composerMenuButtonRef = useRef<HTMLButtonElement>(null);
  const composerMenuRef = useRef<HTMLDivElement>(null);
  const [showEmoji, setShowEmoji] = useState(false);
  const [showStickerTray, setShowStickerTray] = useState(false);
  const [stickerTrayPos, setStickerTrayPos] = useState<{ top: number; left: number } | null>(null);
  const stickerTrayRef = useRef<HTMLDivElement>(null);
  const [stickers, setStickers] = useState<Array<{ id: string }>>([]);
  const [savedStickerMsgIds, setSavedStickerMsgIds] = useState<Set<string>>(new Set());
  // Adjuntos con "Reintentar descarga" en curso (se limpian al llegar el message.updated o a los 45 s).
  const [retryingMedia, setRetryingMedia] = useState<Set<string>>(new Set());
  // Mensajes fallidos con "Reenviar" en curso.
  const [resendingIds, setResendingIds] = useState<Set<string>>(new Set());
  // Avisos del chat abierto ("se conectó · vía Instagram", "salió").
  const [chatEvents, setChatEvents] = useState<ChatEvent[]>([]);
  const resendFailedMessage = async (message: Message) => {
    if (!selectedId) return;
    if (isTempMessage(message.id)) { retryQueuedText(message.id); return; }
    setResendingIds((current) => new Set(current).add(message.id));
    try {
      const updated = await apiFetch<Message>(`/conversations/${selectedId}/messages/${message.id}/resend`, { method: 'POST' });
      setMessages((current) => current.map((item) => item.id === message.id ? { ...item, ...updated } : item));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo reenviar el mensaje');
    } finally {
      setResendingIds((current) => { const next = new Set(current); next.delete(message.id); return next; });
    }
  };
  const retryMediaDownload = async (message: Message) => {
    if (!selectedId) return;
    setRetryingMedia((current) => new Set(current).add(message.id));
    const done = () => setRetryingMedia((current) => { const next = new Set(current); next.delete(message.id); return next; });
    setTimeout(done, 45_000);
    try {
      const res = await apiFetch<{ available: boolean }>(`/conversations/${selectedId}/messages/${message.id}/retry-media`, { method: 'POST' });
      if (res.available) {
        // Ya estaba guardado (otro agente o el reintento automático se adelantó): solo mostrarlo.
        setMessages((current) => current.map((item) => item.id === message.id ? { ...item, mediaUrl: item.mediaUrl ?? 'disponible' } : item));
        done();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo reintentar la descarga');
      done();
    }
  };
  const [stickerUploading, setStickerUploading] = useState(false);
  const stickerFileInputRef = useRef<HTMLInputElement>(null);
  const [showQuickReplyTray, setShowQuickReplyTray] = useState(false);
  const [quickReplyTrayPos, setQuickReplyTrayPos] = useState<{ top: number; left: number } | null>(null);
  const quickReplyTrayRef = useRef<HTMLDivElement>(null);
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [editingQuickReplyId, setEditingQuickReplyId] = useState<string | null>(null);
  const [qrShortcutDraft, setQrShortcutDraft] = useState('');
  const [qrTitleDraft, setQrTitleDraft] = useState('');
  const [qrContentDraft, setQrContentDraft] = useState('');
  const [qrSaving, setQrSaving] = useState(false);
  const [qrFilesDraft, setQrFilesDraft] = useState<QuickReplyDraftFile[]>([]);
  const [qrMediaUploading, setQrMediaUploading] = useState(false);
  const qrFileInputRef = useRef<HTMLInputElement>(null);
  const qrFormRef = useRef<HTMLDivElement>(null);
  const [qrDepartmentDraft, setQrDepartmentDraft] = useState('');
  const [qrTraySearch, setQrTraySearch] = useState('');
  // Última respuesta rápida insertada en el compositor: al elegir otra, se quita su texto y
  // sus archivos (reemplazo) en vez de sumarse.
  const lastQuickReplyRef = useRef<{ content: string; fileIds: string[] } | null>(null);
  const [qrSendingId, setQrSendingId] = useState<string | null>(null);
  const [qrAutocompleteOpen, setQrAutocompleteOpen] = useState(false);
  const [qrAutocompleteMatches, setQrAutocompleteMatches] = useState<QuickReply[]>([]);
  const [qrAutocompleteIndex, setQrAutocompleteIndex] = useState(0);
  // Popover "@" del composer: null = cerrado, string = lo escrito tras la "@".
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionItems, setMentionItems] = useState<Contact[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionLoading, setMentionLoading] = useState(false);
  const mentionReqRef = useRef(0);
  const mentionListRef = useRef<HTMLDivElement>(null);
  // Menciones puestas con "@": el texto lleva "@Nombre"; el servidor lo cambia por "@telefono".
  const mentionsRef = useRef<Array<{ contactId: string; label: string }>>([]);
  const [emojiPos, setEmojiPos] = useState<{ top: number; left: number } | null>(null);
  const emojiPopoverRef = useRef<HTMLDivElement>(null);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const [openMessageMenuId, setOpenMessageMenuId] = useState<string | null>(null);
  const [messageMenuPos, setMessageMenuPos] = useState<{ top: number; left: number } | null>(null);
  const messageMenuButtonRef = useRef<HTMLElement | null>(null);
  const messageMenuRef = useRef<HTMLDivElement>(null);
  const [forwardMessageId, setForwardMessageId] = useState<string | null>(null);
  const [forwardSearch, setForwardSearch] = useState('');
  const [bulkForwardOpen, setBulkForwardOpen] = useState(false);
  const [shareContactOpen, setShareContactOpen] = useState(false);
  const [shareContactSearch, setShareContactSearch] = useState('');
  const [shareContactResults, setShareContactResults] = useState<Conversation[]>([]);
  const [shareContactLoading, setShareContactLoading] = useState(false);

  // "Responder" (reply/quote a message), WhatsApp Web style.
  const [replyToMessage, setReplyToMessage] = useState<Message | null>(null);
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null);

  // "Seleccionar" (multi-select messages to bulk-forward/copy/star).
  const [selectMode, setSelectMode] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(new Set());

  // Hover quick-react popover (6 common emojis + "+" for the full picker), same as WA Web.
  const [reactionMessageId, setReactionMessageId] = useState<string | null>(null);
  const [reactionPos, setReactionPos] = useState<{ top: number; left: number } | null>(null);
  const [reactionMoreOpen, setReactionMoreOpen] = useState(false);
  const reactionButtonRef = useRef<HTMLElement | null>(null);
  const reactionMenuRef = useRef<HTMLDivElement>(null);

  const [notesDraft, setNotesDraft] = useState('');
  const [notesSaving, setNotesSaving] = useState(false);
  const [notesSaved, setNotesSaved] = useState(false);
  const notesSavedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // WhatsApp's pushName (the contact's own phone display name) is often not what the
  // business actually calls this client — this lets an agent correct it, same
  // inline-edit-with-cancel pattern as the tag rename above.
  const [editingContactName, setEditingContactName] = useState(false);
  const [contactNameDraft, setContactNameDraft] = useState('');
  const cancelContactNameEditRef = useRef(false);

  const [incidentModal, setIncidentModal] = useState(false);
  const [incidentType, setIncidentType] = useState<IncidentType>('BUG');
  const [incidentDepartmentId, setIncidentDepartmentId] = useState('');
  const [incidentSubject, setIncidentSubject] = useState('');
  const [incidentMessage, setIncidentMessage] = useState('');
  const [incidentSaving, setIncidentSaving] = useState(false);
  const [incidentError, setIncidentError] = useState('');
  const [incidentSent, setIncidentSent] = useState(false);

  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [appointmentModal, setAppointmentModal] = useState(false);
  const [appointmentTitle, setAppointmentTitle] = useState('');
  const [appointmentDescription, setAppointmentDescription] = useState('');
  const [appointmentLocation, setAppointmentLocation] = useState('');
  const [appointmentStart, setAppointmentStart] = useState('');
  const [appointmentEnd, setAppointmentEnd] = useState('');
  const [appointmentSaving, setAppointmentSaving] = useState(false);
  const [appointmentError, setAppointmentError] = useState('');

  const [newChatModal, setNewChatModal] = useState(false);
  const [newChatInstances, setNewChatInstances] = useState<Array<{ id: string; name: string; status: string }>>([]);
  const [newChatInstanceId, setNewChatInstanceId] = useState('');
  const [newChatCountry, setNewChatCountry] = useState(DEFAULT_COUNTRY);
  const [newChatDial, setNewChatDial] = useState('');
  const [newChatPhone, setNewChatPhone] = useState('');
  const [newChatName, setNewChatName] = useState('');
  const [newChatText, setNewChatText] = useState('');
  const [newChatSaving, setNewChatSaving] = useState(false);
  const [newChatError, setNewChatError] = useState('');

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messageStreamRef = useRef<HTMLDivElement>(null);
  // Cantidad de mensajes ya vista (para contar solo los NUEVOS en el botón ↓).
  const prevMsgCountRef = useRef(0);
  // Paginación del hilo ("cargar mensajes anteriores").
  const messagesChatRef = useRef<string | null>(null);
  const restoreScrollRef = useRef<{ height: number; top: number } | null>(null);
  const [olderState, setOlderState] = useState({ hasMore: false, loading: false });
  const olderStateRef = useRef(olderState);
  olderStateRef.current = olderState;
  // `true` mientras el agente esté al final del hilo; en cuanto sube a leer historial se
  // apaga y el auto-scroll deja de robarle la posición. Es un ref y no estado a propósito:
  // cambia en cada evento de scroll y no debe provocar re-render.
  const anclarAbajoRef = useRef(true);
  // Botón flotante "ir al final" y contador de mensajes que llegaron mientras se leía arriba.
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [jumpNewCount, setJumpNewCount] = useState(0);
  // Cuándo abrió el chat y cuándo fue la última acción real del agente (rueda, toque, tecla,
  // arrastre). Solo una acción real suelta el fondo: el diagnóstico en producción mostró que
  // las fotos al cargar disparaban un `scroll` "a mitad" que apagaba el ancla sin que nadie
  // tocara nada, y el chat quedaba arriba o parpadeando.
  const scrollUserRef = useRef({ openedAt: 0, lastUserAt: 0 });
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // La fila "Archivados" se cuenta en el servidor: la bandeja ya no trae los archivados.
  const [archivedSummary, setArchivedSummary] = useState({ count: 0, unread: 0 });
  const loadArchivedSummary = useCallback(() => {
    const line = lineFilterRef.current;
    apiFetch<{ count: number; unread: number }>(`/conversations/archived-summary${line ? `?instanceId=${line}` : ''}`).then(setArchivedSummary).catch(() => undefined);
  }, []);

  const loadLines = useCallback(() => {
    apiFetch<LineSummary[]>('/conversations/lines').then(setLines).catch(() => undefined);
  }, []);
  // Primera carga: elige la línea inicial antes de pedir la bandeja, para no mostrar todo
  // mezclado un instante y luego saltar a una sola línea.
  useEffect(() => {
    apiFetch<LineSummary[]>('/conversations/lines')
      .then((data) => {
        setLines(data);
        let saved: string | null = null;
        try { saved = localStorage.getItem(LINE_FILTER_KEY); } catch { /* modo privado */ }
        // Enlace directo a un chat (?id=, ej. desde Pipelines): todas las líneas, para que ese chat
        // aparezca sea de la línea que sea.
        const linkedChat = new URLSearchParams(window.location.search).has('id');
        const initial = data.length <= 1 || linkedChat
          ? ''
          : saved === 'all'
            ? ''
            : saved && data.some((line) => line.id === saved)
              ? saved
              : (data.find((line) => line.lastConnectedAt) || data[0]).id;
        lineFilterRef.current = initial;
        setLineFilter(initial);
      })
      .catch(() => undefined)
      .finally(() => setLinesReady(true));
  }, []);
  // Los contadores de no leídos del selector se refrescan como mucho cada 3 s, aunque entren
  // muchos mensajes seguidos.
  const linesRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleLinesRefresh = useCallback(() => {
    if (linesRefreshTimer.current) return;
    linesRefreshTimer.current = setTimeout(() => { linesRefreshTimer.current = null; loadLines(); }, 3000);
  }, [loadLines]);
  const changeLineFilter = (value: string) => {
    try { localStorage.setItem(LINE_FILTER_KEY, value || 'all'); } catch { /* modo privado */ }
    lineFilterRef.current = value;
    setLineFilter(value);
    setSelectedId(null);
  };

  const loadConversations = useCallback(async () => {
    loadArchivedSummary();
    scheduleLinesRefresh();
    try {
      const data = await apiFetch<Conversation[]>(`/conversations${listQueryRef.current}`);
      setConversations((current) => {
        // A date filter can legitimately exclude the conversation the agent has open right
        // now — keep it in the list instead of yanking the open chat panel out from under them.
        const keepOpen = selectedIdRef.current && !data.some((item) => item.id === selectedIdRef.current)
          ? current.find((item) => item.id === selectedIdRef.current)
          : undefined;
        return sortConversations(keepOpen ? [...data, keepOpen] : data);
      });
      setSelectedId((current) => {
        if (current) return current;
        // Enlace directo desde otra página (ej. "Ver conversación" en Pipelines) — abre esa
        // conversación en vez de la primera de la lista.
        const requestedId = new URLSearchParams(window.location.search).get('id');
        if (requestedId && data.some((item) => item.id === requestedId)) return requestedId;
        return data[0]?.id || null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudieron cargar las conversaciones');
    }
  }, [loadArchivedSummary, scheduleLinesRefresh]);

  const loadMessages = useCallback(async (conversationId: string, retries = 3) => {
    try {
      const list = await apiFetch<Message[]>(`/conversations/${conversationId}/messages`);
      const sameChat = messagesChatRef.current === conversationId;
      messagesChatRef.current = conversationId;
      if (!sameChat) setOlderState({ hasMore: list.length >= INITIAL_PAGE, loading: false });
      // Al recargar el MISMO chat se conservan las páginas antiguas que el agente ya cargó
      // subiendo ("cargar mensajes anteriores"); antes se reemplazaba todo por los 500 últimos.
      setMessages((current) => {
        if (!sameChat || !list.length || !current.length) return list;
        const ids = new Set(list.map((m) => m.id));
        const first = list[0].createdAt;
        const older = current.filter((m) => !ids.has(m.id) && m.createdAt < first);
        if (older.length) prevMsgCountRef.current += older.length;
        // Los textos que todavía se están enviando (o fallaron) siguen visibles al final.
        const temps = current.filter((m) => isTempMessage(m.id) && !list.some((real) => matchesTemp(m, real)));
        return [...older, ...list, ...temps];
      });
      setConversations((current) => current.map((item) => item.id === conversationId ? { ...item, unreadCount: 0 } : item));
      // Un chat recién creado ("Nuevo chat") se carga con el primer mensaje todavía en cola, y el
      // aviso de "enviado" puede llegar antes que esta carga y perderse; sin él los ✓✓ tampoco
      // lo encuentran (vienen solo con el id de WhatsApp) y el reloj quedaba hasta recargar.
      const pending = list.some((item) => item.direction === 'OUTBOUND' && (item.status === 'QUEUED' || item.status === 'PROCESSING'));
      if (pending && retries > 0) {
        setTimeout(() => { if (selectedIdRef.current === conversationId) void loadMessages(conversationId, retries - 1); }, 3000);
      }
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudieron cargar los mensajes'); }
  }, []);

  useEffect(() => {
    void Promise.all([apiFetch<TeamUser[]>('/team/users'), apiFetch<Department[]>('/team/departments'), apiFetch<Project[]>('/team/projects'), apiFetch<Incident[]>('/incidents'), apiFetch<Tag[]>('/team/tags'), apiFetch<QuickReply[]>('/quick-replies'), apiFetch<Appointment[]>('/calendar/appointments')])
      .then(([users, deps, projs, incs, tags, replies, appts]) => { setTeamUsers(users.filter((user) => user.active)); setDepartments(deps.filter((dep) => dep.active)); setProjects(projs.filter((p) => p.active)); setIncidents(incs); setCompanyTags(tags); setQuickReplies(replies); setAppointments(appts); })
      .catch(() => undefined);
    // Aparte del Promise.all de arriba: el módulo CRM puede estar deshabilitado para este
    // agente (403), y eso no debe tumbar la carga del resto del panel — solo el botón de
    // "Convertir a trato" se queda sin mostrar.
    apiFetch<Lead[]>('/crm/leads').then(setLeads).catch(() => undefined);
  }, []);

  useEffect(() => {
    try {
      const user = getStoredUser<{ id?: string; role?: string }>();
      setIdentity({ id: String(user.id || ''), role: String(user.role || '') });
    } catch {}
  }, []);
  useEffect(() => { if (selectedId) void loadMessages(selectedId); }, [selectedId, loadMessages]);
  useEffect(() => {
    setChatEvents([]);
    if (!selectedId) return;
    let cancelled = false;
    apiFetch<ChatEvent[]>(`/conversations/${selectedId}/events`).then((rows) => { if (!cancelled) setChatEvents(rows); }).catch(() => {});
    return () => { cancelled = true; };
  }, [selectedId]);

  // "Cargar mensajes anteriores": al acercarse al inicio del chat se pide la página anterior
  // (200) y se antepone sin mover lo que el agente está leyendo.
  const loadOlderMessages = useCallback(async () => {
    const chatId = selectedIdRef.current;
    const el = messageStreamRef.current;
    if (!chatId || !el || olderStateRef.current.loading || !olderStateRef.current.hasMore) return;
    const oldest = messagesRef.current[0];
    if (!oldest) return;
    setOlderState({ hasMore: true, loading: true });
    try {
      const page = await apiFetch<Message[]>(`/conversations/${chatId}/messages?before=${encodeURIComponent(oldest.id)}&limit=${OLDER_PAGE}`);
      if (selectedIdRef.current !== chatId) return;
      const ids = new Set(messagesRef.current.map((m) => m.id));
      const fresh = page.filter((m) => !ids.has(m.id));
      restoreScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
      prevMsgCountRef.current += fresh.length; // no cuenta como "mensajes nuevos" del botón ↓
      setMessages((current) => [...fresh, ...current]);
      setOlderState({ hasMore: page.length >= OLDER_PAGE, loading: false });
    } catch (err) {
      setOlderState({ hasMore: true, loading: false });
      setError(err instanceof Error ? err.message : 'No se pudieron cargar los mensajes anteriores');
    }
  }, []);

  // Tras anteponer una página: mantener a la vista el mismo mensaje. Si el navegador ya lo
  // ajustó solo (scroll anchoring), no se toca.
  useLayoutEffect(() => {
    const el = messageStreamRef.current;
    const saved = restoreScrollRef.current;
    if (!el || !saved) return;
    restoreScrollRef.current = null;
    const expected = saved.top + (el.scrollHeight - saved.height);
    if (Math.abs(el.scrollTop - expected) > 2) el.scrollTop = expected;
  }, [messages]);
  useEffect(() => { setContactPanelOpen(false); }, [selectedId]);

  // Land ready to type the moment an agent opens/switches a conversation, same as WhatsApp Web.
  useEffect(() => {
    if (!selectedId) return;
    const id = requestAnimationFrame(() => textareaRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [selectedId]);

  // Keep a single socket alive for the component's lifetime. Recreating it on every
  // conversation switch (previously a `[selectedId]` dependency) meant a full
  // disconnect/reconnect on each click, and any event arriving during that gap was lost.
  const selectedIdRef = useRef<string | null>(null);
  useEffect(() => { selectedIdRef.current = selectedId; }, [selectedId]);

  // Sonido al llegar un mensaje entrante — activado por defecto, el agente lo puede
  // silenciar desde el botón junto al buscador. Global al navegador, no por conversación.
  const [soundEnabled, setSoundEnabled] = useState(true);
  useEffect(() => { setSoundEnabled(readSoundPref(NOTIFICATION_SOUND_KEY, true)); }, []);
  const soundEnabledRef = useRef(true);
  useEffect(() => { soundEnabledRef.current = soundEnabled; }, [soundEnabled]);
  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      writeSoundPref(NOTIFICATION_SOUND_KEY, next);
      return next;
    });
  }, []);

  // "Escribiendo..." estilo WhatsApp Web (ver RealtimeGateway 'typing'/'contact.typing') —
  // socketRef guarda la conexión del efecto de abajo para que el composer (otra función,
  // otro closure) pueda emitir sin tener que levantar un segundo socket.
  const socketRef = useRef<ReturnType<typeof io> | null>(null);
  const [typingConversations, setTypingConversations] = useState<Set<string>>(new Set());
  const typingTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const typingActiveRef = useRef(false);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopTyping = useCallback(() => {
    if (typingTimeoutRef.current) { clearTimeout(typingTimeoutRef.current); typingTimeoutRef.current = null; }
    if (typingActiveRef.current) {
      typingActiveRef.current = false;
      socketRef.current?.emit('typing', { conversationId: selectedIdRef.current, typing: false });
    }
  }, []);
  const notifyTyping = useCallback(() => {
    if (!selectedIdRef.current) return;
    if (!typingActiveRef.current) {
      typingActiveRef.current = true;
      socketRef.current?.emit('typing', { conversationId: selectedIdRef.current, typing: true });
    }
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(stopTyping, 2500);
  }, [stopTyping]);

  // Debounced so the search box doesn't fire a request on every keystroke — the server now
  // does the actual matching (contact name/phone AND message content), unlike the instant
  // in-memory filters below.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  // Vista "Archivados" (como WhatsApp): la lista se pide al servidor con archived=only.
  const archivedView = quickFilter === 'archived';
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 350);
    return () => clearTimeout(timer);
  }, [search]);

  // `loadConversations` reads this via ref (not a hook dependency) so a socket reconnect
  // can call it without needing to know about the date/search filters — it always fetches
  // whatever's currently selected.
  const listQueryRef = useRef('');
  useEffect(() => {
    listQueryRef.current = conversationsQuery(dateFilter, debouncedSearch, filterDept, filterProject, filterStage, filterTags, false, archivedView, lineFilter);
  }, [dateFilter, debouncedSearch, filterDept, filterProject, filterStage, filterTags, archivedView, lineFilter]);
  useEffect(() => { if (linesReady) void loadConversations(); }, [dateFilter, debouncedSearch, filterDept, filterProject, filterStage, filterTags, archivedView, lineFilter, linesReady, loadConversations]);

  // "Compartir contacto" busca su propia lista en el servidor con SOLO el texto tipeado, en
  // vez de reusar `conversations` — ese array ya viene filtrado por lo que esté activo en la
  // barra lateral (etiqueta, fecha, departamento...), y compartir contacto no debería heredar
  // ese filtrado: uno quiere elegir de TODOS los contactos, no solo de los que calzan con el
  // filtro que se dejó puesto por otra razón.
  useEffect(() => {
    if (!shareContactOpen) { setShareContactResults([]); setShareContactLoading(false); return; }
    setShareContactLoading(true);
    const timer = setTimeout(() => {
      apiFetch<Conversation[]>(`/conversations${conversationsQuery('all', shareContactSearch, [], [], [], [], true)}`)
        .then(setShareContactResults)
        .catch(() => setShareContactResults([]))
        .finally(() => setShareContactLoading(false));
    }, 300);
    return () => clearTimeout(timer);
  }, [shareContactOpen, shareContactSearch]);

  // Checks de la lista de chats: el acuse de WhatsApp actualiza el último mensaje del chat al que
  // pertenece. Si no coincide con ninguno, se devuelve la misma lista y no se vuelve a pintar.
  const patchLastMessageStatus = useCallback((matches: (last: Conversation['messages'][number]) => boolean, status: string) => {
    setConversations((current) => {
      const index = current.findIndex((item) => item.messages[0] && matches(item.messages[0]));
      if (index === -1 || !statusUpgrade(current[index].messages[0].status, status)) return current;
      const next = [...current];
      next[index] = { ...next[index], messages: [{ ...next[index].messages[0], status }] };
      return next;
    });
  }, []);

  useEffect(() => {
    const socket = io(SOCKET_URL, { auth: { token: getToken() } });
    socketRef.current = socket;
    // A dropped connection (server redeploy, network blip) can miss events while it's down.
    // socket.io reconnects on its own but never replays what it missed, so every (re)connect
    // forces a full refetch to make sure the list can't get stuck showing stale data forever.
    socket.on('connect', () => void loadConversations());
    socket.on('message.created', (event: { message: Message; conversation: Conversation }) => {
      // Un chat archivado sigue archivado aunque llegue un mensaje (como WhatsApp): no suena y
      // solo actualiza el contador de la fila "Archivados".
      const archivedChat = !!event.conversation.archived;
      if (event.message.direction === 'INBOUND') {
        if (archivedChat) loadArchivedSummary();
        else scheduleLinesRefresh();
      }
      // Con una línea elegida, los chats de otras líneas no entran a la bandeja (solo suman en el
      // selector). Si el evento no dice su línea, se muestra igual, para no perder nada.
      const eventLine = event.conversation.instance?.id ?? (event.conversation as { instanceId?: string }).instanceId;
      const otherLine = !!lineFilterRef.current && !!eventLine && eventLine !== lineFilterRef.current;
      if (!otherLine) setConversations((current) => {
        const found = current.find((item) => item.id === event.conversation.id);
        const unread = selectedIdRef.current === event.conversation.id
          ? 0
          : (found?.unreadCount || 0) + (event.message.direction === 'INBOUND' ? 1 : 0);
        const next: Conversation = found
          ? { ...found, archived: event.conversation.archived ?? found.archived, unreadCount: unread, lastMessageAt: event.message.createdAt, messages: [event.message] }
          : { ...event.conversation, unreadCount: unread, messages: [event.message] };
        return sortConversations([next, ...current.filter((item) => item.id !== next.id)]);
      });
      if (selectedIdRef.current === event.conversation.id) {
        setMessages((current) => {
          if (current.some((item) => item.id === event.message.id)) return current;
          // Llegó por socket antes que la respuesta del envío: ocupa el lugar de su temporal.
          const temp = event.message.direction === 'OUTBOUND' ? current.find((item) => matchesTemp(item, event.message)) : undefined;
          return temp ? replaceTemp(current, temp.id, event.message) : [...current, event.message];
        });
        // El servidor incrementa `unreadCount` en todo mensaje entrante y solo `messages()`
        // lo reseteaba, así que hasta ahora el contador se limpiaba de rebote al recargar
        // el hilo. Sin esa recarga hay que marcarlo explícitamente, o el chat que el agente
        // está leyendo aparecería como no leído para el resto y en el tablero.
        if (event.message.direction === 'INBOUND') {
          void apiFetch(`/conversations/${event.conversation.id}/read`, { method: 'POST' }).catch(() => {});
        }
      }
      if (event.message.direction === 'INBOUND') {
        if (soundEnabledRef.current && !archivedChat) playNotificationSound();
        // "Llegó a la bandeja" (✓✓ gris en el widget) — ver RealtimeGateway
        // 'message:delivered'. El "leído" (✓✓ azul) real lo dispara el POST .../read de
        // arriba, no esto.
        socket.emit('message:delivered', { conversationId: event.conversation.id });
      }
    });
    socket.on('message.status', (data: { ids: string[]; status: string }) => {
      setMessages((current) => current.map((item) => (data.ids.includes(item.id) ? { ...item, status: data.status } : item)));
      patchLastMessageStatus((last) => data.ids.includes(last.id), data.status);
    });
    socket.on('contact.typing', (data: { conversationId: string; typing: boolean }) => {
      const timers = typingTimersRef.current;
      const existing = timers.get(data.conversationId);
      if (existing) clearTimeout(existing);
      if (data.typing) {
        // Red de seguridad si se pierde el 'typing:false' (el visitante se desconecta a
        // media escritura, etc.) — sin esto "Escribiendo..." podría quedarse pegado.
        timers.set(data.conversationId, setTimeout(() => {
          timers.delete(data.conversationId);
          setTypingConversations((current) => { const next = new Set(current); next.delete(data.conversationId); return next; });
        }, 6000));
        setTypingConversations((current) => new Set(current).add(data.conversationId));
      } else {
        timers.delete(data.conversationId);
        setTypingConversations((current) => { const next = new Set(current); next.delete(data.conversationId); return next; });
      }
    });
    // Estado de las líneas en vivo (aviso "línea desconectada" encima del cuadro de texto).
    socket.on('conversation.event', (event: ChatEvent) => {
      if (!event?.id || event.conversationId !== selectedIdRef.current) return;
      setChatEvents((current) => current.some((e) => e.id === event.id) ? current : [...current, event]);
    });
    socket.on('instance.updated', (inst: { id: string; status: string }) => {
      if (!inst?.id || !inst.status) return;
      setConversations((current) => current.some((c) => c.instance?.id === inst.id && c.instance.status !== inst.status)
        ? current.map((c) => c.instance?.id === inst.id ? { ...c, instance: { ...c.instance, status: inst.status } } : c)
        : current);
    });
    socket.on('conversation.updated', (updated: Conversation) => {
      if ('archived' in updated) loadArchivedSummary();
      // El contacto se mezcla campo a campo: algunos emisores mandan un contacto reducido (sin
      // notas, origen o correo) y reemplazarlo entero borraba esos datos del panel.
      setConversations((current) => sortConversations(current.map((item) => item.id === updated.id ? { ...item, ...updated, contact: updated.contact ? { ...item.contact, ...updated.contact } : item.contact } : item)));
    });
    // Parchear en memoria en vez de recargar el hilo. Este evento se publica por EMPRESA
    // y WhatsApp emite tres por mensaje (SENT -> DELIVERED -> READ), así que recargar
    // disparaba, por cada agente conectado y por cada acuse de cualquier conversación,
    // una consulta de 500 mensajes con tres joins más una escritura.
    // Los emisores mandan dos formas: el mensaje completo (con `id`) o solo
    // `{ waMessageId, status }` desde el acuse de WhatsApp, de ahí las dos búsquedas.
    socket.on('message.updated', (payload: (Partial<Message> & { waMessageId?: string }) | null) => {
      if (!payload) return;
      if (payload.status) {
        const status = payload.status;
        patchLastMessageStatus((last) => (payload.id ? last.id === payload.id : !!payload.waMessageId && last.waMessageId === payload.waMessageId), status);
      }
      setMessages((current) => {
        const index = payload.id
          ? current.findIndex((item) => item.id === payload.id)
          : payload.waMessageId
            ? current.findIndex((item) => item.waMessageId === payload.waMessageId)
            : -1;
        // No está en el hilo abierto: devolver la misma referencia evita el re-render.
        if (index === -1) return current;
        const next = [...current];
        next[index] = { ...next[index], ...payload };
        return next;
      });
      // Resultado de un "Reintentar descarga" (éxito o nuevo motivo de fallo): se libera el botón.
      if (payload.id) setRetryingMedia((current) => {
        if (!current.has(payload.id as string)) return current;
        const next = new Set(current);
        next.delete(payload.id as string);
        return next;
      });
    });
    socket.on('message.reaction', (event: { messageId: string; reactorJid: string; emoji: string; reaction?: Reaction }) => {
      setMessages((current) => current.map((item) => {
        if (item.id !== event.messageId) return item;
        const withoutReactor = (item.reactions || []).filter((r) => r.reactorJid !== event.reactorJid);
        return { ...item, reactions: event.emoji && event.reaction ? [...withoutReactor, event.reaction] : withoutReactor };
      }));
    });
    // Keeps `conversationLead` (and the "Convertir en trato" button it gates) in sync the
    // moment a department gets assigned — without this, the lead only refreshes on a
    // full page reload, since nothing else in this effect re-fetches `/crm/leads`.
    const upsertLead = (lead: Lead) => setLeads((current) => current.some((item) => item.id === lead.id)
      ? current.map((item) => item.id === lead.id ? lead : item)
      : [lead, ...current]);
    socket.on('lead.created', upsertLead);
    socket.on('lead.updated', upsertLead);
    return () => {
      socket.disconnect();
      socketRef.current = null;
      typingTimersRef.current.forEach((timer) => clearTimeout(timer));
      typingTimersRef.current.clear();
    };
  }, [loadMessages, loadConversations, scheduleLinesRefresh, loadArchivedSummary, patchLastMessageStatus]);

  // Anclar al último mensaje SOLO si el agente ya estaba abajo. Antes se forzaba en cada
  // cambio de `messages`, y eso incluye cosas que no son mensajes nuevos: cada acuse de
  // entrega o de lectura emite `message.updated`, que recarga el hilo completo (ver el
  // socket más abajo). A quien estaba leyendo historial lo tiraba al final sin que
  // hubiera tocado nada — y cuanto más activo el chat, más seguido.
  useEffect(() => {
    const el = messageStreamRef.current;
    if (el && anclarAbajoRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]); // eslint-disable-line react-hooks/exhaustive-deps

  // Mensajes nuevos mientras el agente lee historial: se cuentan en el botón flotante.
  useEffect(() => {
    const prev = prevMsgCountRef.current;
    prevMsgCountRef.current = messages.length;
    if (!anclarAbajoRef.current && prev > 0 && messages.length > prev) setJumpNewCount((n) => n + (messages.length - prev));
  }, [messages.length]);

  // Las imágenes, videos y stickers no traen su alto reservado: se cargan DESPUÉS de que el
  // efecto de arriba ya bajó al fondo, el hilo crece y el agente queda en un mensaje de días
  // atrás (crecer no dispara `scroll`, así que nada lo corregía). Se re-ancla cada vez que
  // el contenido cambia de alto, pero solo si el agente seguía abajo.
  useEffect(() => {
    const el = messageStreamRef.current;
    const inner = el?.firstElementChild;
    if (!el || !inner || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { if (anclarAbajoRef.current) el.scrollTop = el.scrollHeight; });
    observer.observe(inner);
    return () => observer.disconnect();
  }, [selectedId, conversations.some((c) => c.id === selectedId)]); // eslint-disable-line react-hooks/exhaustive-deps

  // En el celular la lista y el chat son dos "pantallas" de la misma URL, sin entrada propia
  // en el historial: el botón Atrás del teléfono (o el gesto) salía de /conversations directo
  // al dashboard. Se agrega una entrada al abrir el chat para que Atrás la consuma y solo
  // vuelva a la lista. Se conserva el `history.state` de Next para no romper su router.
  useEffect(() => {
    if (!mobileChatOpen || !window.matchMedia('(max-width: 850px)').matches) return;
    window.history.pushState({ ...(window.history.state || {}), brainwspChat: true }, '', window.location.href);
    const onPop = () => setMobileChatOpen(false);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [mobileChatOpen]);

  const closeMobileChat = () => {
    // Si la entrada que agregamos sigue arriba, se retira con history.back() (dispara popstate
    // y cierra el chat); así el historial no acumula entradas al ir y venir de la lista.
    if (window.history.state?.brainwspChat) window.history.back();
    else setMobileChatOpen(false);
  };

  // Al abrir otra conversación siempre se arranca al final, sin heredar el estado anterior.
  useEffect(() => {
    anclarAbajoRef.current = true;
    setShowJumpBottom(false);
    setJumpNewCount(0);
    prevMsgCountRef.current = 0;
    scrollUserRef.current = { openedAt: Date.now(), lastUserAt: 0 };
  }, [selectedId]);

  const markUserScroll = () => { scrollUserRef.current.lastUserAt = Date.now(); };

  const jumpToBottom = () => {
    const el = messageStreamRef.current;
    if (!el) return;
    // No se ancla aquí: si estuviera anclado, el onScroll del recorrido lo clavaría al fondo
    // de golpe y se perdería la animación. Se ancla solo al llegar (gap < 80).
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setJumpNewCount(0);
  };

  // The emoji picker is teleported to a portal on <body> with `position: fixed`,
  // positioned from the toggle button's own coordinates — `.chat-layout` clips
  // overflow (needed for the message scroll fix), so an absolutely-positioned
  // popover nested inside it gets its emoji grid cut off and unclickable.
  useEffect(() => {
    if (!showComposerMenu) { setComposerMenuPos(null); return; }
    const button = composerMenuButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      const margin = 12;
      const left = Math.min(rect.left, Math.max(margin, window.innerWidth - 210 - margin));
      setComposerMenuPos({ top: rect.top, left });
    }
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (composerMenuRef.current?.contains(target) || composerMenuButtonRef.current?.contains(target)) return;
      setShowComposerMenu(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [showComposerMenu]);

  useEffect(() => {
    if (!showEmoji) { setEmojiPos(null); return; }
    const button = composerMenuButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      // emoji-picker-react mide ~350px de ancho por defecto — anclarlo al borde
      // izquierdo del botón lo saca de la pantalla en un celular angosto.
      const margin = 12;
      const left = Math.min(rect.left, Math.max(margin, window.innerWidth - 350 - margin));
      setEmojiPos({ top: rect.top, left });
    }
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (emojiPopoverRef.current?.contains(target) || composerMenuButtonRef.current?.contains(target)) return;
      setShowEmoji(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [showEmoji]);

  useEffect(() => {
    if (!showStickerTray) { setStickerTrayPos(null); return; }
    const button = composerMenuButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      const margin = 12;
      const left = Math.min(rect.left, Math.max(margin, window.innerWidth - 280 - margin));
      setStickerTrayPos({ top: rect.top, left });
    }
    void apiFetch<Array<{ id: string }>>('/stickers').then(setStickers).catch(() => undefined);
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (stickerTrayRef.current?.contains(target) || composerMenuButtonRef.current?.contains(target)) return;
      setShowStickerTray(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [showStickerTray]);

  useEffect(() => {
    if (!showQuickReplyTray) { setQuickReplyTrayPos(null); return; }
    const button = composerMenuButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      // El tray mide hasta 320px — anclarlo siempre al borde izquierdo del botón lo saca
      // de la pantalla en un celular angosto (el botón vive cerca del centro-izquierda
      // del compositor). Se recorta contra el viewport dejando un margen de 12px.
      const margin = 12;
      const left = Math.min(rect.left, Math.max(margin, window.innerWidth - 320 - margin));
      setQuickReplyTrayPos({ top: rect.top, left });
    }
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (quickReplyTrayRef.current?.contains(target) || composerMenuButtonRef.current?.contains(target)) return;
      setShowQuickReplyTray(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [showQuickReplyTray]);

  // Busca contactos para el "@". El contador descarta respuestas viejas: sin él, una
  // respuesta lenta de "@ju" pisaría a la de "@jua". El debounce solo aplica al escribir.
  useEffect(() => {
    const id = ++mentionReqRef.current;
    if (mentionQuery === null) { setMentionItems([]); setMentionLoading(false); return; }
    setMentionLoading(true);
    const timer = setTimeout(() => {
      apiFetch<Contact[]>(`/conversations/contact-mentions?q=${encodeURIComponent(mentionQuery)}${selectedId ? `&conversationId=${selectedId}` : ''}`)
        .then((rows) => { if (id !== mentionReqRef.current) return; setMentionItems(rows); setMentionIndex(0); setMentionLoading(false); })
        .catch(() => { if (id !== mentionReqRef.current) return; setMentionItems([]); setMentionLoading(false); });
    }, mentionQuery ? 150 : 0);
    return () => clearTimeout(timer);
  }, [mentionQuery]);

  useEffect(() => {
    mentionListRef.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }, [mentionIndex, mentionItems]);

  // Borrador por chat: lo escrito (y las menciones) queda con la conversación donde se escribió.
  // Al cambiar de chat se guarda el texto del anterior y se carga el del nuevo (o vacío).
  const textRef = useRef('');
  // La caja de texto no es controlada: cada tecla se pinta al instante en el textarea y en
  // textRef, y el estado `text` (que redibuja toda la página) se actualiza como transición, que
  // React puede posponer sin frenar el tecleo. Todo cambio hecho por código pasa por aquí.
  const setComposerText = useCallback((value: string) => {
    textRef.current = value;
    const el = textareaRef.current;
    if (el && el.value !== value) el.value = value;
    setText(value);
  }, []);
  const draftsRef = useRef<Map<string, { text: string; mentions: { contactId: string; label: string }[] }>>(new Map());
  const draftOwnerRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = draftOwnerRef.current;
    if (previous) {
      if (textRef.current.trim()) draftsRef.current.set(previous, { text: textRef.current, mentions: mentionsRef.current });
      else draftsRef.current.delete(previous);
    }
    draftOwnerRef.current = selectedId;
    const draft = selectedId ? draftsRef.current.get(selectedId) : undefined;
    mentionsRef.current = draft ? draft.mentions : [];
    setComposerText(draft ? draft.text : '');
  }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setQrAutocompleteOpen(false); setMentionQuery(null); resetQuickReplyForm(); setShowQuickReplyTray(false); lastQuickReplyRef.current = null; setReplyToMessage(null); setSelectMode(false); setSelectedMessageIds(new Set()); clearPendingFiles(); }, [selectedId]);

  // Same portal + fixed-position approach as the emoji picker above, for the same reason:
  // `.chat-layout` clips overflow, so a per-message dropdown positioned inside it would
  // get its options cut off and unclickable, exactly like the emoji grid did.
  useEffect(() => {
    if (!openMessageMenuId) { setMessageMenuPos(null); return; }
    const button = messageMenuButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      setMessageMenuPos({ top: rect.bottom + 4, left: Math.min(rect.left, window.innerWidth - 220) });
    }
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (messageMenuRef.current?.contains(target) || messageMenuButtonRef.current?.contains(target)) return;
      setOpenMessageMenuId(null);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [openMessageMenuId]);

  // Anchored above the trigger (grows upward via CSS transform) so it reads as "attached to
  // the message", same spot WhatsApp Web puts its hover react bar.
  useEffect(() => {
    if (!reactionMessageId) { setReactionPos(null); return; }
    const button = reactionButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      setReactionPos({ top: rect.top - 16, left: Math.min(rect.left - 90, window.innerWidth - 260) });
    }
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (reactionMenuRef.current?.contains(target) || reactionButtonRef.current?.contains(target)) return;
      setReactionMessageId(null);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [reactionMessageId]);

  // El menu se pinta en un portal (position: fixed) en vez de absolute adentro de
  // .chat-quick-filters porque esa barra tiene overflow-x: auto para el scroll horizontal de
  // pastillas en celular — cualquier eje distinto de "visible" fuerza al otro tambien a
  // "auto" (regla de la spec CSS), asi que el menu quedaba recortado ahi adentro, invisible
  // salvo haciendo scroll dentro de esa caja. Mismo patron que showComposerMenu/emojiPos.
  useEffect(() => {
    if (!quickMenuOpen) { setQuickMenuPos(null); return; }
    const button = quickMenuButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      const margin = 12;
      const menuWidth = 190;
      const left = Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - margin);
      setQuickMenuPos({ top: rect.bottom + 6, left: Math.max(margin, left) });
    }
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (quickMenuRef.current?.contains(target) || quickMenuButtonRef.current?.contains(target)) return;
      setQuickMenuOpen(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [quickMenuOpen]);

  // Portal + position:fixed por el mismo motivo que quickMenuPos arriba: .chat-layout tiene
  // overflow:hidden (para las esquinas redondeadas) y recortaria un menu absolute que cuelgue
  // del boton "..." del header del chat.
  const [chatHeaderMenuPos, setChatHeaderMenuPos] = useState<{ top: number; left: number } | null>(null);
  const chatHeaderMenuButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!chatHeaderMenuOpen) { setChatHeaderMenuPos(null); return; }
    const button = chatHeaderMenuButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      const margin = 12;
      const menuWidth = 220;
      const left = Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - margin);
      setChatHeaderMenuPos({ top: rect.bottom + 6, left: Math.max(margin, left) });
    }
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (chatHeaderMenuRef.current?.contains(target) || chatHeaderMenuButtonRef.current?.contains(target)) return;
      setChatHeaderMenuOpen(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [chatHeaderMenuOpen]);

  useEffect(() => {
    if (!tagMenuOpen) return;
    const onClickOutside = (e: MouseEvent) => {
      if (tagMenuRef.current?.contains(e.target as Node)) return;
      setTagMenuOpen(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [tagMenuOpen]);

  // Esc closes whichever popover/overlay is currently on top — emoji picker, message
  // actions menu, forward dialog, image lightbox — same as WhatsApp Web.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (quickMenuOpen) { setQuickMenuOpen(false); return; }
      if (chatHeaderMenuOpen) { setChatHeaderMenuOpen(false); return; }
      if (tagMenuOpen) { setTagMenuOpen(false); return; }
      if (openMessageMenuId) { setOpenMessageMenuId(null); return; }
      if (reactionMessageId) { setReactionMessageId(null); return; }
      if (showComposerMenu) { setShowComposerMenu(false); return; }
      if (showEmoji) { setShowEmoji(false); return; }
      if (showStickerTray) { setShowStickerTray(false); return; }
      if (showQuickReplyTray) { setShowQuickReplyTray(false); return; }
      if (forwardMessageId || bulkForwardOpen) { setForwardMessageId(null); setBulkForwardOpen(false); return; }
      if (shareContactOpen) { setShareContactOpen(false); return; }
      if (lightboxUrl) { setLightboxUrl(null); return; }
      if (incidentModal) { setIncidentModal(false); return; }
      if (appointmentModal) { setAppointmentModal(false); return; }
      if (newChatModal) { setNewChatModal(false); return; }
      if (aiPromptModal) { setAiPromptModal(false); return; }
      if (replyToMessage) { setReplyToMessage(null); return; }
      if (selectMode) { setSelectMode(false); setSelectedMessageIds(new Set()); return; }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [quickMenuOpen, chatHeaderMenuOpen, tagMenuOpen, openMessageMenuId, reactionMessageId, showComposerMenu, showEmoji, showStickerTray, showQuickReplyTray, forwardMessageId, bulkForwardOpen, shareContactOpen, lightboxUrl, incidentModal, appointmentModal, newChatModal, aiPromptModal, replyToMessage, selectMode]);

  // Revoke the local object URLs used for the attach previews when the chat view unmounts.
  useEffect(() => { pendingFilesRef.current = pendingFiles; }, [pendingFiles]);
  useEffect(() => () => { pendingFilesRef.current.forEach((item) => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); }); }, []);
  useEffect(() => () => { streamRef.current?.getTracks().forEach((track) => track.stop()); if (timerRef.current) clearInterval(timerRef.current); }, []);

  const selected = conversations.find((item) => item.id === selectedId) || null;
  // "También escribe por WhatsApp / por la web": mismo celular en otra conversación de la
  // empresa (ver ConversationsService.linkedChats). Solo informa, nunca fusiona chats.
  type LinkedChat = { id: string; contactName: string | null; instanceName: string; provider: string; matchedBy: 'phone' | 'email' };
  const [linkedChats, setLinkedChats] = useState<LinkedChat[]>([]);
  const [emailUnverified, setEmailUnverified] = useState(false);
  const selectedPhone = selected?.contact.phone || null;
  const selectedEmail = selected?.contact.email || null;
  useEffect(() => {
    setLinkedChats([]);
    setEmailUnverified(false);
    if (!selectedId || (!selectedPhone && !selectedEmail)) return;
    let cancelled = false;
    apiFetch<{ chats: LinkedChat[]; emailUnverified: boolean }>(`/conversations/${selectedId}/linked`)
      .then((res) => { if (!cancelled) { setLinkedChats(res.chats); setEmailUnverified(res.emailUnverified); } })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [selectedId, selectedPhone, selectedEmail]);

  useEffect(() => {
    const departmentIds = departments.map((department) => department.id).filter((id) => !stagesByDept[id]);
    for (const departmentId of new Set(departmentIds)) {
      void apiFetch<Stage[]>(`/team/departments/${departmentId}/stages`)
        .then((stages) => setStagesByDept((current) => ({ ...current, [departmentId]: stages })))
        .catch(() => undefined);
    }
  }, [departments, stagesByDept]);

  // Text matching (contact name/phone/message content) already happened server-side in
  // `loadConversations` — `conversations` only holds what matched `debouncedSearch`, so no
  // local re-filtering by `search` here (that would wrongly drop results that matched on an
  // older message instead of the name/phone/last-message-preview visible client-side).
  // Departamento/proyecto/etapa/etiquetas ya vienen filtrados desde el servidor (ver
  // conversationsQuery) — solo queda por aplicar aca filterAgent, que sigue siendo
  // client-side sobre la lista ya cargada.
  const matchesAgentFilter = useCallback((item: Conversation) =>
    !filterAgent || (filterAgent === 'unassigned' ? !item.assignedUser : item.assignedUser?.id === filterAgent), [filterAgent]);
  // En una búsqueda los archivados también salen (marcados), igual que en el buscador de WhatsApp.
  const baseFiltered = useMemo(() => conversations.filter((item) => (!item.archived || !!debouncedSearch) && matchesAgentFilter(item)), [conversations, matchesAgentFilter, debouncedSearch]);
  // Archivados: espejo del archivo de WhatsApp. Solo se ven en su pestaña; el resto de pestañas y
  // contadores parten de baseFiltered, que ya los excluye.
  const archivedList = useMemo(() => conversations.filter((item) => item.archived && matchesAgentFilter(item)), [conversations, matchesAgentFilter]);
  // Total across every conversation, not just the currently filtered/visible ones — same as
  // WhatsApp Web's own tab badge, which reflects the whole inbox regardless of which chat
  // or filter is open.
  const totalUnreadCount = useMemo(() => conversations.reduce((sum, item) => (item.archived ? sum : sum + item.unreadCount), 0), [conversations]);
  const unreadTabCount = useMemo(() => baseFiltered.filter((item) => item.unreadCount > 0).length, [baseFiltered]);
  const pinnedTabCount = useMemo(() => baseFiltered.filter((item) => item.pinned).length, [baseFiltered]);
  const groupTabCount = useMemo(() => baseFiltered.filter((item) => isGroupContact(item.contact)).length, [baseFiltered]);
  const aiTabCount = useMemo(() => baseFiltered.filter((item) => item.aiEnabled).length, [baseFiltered]);
  const awaitingTabCount = baseFiltered.filter((item) => awaitingReply(item)).length;
  const filtered = useMemo(() => (quickFilter === 'archived' ? archivedList : baseFiltered).filter((item) => {
    if (quickFilter === 'unread') return item.unreadCount > 0;
    if (quickFilter === 'pinned') return item.pinned;
    if (quickFilter === 'groups') return isGroupContact(item.contact);
    if (quickFilter === 'ai') return item.aiEnabled;
    if (quickFilter === 'awaiting') return !!awaitingReply(item);
    if (quickFilter.startsWith('tag:')) return item.contact.tags?.some((t) => t.tag.id === quickFilter.slice(4));
    return true;
  }).sort((a, b) => quickFilter === 'awaiting' ? new Date(a.lastMessageAt).getTime() - new Date(b.lastMessageAt).getTime() : 0), [baseFiltered, archivedList, quickFilter]);
  const hasActiveFilters = !!(filterAgent || filterDept.length || filterProject.length || filterStage.length || filterTags.length || dateFilter !== 'all');

  const isAdmin = identity.role === 'OWNER' || identity.role === 'ADMIN';
  const canDeleteTags = isAdmin || identity.role === 'SUPERVISOR';
  const canManageQuickReplies = canDeleteTags;
  const myDepartmentIds = useMemo(() => new Set(
    departments.filter((department) => department.users?.some((item) => item.user.id === identity.id)).map((department) => department.id),
  ), [departments, identity.id]);
  const canManageIncident = useCallback((incident: Incident) => isAdmin || myDepartmentIds.has(incident.department.id), [isAdmin, myDepartmentIds]);
  // Origen publicitario: el que guardó el worker en el chat, o si no, el de un mensaje cargado.
  const adOrigin = useMemo<AdOrigin | null>(() => {
    if (selected?.adSourceUrl || selected?.adTitle) return { sourceUrl: selected.adSourceUrl || undefined, title: selected.adTitle || undefined };
    return messages.find((m) => m.metadata?.ad)?.metadata?.ad ?? null;
  }, [messages, selected?.adSourceUrl, selected?.adTitle]);
  const conversationIncidents = useMemo(() => incidents.filter((incident) => incident.conversation.id === selectedId), [incidents, selectedId]);
  const conversationAppointments = useMemo(
    () => appointments.filter((a) => a.conversation?.id === selectedId).sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime()),
    [appointments, selectedId],
  );
  const conversationLead = useMemo(() => leads.find((lead) => lead.conversationId === selectedId) || null, [leads, selectedId]);

  useEffect(() => { setNotesDraft(selected?.contact.notes || ''); setNotesSaved(false); }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Tab title badge, same as WhatsApp Web: prefix the unread count so it's visible even
  // when this tab isn't focused.
  useEffect(() => {
    const baseTitle = document.title.replace(/^\(\d+\+?\)\s*/, '');
    document.title = totalUnreadCount > 0 ? `(${totalUnreadCount > 99 ? '99+' : totalUnreadCount}) ${baseTitle}` : baseTitle;
    return () => { document.title = baseTitle; };
  }, [totalUnreadCount]);

  const pickFile = () => fileInputRef.current?.click();

  const onFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    attachFiles(files);
  };

  const removePendingFile = (id: string) => {
    const item = pendingFilesRef.current.find((entry) => entry.id === id);
    if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
    pendingFilesRef.current = pendingFilesRef.current.filter((entry) => entry.id !== id);
    setPendingFiles((current) => current.filter((entry) => entry.id !== id));
  };

  const clearPendingFiles = () => {
    pendingFilesRef.current.forEach((item) => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); });
    pendingFilesRef.current = [];
    setPendingFiles([]);
  };

  // Acumula adjuntos (ya no reemplaza el anterior): arrastrar, pegar o elegir más archivos los
  // suma a la lista, hasta MAX_PENDING_FILES por envío.
  const attachFiles = (files: File[]): string[] => {
    if (files.length === 0) return [];
    const room = Math.max(MAX_PENDING_FILES - pendingFilesRef.current.length, 0);
    const accepted = files.slice(0, room);
    if (accepted.length < files.length) setError(`Máximo ${MAX_PENDING_FILES} archivos por envío`);
    if (accepted.length === 0) return [];
    const added = accepted.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      file,
      previewUrl: isImageFile(file) || isVideoFile(file) ? URL.createObjectURL(file) : null,
    }));
    pendingFilesRef.current = [...pendingFilesRef.current, ...added];
    setPendingFiles((current) => [...current, ...added]);
    return added.map((item) => item.id);
  };
  const attachFile = (file: File) => attachFiles([file]);

  // Lets agents drop an image/video/document straight onto the open chat to attach it,
  // same as WhatsApp Web. dragCounterRef tracks enter/leave depth because those events also
  // fire for every child element crossed, not just the outer drop zone.
  const onChatDragEnter = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragCounterRef.current += 1;
    setDragActive(true);
  };
  const onChatDragOver = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
  };
  const onChatDragLeave = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) setDragActive(false);
  };
  const onChatDrop = (e: DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files || []);
    attachFiles(files);
  };

  // Lets agents paste a screenshot (Ctrl+V) straight into the composer, same as WhatsApp Web.
  const onComposerPaste = (e: ClipboardEvent) => {
    const item = Array.from(e.clipboardData.items).find((entry) => entry.kind === 'file' && entry.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (!file) return;
    e.preventDefault();
    attachFile(new File([file], file.name || `captura-${Date.now()}.png`, { type: file.type }));
  };

  const insertEmoji = (data: EmojiClickData) => {
    const textarea = textareaRef.current;
    const text = textRef.current;
    if (!textarea) { setComposerText(text + data.emoji); return; }
    const start = textarea.selectionStart ?? text.length;
    const end = textarea.selectionEnd ?? text.length;
    const next = text.slice(0, start) + data.emoji + text.slice(end);
    setComposerText(next);
    requestAnimationFrame(() => {
      textarea.focus();
      const caret = start + data.emoji.length;
      textarea.setSelectionRange(caret, caret);
    });
  };

  // Tras un envío asíncrono el usuario pudo cambiar de chat: solo se toca el compositor y la lista
  // de mensajes si seguimos en el chat donde se envió; si no, se descarta su borrador guardado.
  const clearDraftOf = (chatId: string) => {
    if (selectedIdRef.current === chatId) setComposerText('');
    else draftsRef.current.delete(chatId);
  };

  const sendMediaFile = async (file: File, opts: { caption?: string; ptt?: boolean; noQuote?: boolean } = {}) => {
    if (!selectedId || sending) return;
    const chatId = selectedId;
    setSending(true);
    const quotedMessageId = opts.noQuote ? undefined : replyToMessage?.id;
    try {
      const formData = new FormData();
      formData.append('file', file);
      if (opts.caption) formData.append('caption', opts.caption);
      formData.append('ptt', opts.ptt ? 'true' : 'false');
      if (quotedMessageId) formData.append('quotedMessageId', quotedMessageId);
      const created = await apiFetch<Message>(`/conversations/${chatId}/messages/media`, { method: 'POST', body: formData });
      if (selectedIdRef.current === chatId) {
        setMessages((current) => current.some((item) => item.id === created.id) ? current : [...current, created]);
        setReplyToMessage(null);
      }
      void loadConversations();
      clearDraftOf(chatId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo enviar el archivo');
    } finally { setSending(false); }
  };

  // Envía los adjuntos pendientes uno tras otro, cada uno como mensaje propio. El texto del
  // compositor y la cita ("Responder") viajan solo con el primero. Si alguno falla, los demás
  // siguen y el que falló se queda en la lista para reintentar, con el motivo en el aviso.
  const sendPendingFiles = async () => {
    const items = [...pendingFilesRef.current];
    if (!selectedId || sending || items.length === 0) return;
    const chatId = selectedId;
    setSending(true);
    let caption = expandirRespuestasRapidas(textRef.current).texto.trim();
    let quotedMessageId = replyToMessage?.id;
    const failed: string[] = [];
    let firstError = '';
    try {
      for (const item of items) {
        try {
          const formData = new FormData();
          formData.append('file', item.file);
          if (caption) formData.append('caption', caption);
          formData.append('ptt', 'false');
          if (quotedMessageId) formData.append('quotedMessageId', quotedMessageId);
          const created = await apiFetch<Message>(`/conversations/${chatId}/messages/media`, { method: 'POST', body: formData });
          if (selectedIdRef.current === chatId) {
            setMessages((current) => current.some((entry) => entry.id === created.id) ? current : [...current, created]);
            removePendingFile(item.id);
          }
          if (caption) { caption = ''; clearDraftOf(chatId); }
          if (quotedMessageId) { quotedMessageId = undefined; if (selectedIdRef.current === chatId) setReplyToMessage(null); }
        } catch (err) {
          failed.push(item.file.name);
          if (!firstError) firstError = err instanceof Error ? err.message : 'error desconocido';
        }
      }
      void loadConversations();
      if (failed.length) setError(`No se pudo enviar ${failed.join(', ')}: ${firstError}`);
    } finally { setSending(false); }
  };

  // Última red de seguridad antes de enviar: expande los "/shortcut" que hayan quedado
  // escritos en crudo. El autocompletado solo se dispara mientras el token es válido
  // (`findSlashToken` rechaza espacios y tildes), así que escribir el comando de memoria
  // y pulsar Enter mandaba el "/comando" tal cual al cliente.
  // Solo se expande lo que coincide EXACTO con un shortcut activo: un "/algo" que no es
  // comando se envía como texto normal, que es justo lo que se espera.
  const expandirRespuestasRapidas = (value: string) => {
    const activos = quickReplies.filter((qr) => qr.active);
    if (!activos.length) return { texto: value, conMedia: null as QuickReply | null };
    let conMedia: QuickReply | null = null;
    const texto = value.replace(/(^|\s)\/([a-z0-9_-]+)/gi, (match, prefijo: string, token: string) => {
      const qr = activos.find((item) => item.shortcut.toLowerCase() === token.toLowerCase());
      if (!qr) return match;
      // Una sola respuesta con archivos por envío: si ya hay una tomada, el resto se deja
      // intacto para que el agente vea que no se expandió en vez de perder los archivos.
      if (qr.mediaUrl) {
        if (conMedia) return match;
        conMedia = qr;
      }
      markQuickReplyUsed(qr);
      return prefijo + fillQuickReplyVariables(qr.content);
    });
    return { texto, conMedia };
  };

  const mentionOpen = mentionQuery !== null && mentionItems.length > 0;

  const fillQuickReplyVariables = (content?: string | null) => {
    if (!content) return '';
    const contactName = selected?.contact.name || selected?.contact.pushName || '';
    const values: Record<string, string> = {
      nombre: contactName.split(' ')[0] || '',
      agente: getStoredUser<{ name?: string }>().name || '',
      empresa: getStoredCompany<{ name?: string }>().name || '',
    };
    return content.replace(/\{\{\s*(nombre|agente|empresa)\s*\}\}/gi, (_, key: string) => values[key.toLowerCase()] ?? '');
  };

  // Suma un uso (sin esperar); solo se guarda el contador, el orden sigue siendo alfabético.
  const markQuickReplyUsed = (qr: QuickReply) => {
    void apiFetch(`/quick-replies/${qr.id}/use`, { method: 'POST' }).catch(() => {});
    setQuickReplies((current) => current.map((item) => item.id === qr.id ? { ...item, usageCount: (item.usageCount ?? 0) + 1 } : item).sort(byShortcut));
  };

  // Escobita del compositor: borra texto, adjuntos y menciones de una vez, para cambiar de
  // respuesta rápida sin quitar archivo por archivo. La cita ("Responder") se mantiene.
  const clearComposer = () => {
    setComposerText('');
    mentionsRef.current = [];
    clearPendingFiles();
    setQrAutocompleteOpen(false);
    setMentionQuery(null);
    lastQuickReplyRef.current = null;
    stopTyping();
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  // Cola de envío por chat: Enter nunca se bloquea esperando al servidor. Cada texto aparece al
  // instante (reloj) y se manda en orden, uno tras otro; antes, un Enter durante un envío en
  // curso no hacía nada y lo siguiente que se escribía se pegaba al texto anterior.
  const sendQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const queuedTextsRef = useRef<Map<string, { chatId: string; body: string; quotedMessageId?: string; mentions: { contactId: string; label: string }[] }>>(new Map());
  const postQueuedText = (tempId: string) => {
    const job = queuedTextsRef.current.get(tempId);
    if (!job) return;
    const previous = sendQueuesRef.current.get(job.chatId) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        const created = await apiFetch<Message>(`/conversations/${job.chatId}/messages`, { method: 'POST', body: JSON.stringify({ message: job.body, quotedMessageId: job.quotedMessageId, ...(job.mentions.length ? { mentions: job.mentions } : {}) }) });
        queuedTextsRef.current.delete(tempId);
        if (selectedIdRef.current === job.chatId) setMessages((current) => replaceTemp(current, tempId, created));
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'No se pudo enviar el mensaje';
        if (selectedIdRef.current === job.chatId) {
          // Queda en el chat marcado en rojo con "Reenviar"; nunca vuelve a la caja de texto.
          setMessages((current) => current.map((item) => (item.id === tempId ? { ...item, status: 'FAILED', error: reason } : item)));
        } else {
          // Ya cambió de chat: el texto fallido vuelve al borrador de SU chat para no perderlo.
          queuedTextsRef.current.delete(tempId);
          const draft = draftsRef.current.get(job.chatId);
          draftsRef.current.set(job.chatId, { text: draft?.text ? `${draft.text}\n${job.body}` : job.body, mentions: draft?.mentions ?? [] });
          setError(reason);
        }
      }
    });
    sendQueuesRef.current.set(job.chatId, next);
    void next.finally(() => { if (sendQueuesRef.current.get(job.chatId) === next) sendQueuesRef.current.delete(job.chatId); });
  };
  const retryQueuedText = (tempId: string) => {
    if (!queuedTextsRef.current.has(tempId)) return;
    setMessages((current) => current.map((item) => (item.id === tempId ? { ...item, status: 'QUEUED', error: null } : item)));
    postQueuedText(tempId);
  };

  const send = async () => {
    if (!selectedId) return;
    stopTyping();
    lastQuickReplyRef.current = null;
    if (pendingFiles.length > 0) { if (!sending) await sendPendingFiles(); return; }
    const text = textRef.current;
    if (!text.trim()) return;
    const { texto: expandido, conMedia } = expandirRespuestasRapidas(text);
    if (conMedia) {
      if (sending) return;
      const qr = conMedia as QuickReply;
      setQrSendingId(qr.id);
      try {
        // Un mensaje por archivo, en orden; el texto y la cita van solo con el primero.
        const files = await fetchQuickReplyFiles(qr);
        for (const [index, file] of files.entries()) {
          await sendMediaFile(file, { caption: index === 0 ? expandido.trim() || undefined : undefined, noQuote: index > 0 });
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'No se pudo cargar el archivo de la respuesta rápida');
      } finally { setQrSendingId(null); }
      return;
    }
    const body = expandido.trim();
    const mentions = mentionsRef.current.filter((m) => body.includes(m.label));
    const quotedMessage = replyToMessage;
    const chatId = selectedId;
    const tempId = `${TEMP_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    setComposerText('');
    setReplyToMessage(null);
    mentionsRef.current = [];
    const temp: Message = {
      id: tempId, type: 'TEXT', direction: 'OUTBOUND', status: 'QUEUED', body, createdAt: new Date().toISOString(),
      pinned: false, starred: false, quotedMessageId: quotedMessage?.id ?? null,
      quotedMessage: quotedMessage ? { id: quotedMessage.id, type: quotedMessage.type, body: quotedMessage.body, caption: quotedMessage.caption, fileName: quotedMessage.fileName, direction: quotedMessage.direction, author: quotedMessage.author } : null,
    };
    setMessages((current) => [...current, temp]);
    // La bandeja se actualiza sola con el aviso en vivo del mensaje; ya no se recarga entera.
    queuedTextsRef.current.set(tempId, { chatId, body, quotedMessageId: quotedMessage?.id, mentions });
    postQueuedText(tempId);
  };

  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/ogg;codecs=opus') ? 'audio/ogg;codecs=opus' : 'audio/webm;codecs=opus';
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      recorder.start();
      mediaRecorderRef.current = recorder;
      setRecording(true);
      setRecordSeconds(0);
      timerRef.current = setInterval(() => setRecordSeconds((s) => s + 1), 1000);
    } catch {
      setError('No se pudo acceder al micrófono');
    }
  };

  const stopRecording = (confirmSend: boolean) => {
    const recorder = mediaRecorderRef.current;
    if (!recorder) return;
    const mimeType = recorder.mimeType;
    recorder.onstop = () => {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (confirmSend && chunksRef.current.length) {
        const blob = new Blob(chunksRef.current, { type: mimeType });
        const extension = mimeType.includes('ogg') ? 'ogg' : 'webm';
        const file = new File([blob], `nota-de-voz.${extension}`, { type: mimeType });
        void sendMediaFile(file, { ptt: true });
      }
      chunksRef.current = [];
    };
    recorder.stop();
    mediaRecorderRef.current = null;
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    setRecording(false);
  };

  const take = async () => {
    if (!selectedId) return;
    try { await apiFetch(`/conversations/${selectedId}/take`, { method: 'POST' }); await loadConversations(); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo asignar'); }
  };

  const openIncidentModal = () => {
    setIncidentType('BUG');
    setIncidentDepartmentId(selected?.department?.id || '');
    setIncidentSubject('');
    setIncidentMessage('');
    setIncidentError('');
    setIncidentSent(false);
    setIncidentModal(true);
  };

  const closeIncidentModal = () => setIncidentModal(false);

  const openNewChatModal = async () => {
    setNewChatError('');
    setNewChatCountry(DEFAULT_COUNTRY);
    setNewChatDial('');
    setNewChatPhone('');
    setNewChatName('');
    setNewChatText('');
    setNewChatModal(true);
    try {
      const instances = await apiFetch<Array<{ id: string; name: string; status: string; provider?: string }>>('/instances');
      // Clienera Chat es el chat de la web: figura siempre "conectada" pero no puede escribirle a
      // un número de WhatsApp, y el mensaje quedaba como enviado sin salir nunca.
      const connected = instances.filter((instance) => instance.status === 'CONNECTED' && instance.provider !== 'CLIENERA_CHAT');
      setNewChatInstances(connected);
      const preferred = lineFilterRef.current && connected.some((i) => i.id === lineFilterRef.current) ? lineFilterRef.current : '';
      setNewChatInstanceId((current) => preferred || (current && connected.some((i) => i.id === current) ? current : connected[0]?.id || ''));
    } catch {
      setNewChatInstances([]);
    }
  };

  const closeNewChatModal = () => setNewChatModal(false);

  // Reparte un número completo entre el selector de país y la casilla del número.
  const fillNewChatPhone = (raw: string) => {
    const parts = splitPhone(raw);
    setNewChatCountry(parts.country);
    setNewChatDial(parts.customDial);
    setNewChatPhone(parts.national);
  };

  // Si pegan el número con "+" o con el código adelante, se separa solo.
  const changeNewChatPhone = (value: string) => {
    const digits = value.replace(/\D/g, '');
    if (value.trim().startsWith('+') && digits.length > 9) { fillNewChatPhone(digits); return; }
    setNewChatPhone(digits);
  };

  // Clic en un número dentro de un mensaje: si ya hay chat con ese número en la misma línea del
  // chat abierto, lo abre; si no, abre "Nuevo chat" con el número y la línea ya puestos.
  // Abre directo el chat con un número en la línea dada: el servidor reusa el contacto/chat o los
  // crea vacíos, sin enviar nada. Si falla, se cae al modal "Nuevo chat" de siempre.
  const openPhoneChatDirect = async (digits: string, lineId: string, name?: string) => {
    try {
      const conversation = await apiFetch<Conversation>('/conversations/open', {
        method: 'POST',
        body: JSON.stringify({ instanceId: lineId, phone: digits, name: name || undefined }),
      });
      setConversations((current) => current.some((item) => item.id === conversation.id) ? current : sortConversations([conversation, ...current]));
      openChat(conversation.id);
      return true;
    } catch {
      return false;
    }
  };

  const openNewChatWithPhone = async (digits: string, name?: string) => {
    const lineId = selected?.instance.id;
    const matches = (item: Conversation) => (!lineId || item.instance.id === lineId) && !isGroupContact(item.contact) && item.contact.phone === digits;
    const loaded = conversations.find(matches);
    if (loaded) { openChat(loaded.id); return; }
    try {
      const found = (await apiFetch<Conversation[]>(`/conversations?q=${digits}${lineId ? `&instanceId=${lineId}` : ''}`)).find(matches);
      if (found) {
        setConversations((current) => current.some((item) => item.id === found.id) ? current : sortConversations([found, ...current]));
        openChat(found.id);
        return;
      }
    } catch { /* si la búsqueda falla, se ofrece crear el chat */ }
    if (lineId && await openPhoneChatDirect(digits, lineId, name)) return;
    void openNewChatModal().then(() => {
      fillNewChatPhone(digits);
      if (name) setNewChatName(name);
      if (lineId) setNewChatInstanceId(lineId);
    });
  };

  // Clic en el nombre de quien escribió en un grupo: abre su chat individual en la misma línea del
  // grupo; si todavía no hay chat con esa persona, abre "Nuevo chat" con su número ya puesto.
  const openAuthorChat = async (author: Author) => {
    if (!selected) return;
    const lineId = selected.instance.id;
    const digits = author.phone?.replace(/\D/g, '') || '';
    const matches = (item: Conversation) => item.instance.id === lineId && !isGroupContact(item.contact)
      && (item.contact.id === author.id || (!!digits && item.contact.phone === digits));
    const loaded = conversations.find(matches);
    if (loaded) { openChat(loaded.id); return; }
    if (!digits) { setError('WhatsApp no compartió el número de esta persona en el grupo, así que no se puede abrir su chat.'); return; }
    try {
      const found = (await apiFetch<Conversation[]>(`/conversations?q=${digits}&instanceId=${lineId}`)).find(matches);
      if (found) {
        setConversations((current) => current.some((item) => item.id === found.id) ? current : sortConversations([found, ...current]));
        openChat(found.id);
        return;
      }
    } catch { /* si la búsqueda falla, se ofrece crear el chat */ }
    if (await openPhoneChatDirect(digits, lineId, authorName(author) || undefined)) return;
    void openNewChatModal().then(() => {
      fillNewChatPhone(digits);
      setNewChatName(authorName(author) || '');
      setNewChatInstanceId(lineId);
    });
  };

  const submitNewChat = async () => {
    if (!newChatInstanceId) { setNewChatError('Selecciona la línea de WhatsApp desde la que vas a escribir'); return; }
    const target = buildPhone({ country: newChatCountry, customDial: newChatDial, national: newChatPhone });
    if (!target.phone) { setNewChatError(target.error || 'Número inválido'); return; }
    if (!newChatText.trim()) { setNewChatError('Escribe el primer mensaje'); return; }
    setNewChatSaving(true);
    setNewChatError('');
    try {
      const message = await apiFetch<{ conversationId: string }>('/conversations/start', {
        method: 'POST',
        body: JSON.stringify({ instanceId: newChatInstanceId, phone: target.phone, text: newChatText.trim(), name: newChatName.trim() || undefined }),
      });
      await loadConversations();
      setSelectedId(message.conversationId);
      setMobileChatOpen(true);
      setNewChatModal(false);
    } catch (err) {
      setNewChatError(err instanceof Error ? err.message : 'No se pudo iniciar la conversación');
    } finally {
      setNewChatSaving(false);
    }
  };

  const submitIncident = async () => {
    if (!selectedId) return;
    if (!incidentDepartmentId) { setIncidentError('Selecciona el área que debe atender la incidencia'); return; }
    if (!incidentSubject.trim() || !incidentMessage.trim()) { setIncidentError('Completa el asunto y el detalle'); return; }
    setIncidentSaving(true);
    setIncidentError('');
    try {
      const created = await apiFetch<Incident>('/incidents', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: selectedId,
          departmentId: incidentDepartmentId,
          type: incidentType,
          subject: incidentSubject.trim(),
          message: incidentMessage.trim(),
        }),
      });
      setIncidents((current) => [created, ...current]);
      setIncidentSent(true);
    } catch (err) {
      setIncidentError(err instanceof Error ? err.message : 'No se pudo crear la incidencia');
    } finally {
      setIncidentSaving(false);
    }
  };

  const openAppointmentModal = () => {
    const start = new Date();
    start.setMinutes(0, 0, 0);
    start.setHours(start.getHours() + 1);
    const end = new Date(start.getTime() + 30 * 60_000);
    setAppointmentTitle('');
    setAppointmentDescription('');
    setAppointmentLocation('');
    setAppointmentStart(toDatetimeLocalValue(start));
    setAppointmentEnd(toDatetimeLocalValue(end));
    setAppointmentError('');
    setAppointmentModal(true);
  };

  const closeAppointmentModal = () => setAppointmentModal(false);

  // Changing "Inicio" alone used to leave "Fin" wherever it was — move the start forward a
  // couple of days and the end could silently stay in the past, only caught as an error at
  // submit time. Shifting Fin by the same delta keeps the appointment's duration constant,
  // same as dragging an event's start in Google Calendar.
  const onAppointmentStartChange = (value: string) => {
    const newStart = new Date(value);
    if (value && !Number.isNaN(newStart.getTime()) && appointmentStart && appointmentEnd) {
      const oldStart = new Date(appointmentStart);
      const oldEnd = new Date(appointmentEnd);
      if (!Number.isNaN(oldStart.getTime()) && !Number.isNaN(oldEnd.getTime())) {
        const delta = newStart.getTime() - oldStart.getTime();
        setAppointmentEnd(toDatetimeLocalValue(new Date(oldEnd.getTime() + delta)));
      }
    }
    setAppointmentStart(value);
  };

  const submitAppointment = async () => {
    if (!selectedId) return;
    if (!appointmentTitle.trim()) { setAppointmentError('Escribe un título para la cita'); return; }
    if (!appointmentStart || !appointmentEnd) { setAppointmentError('Completa el inicio y el fin de la cita'); return; }
    const startAt = new Date(appointmentStart);
    const endAt = new Date(appointmentEnd);
    if (endAt <= startAt) { setAppointmentError('La hora de fin debe ser después del inicio'); return; }
    setAppointmentSaving(true);
    setAppointmentError('');
    try {
      const created = await apiFetch<Appointment>('/calendar/appointments', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: selectedId,
          title: appointmentTitle.trim(),
          description: appointmentDescription.trim() || undefined,
          location: appointmentLocation.trim() || undefined,
          startAt: startAt.toISOString(),
          endAt: endAt.toISOString(),
        }),
      });
      setAppointments((current) => [...current, created]);
      setAppointmentModal(false);
    } catch (err) {
      setAppointmentError(err instanceof Error ? err.message : 'No se pudo agendar la cita');
    } finally {
      setAppointmentSaving(false);
    }
  };

  const cancelAppointment = async (appointment: Appointment) => {
    if (!(await confirm(`¿Cancelar la cita "${appointment.title}"? También se elimina de Google Calendar.`, { confirmText: 'Cancelar cita', cancelText: 'Volver' }))) return;
    setAppointments((current) => current.filter((item) => item.id !== appointment.id));
    try {
      await apiFetch(`/calendar/appointments/${appointment.id}`, { method: 'DELETE' });
    } catch (err) {
      setAppointments((current) => [...current, appointment]);
      setError(err instanceof Error ? err.message : 'No se pudo cancelar la cita');
    }
  };

  // Archivar/desarchivar: solo en el panel (ver ConversationsService.update: replicarlo en
  // WhatsApp desvinculaba el dispositivo). Se actualiza la lista al instante.
  const setConversationArchived = async (id: string, archived: boolean) => {
    setConversations((current) => current.map((item) => item.id === id ? { ...item, archived } : item));
    try {
      await apiFetch(`/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ archived }) });
      loadArchivedSummary();
    } catch (err) {
      setConversations((current) => current.map((item) => item.id === id ? { ...item, archived: !archived } : item));
      setError(err instanceof Error ? err.message : 'No se pudo archivar la conversación');
    }
  };
  const toggleArchive = () => { if (selected) void setConversationArchived(selected.id, !selected.archived); };

  const updateAssignment = async (field: 'assignedUserId' | 'departmentId' | 'projectId', value: string) => {
    if (!selectedId) return;
    try {
      await apiFetch(`/conversations/${selectedId}`, { method: 'PATCH', body: JSON.stringify({ [field]: value || null }) });
      await loadConversations();
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo transferir la conversación'); }
  };

  const convertToDeal = async () => {
    if (!conversationLead) return;
    setConverting(true);
    try {
      await apiFetch(`/crm/leads/${conversationLead.id}/convert`, { method: 'POST' });
      const refreshed = await apiFetch<Lead[]>('/crm/leads');
      setLeads(refreshed);
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo convertir el prospecto en trato'); }
    finally { setConverting(false); }
  };

  const addTag = async (tagId: string) => {
    if (!selectedId) return;
    setTagMenuOpen(false);
    try {
      const updated = await apiFetch<Conversation>(`/conversations/${selectedId}/tags`, { method: 'POST', body: JSON.stringify({ tagId }) });
      setConversations((current) => current.map((item) => item.id === updated.id ? { ...item, ...updated } : item));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo agregar la etiqueta'); }
  };

  const removeTag = async (tagId: string) => {
    if (!selectedId) return;
    try {
      const updated = await apiFetch<Conversation>(`/conversations/${selectedId}/tags/${tagId}`, { method: 'DELETE' });
      setConversations((current) => current.map((item) => item.id === updated.id ? { ...item, ...updated } : item));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo quitar la etiqueta'); }
  };

  const createTag = async () => {
    const name = newTagName.trim();
    if (!name) return;
    try {
      const tag = await apiFetch<Tag>('/team/tags', { method: 'POST', body: JSON.stringify({ name, color: newTagColor }) });
      setCompanyTags((current) => [...current, tag].sort((a, b) => a.name.localeCompare(b.name)));
      setNewTagName('');
      await addTag(tag.id);
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo crear la etiqueta'); }
  };

  const updateTagColor = async (tagId: string, color: string) => {
    try {
      const updated = await apiFetch<Tag>(`/team/tags/${tagId}`, { method: 'PATCH', body: JSON.stringify({ color }) });
      setCompanyTags((current) => current.map((item) => item.id === tagId ? updated : item));
      setConversations((current) => current.map((item) => item.contact.tags?.some((t) => t.tag.id === tagId)
        ? { ...item, contact: { ...item.contact, tags: item.contact.tags!.map((t) => t.tag.id === tagId ? { ...t, tag: updated } : t) } }
        : item));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo actualizar el color'); }
  };

  const startEditTagName = (tag: Tag) => {
    setEditingTagId(tag.id);
    setEditingTagName(tag.name);
  };

  const saveTagName = async (tagId: string) => {
    setEditingTagId(null);
    if (cancelTagEditRef.current) { cancelTagEditRef.current = false; return; }
    const name = editingTagName.trim();
    if (!name) return;
    try {
      const updated = await apiFetch<Tag>(`/team/tags/${tagId}`, { method: 'PATCH', body: JSON.stringify({ name }) });
      setCompanyTags((current) => current.map((item) => item.id === tagId ? updated : item).sort((a, b) => a.name.localeCompare(b.name)));
      setConversations((current) => current.map((item) => item.contact.tags?.some((t) => t.tag.id === tagId)
        ? { ...item, contact: { ...item.contact, tags: item.contact.tags!.map((t) => t.tag.id === tagId ? { ...t, tag: updated } : t) } }
        : item));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo renombrar la etiqueta'); }
  };

  const deleteCompanyTag = async (tag: Tag) => {
    if (!(await confirm(`¿Eliminar la etiqueta "${tag.name}"? Se quitará de todos los contactos que la tengan.`, { confirmText: 'Eliminar' }))) return;
    try {
      await apiFetch(`/team/tags/${tag.id}`, { method: 'DELETE' });
      setCompanyTags((current) => current.filter((item) => item.id !== tag.id));
      setConversations((current) => current.map((item) => item.contact.tags?.some((t) => t.tag.id === tag.id)
        ? { ...item, contact: { ...item.contact, tags: item.contact.tags?.filter((t) => t.tag.id !== tag.id) } }
        : item));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo eliminar la etiqueta'); }
  };

  const sendStickerFromTray = async (stickerId: string) => {
    if (!selectedId) return;
    setShowStickerTray(false);
    try {
      await apiFetch(`/conversations/${selectedId}/messages/sticker`, { method: 'POST', body: JSON.stringify({ stickerId }) });
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo enviar el sticker'); }
  };

  const sendContactCard = async (contactId: string): Promise<boolean> => {
    if (!selectedId) return false;
    setShareContactOpen(false);
    try {
      await apiFetch(`/conversations/${selectedId}/messages/contact`, { method: 'POST', body: JSON.stringify({ contactId }) });
      return true;
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo compartir el contacto'); return false; }
  };

  const uploadSticker = async (file: File) => {
    setStickerUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const sticker = await apiFetch<{ id: string }>('/stickers', { method: 'POST', body: form });
      setStickers((current) => [sticker, ...current]);
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo subir el sticker'); }
    finally { setStickerUploading(false); }
  };

  const saveStickerToLibrary = async (messageId: string) => {
    if (savedStickerMsgIds.has(messageId)) return;
    try {
      await apiFetch('/stickers/from-message', { method: 'POST', body: JSON.stringify({ messageId }) });
      setSavedStickerMsgIds((current) => new Set(current).add(messageId));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo guardar el sticker'); }
  };

  // Finds the "/shortcut" token the caret is currently inside of, if any — same idea as an
  // IDE's autocomplete: only triggers right after a "/" that starts the word (line start or
  // preceded by whitespace), so a bare slash mid-sentence doesn't hijack typing.
  const findSlashToken = (value: string, caret: number): { start: number; query: string } | null => {
    const uptoCaret = value.slice(0, caret);
    const slashIndex = uptoCaret.lastIndexOf('/');
    if (slashIndex === -1) return null;
    const before = slashIndex === 0 ? '' : uptoCaret[slashIndex - 1];
    if (before && !/\s/.test(before)) return null;
    const query = uptoCaret.slice(slashIndex + 1);
    if (!/^[a-z0-9_-]*$/i.test(query)) return null;
    return { start: slashIndex, query: query.toLowerCase() };
  };

  // Igual que el "/": la "@" solo cuenta al inicio o tras un espacio, así que un correo
  // (juan@x.com) no abre nada. El texto tras la "@" puede llevar espacios (nombres
  // compuestos) pero no empezar con uno ni pasar de 30 caracteres.
  const findAtToken = (value: string, caret: number): { start: number; query: string } | null => {
    const uptoCaret = value.slice(0, caret);
    const atIndex = uptoCaret.lastIndexOf('@');
    if (atIndex === -1) return null;
    const before = atIndex === 0 ? '' : uptoCaret[atIndex - 1];
    if (before && !/\s/.test(before)) return null;
    const query = uptoCaret.slice(atIndex + 1);
    if (!/^(\S[^@\n]{0,29})?$/.test(query)) return null;
    return { start: atIndex, query };
  };

  // Un solo popover a la vez: si hay "/" y "@", gana el que quedó más cerca del cursor.
  const syncMention = (value: string, caret: number) => {
    const at = findAtToken(value, caret);
    const slash = findSlashToken(value, caret);
    const active = at && (!slash || at.start > slash.start) ? at : null;
    setMentionQuery(active ? active.query : null);
    return active;
  };

  const applyMention = (contact: Contact) => {
    const textarea = textareaRef.current;
    const text = textRef.current;
    const caret = textarea?.selectionStart ?? text.length;
    const token = findAtToken(text, caret);
    if (!token) { setMentionQuery(null); return; }
    const label = `@${displayName(contact)}`;
    const antes = text.slice(0, token.start) + label + ' ';
    const despues = text.slice(caret).replace(/^ /, '');
    setComposerText(antes + despues);
    if (!mentionsRef.current.some((m) => m.contactId === contact.id)) mentionsRef.current.push({ contactId: contact.id, label });
    setMentionQuery(null);
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(antes.length, antes.length);
    });
  };

  const onComposerTextChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const caret = e.target.selectionStart ?? value.length;
    textRef.current = value;
    if (value.trim()) notifyTyping(); else stopTyping();
    startTransition(() => updateComposerState(value, caret));
  };
  const updateComposerState = (value: string, caret: number) => {
    // La página solo necesita saber si la caja está vacía o no (botón enviar/micrófono, limpiar):
    // devolver el mismo estado evita redibujar toda la página en cada tecla. El texto real
    // siempre está en textRef / el textarea.
    setText((prev) => (!!prev.trim() === !!value.trim() ? prev : value));
    if (syncMention(value, caret)) { setQrAutocompleteOpen(false); return; }
    const token = findSlashToken(value, caret);
    // Primero los atajos que empiezan con lo escrito; después los que lo tienen en el título o el texto.
    const matches = token ? (() => {
      const q = normalizeText(token.query);
      const active = quickReplies.filter((qr) => qr.active);
      const byShortcut = active.filter((qr) => qr.shortcut.startsWith(q));
      const byText = q ? active.filter((qr) => !byShortcut.includes(qr) && normalizeText(`${qr.title} ${qr.content || ''}`).includes(q)) : [];
      return [...byShortcut, ...byText];
    })() : [];
    if (token && matches.length) {
      setQrAutocompleteMatches(matches);
      setQrAutocompleteOpen(true);
      setQrAutocompleteIndex(0);
    } else {
      setQrAutocompleteOpen(false);
    }
  };

  const applyQuickReplyAutocomplete = (qr: QuickReply) => {
    const textarea = textareaRef.current;
    const text = textRef.current;
    const caret = textarea?.selectionStart ?? text.length;
    const token = findSlashToken(text, caret);
    let start = token ? token.start : caret;
    setQrAutocompleteOpen(false);
    markQuickReplyUsed(qr);

    // El texto sin el "/token", calculado UNA vez aquí (setText es asíncrono: volver a leer
    // `text` en el .then devolvía el valor viejo, con el token, y lo reinsertaba).
    let sinToken = text.slice(0, start) + text.slice(caret);
    // Reemplazo: si ya se había insertado otra respuesta rápida, se quitan su texto y sus
    // archivos antes de poner la nueva.
    const previous = lastQuickReplyRef.current;
    if (previous) {
      previous.fileIds.forEach((id) => { if (pendingFilesRef.current.some((item) => item.id === id)) removePendingFile(id); });
      const at = previous.content ? sinToken.indexOf(previous.content) : -1;
      if (at !== -1) {
        sinToken = sinToken.slice(0, at) + sinToken.slice(at + previous.content.length);
        if (at < start) start = Math.max(at, start - previous.content.length);
        // Sin el texto anterior, el espacio que quedaba delante sobra.
        const before = sinToken.slice(0, start);
        if (!before.trim()) { sinToken = sinToken.slice(start); start = 0; }
      }
    }
    const content = fillQuickReplyVariables(qr.content);
    const conContenido = sinToken.slice(0, start) + content + sinToken.slice(start);
    const focusAfter = () => requestAnimationFrame(() => {
      textarea?.focus();
      const pos = start + content.length;
      textarea?.setSelectionRange(pos, pos);
    });
    lastQuickReplyRef.current = { content, fileIds: [] };

    if (qr.mediaUrl) {
      const chatAtStart = selectedIdRef.current;
      setComposerText(sinToken);
      setQrSendingId(qr.id);
      fetchQuickReplyFiles(qr)
        .then((files) => {
          if (selectedIdRef.current !== chatAtStart) return;
          const fileIds = attachFiles(files);
          lastQuickReplyRef.current = { content, fileIds };
          setComposerText(conContenido);
          focusAfter();
        })
        .catch((err) => setError(err instanceof Error ? err.message : 'No se pudo cargar el archivo de la respuesta rápida'))
        .finally(() => setQrSendingId(null));
      return;
    }

    setComposerText(conContenido);
    focusAfter();
  };

  // Delega en el autocompletado en vez de insertar a secas: esta versión insertaba el
  // contenido en el cursor SIN borrar el "/token" que el agente ya hubiera tecleado, así
  // que abrir la bandeja después de escribir "/com" dejaba el comando pegado al mensaje.
  const sendQuickReplyFromTray = (qr: QuickReply) => {
    setShowQuickReplyTray(false);
    applyQuickReplyAutocomplete(qr);
  };

  const resetQuickReplyForm = () => {
    setEditingQuickReplyId(null);
    setQrShortcutDraft('');
    setQrTitleDraft('');
    setQrContentDraft('');
    setQrDepartmentDraft('');
    setQrFilesDraft((current) => { current.forEach((item) => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); }); return []; });
  };

  const startEditQuickReply = (qr: QuickReply) => {
    setEditingQuickReplyId(qr.id);
    setQrShortcutDraft(qr.shortcut);
    setQrTitleDraft(qr.title);
    setQrContentDraft(qr.content || '');
    setQrDepartmentDraft(qr.departmentId || '');
    // El formulario está al final de la bandeja: se baja hasta él para que se vea qué se edita.
    requestAnimationFrame(() => qrFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }));
    setQrFilesDraft(quickReplyFiles(qr).map((file, index) => ({ mediaUrl: file.mediaUrl, fileName: file.fileName || '', mimeType: file.mimeType || '', fileSize: file.fileSize || 0, savedIndex: index })));
  };

  // Sube uno o varios archivos y los agrega al final de la lista (máximo MAX_PENDING_FILES).
  const uploadQuickReplyMedia = async (files: File[]) => {
    const room = Math.max(MAX_PENDING_FILES - qrFilesDraft.length, 0);
    const accepted = files.slice(0, room);
    if (accepted.length < files.length) setError(`Máximo ${MAX_PENDING_FILES} archivos por respuesta rápida`);
    if (!accepted.length) return;
    setQrMediaUploading(true);
    try {
      for (const file of accepted) {
        const form = new FormData();
        form.append('file', file);
        const uploaded = await apiFetch<{ mediaUrl: string; fileName: string; mimeType: string; fileSize: number }>('/quick-replies/media', { method: 'POST', body: form });
        const previewUrl = isImageFile(file) || isVideoFile(file) ? URL.createObjectURL(file) : undefined;
        setQrFilesDraft((current) => [...current, { ...uploaded, previewUrl }]);
      }
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo subir el archivo'); }
    finally { setQrMediaUploading(false); }
  };

  const removeQuickReplyMedia = (index: number) => {
    setQrFilesDraft((current) => {
      const item = current[index];
      if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
      return current.filter((_, i) => i !== index);
    });
  };

  const moveQuickReplyMedia = (index: number, delta: number) => {
    setQrFilesDraft((current) => {
      const target = index + delta;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const saveQuickReply = async () => {
    const shortcut = qrShortcutDraft.trim().toLowerCase();
    const title = qrTitleDraft.trim();
    const content = qrContentDraft.trim();
    if (!shortcut || !title || (!content && !qrFilesDraft.length)) return;
    setQrSaving(true);
    try {
      // El primero va en los campos de siempre; el resto, en extraAttachments.
      const [first, ...rest] = qrFilesDraft;
      const body: Record<string, unknown> = {
        shortcut, title, content,
        mediaUrl: first?.mediaUrl ?? null,
        fileName: first?.fileName || null,
        mimeType: first?.mimeType || null,
        fileSize: first?.fileSize ?? null,
        departmentId: qrDepartmentDraft || null,
        extraAttachments: rest.map(({ mediaUrl, fileName, mimeType, fileSize }) => ({ mediaUrl, fileName, mimeType, fileSize })),
      };
      if (editingQuickReplyId) {
        const updated = await apiFetch<QuickReply>(`/quick-replies/${editingQuickReplyId}`, { method: 'PATCH', body: JSON.stringify(body) });
        setQuickReplies((current) => current.map((item) => item.id === updated.id ? updated : item).sort(byShortcut));
      } else {
        const created = await apiFetch<QuickReply>('/quick-replies', { method: 'POST', body: JSON.stringify(body) });
        setQuickReplies((current) => [...current, created].sort(byShortcut));
      }
      resetQuickReplyForm();
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo guardar la respuesta rápida'); }
    finally { setQrSaving(false); }
  };

  const deleteQuickReply = async (qr: QuickReply) => {
    if (!(await confirm(`¿Eliminar la respuesta rápida "/${qr.shortcut}"?`, { confirmText: 'Eliminar' }))) return;
    try {
      await apiFetch(`/quick-replies/${qr.id}`, { method: 'DELETE' });
      setQuickReplies((current) => current.filter((item) => item.id !== qr.id));
      if (editingQuickReplyId === qr.id) resetQuickReplyForm();
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo eliminar la respuesta rápida'); }
  };

  const deleteStickerItem = async (id: string) => {
    setStickers((current) => current.filter((item) => item.id !== id));
    try { await apiFetch(`/stickers/${id}`, { method: 'DELETE' }); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo borrar el sticker'); }
  };

  const updateStage = async (stageId: string | null) => {
    if (!selectedId) return;
    try {
      const updated = await apiFetch<Conversation>(`/conversations/${selectedId}/stage`, { method: 'PATCH', body: JSON.stringify({ stageId }) });
      setConversations((current) => current.map((item) => item.id === updated.id ? { ...item, ...updated } : item));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo actualizar la etapa'); }
  };

  const toggleAi = async () => {
    if (!selected) return;
    const next = !selected.aiEnabled;
    setConversations((current) => current.map((item) => item.id === selected.id ? { ...item, aiEnabled: next } : item));
    try {
      await apiFetch(`/conversations/${selected.id}`, { method: 'PATCH', body: JSON.stringify({ aiEnabled: next }) });
    } catch (err) {
      setConversations((current) => current.map((item) => item.id === selected.id ? { ...item, aiEnabled: !next } : item));
      setError(err instanceof Error ? err.message : 'No se pudo cambiar el agente IA');
    }
  };

  const openAiPromptModal = async () => {
    setAiPromptModal(true);
    try {
      const [settings, entries] = await Promise.all([
        apiFetch<{ aiSystemPrompt: string }>('/team/ai'),
        apiFetch<Array<{ id: string; title: string; content: string }>>('/team/knowledge'),
      ]);
      setAiPromptDraft(settings.aiSystemPrompt);
      setKnowledgeEntries(entries);
    } catch { setAiPromptDraft(''); }
  };

  const saveAiPrompt = async () => {
    setAiPromptSaving(true);
    try {
      await apiFetch('/team/ai', { method: 'PATCH', body: JSON.stringify({ aiSystemPrompt: aiPromptDraft }) });
      setAiPromptModal(false);
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo guardar el prompt'); }
    finally { setAiPromptSaving(false); }
  };

  const addKnowledgeEntry = async () => {
    const title = newKnowledgeTitle.trim();
    const content = newKnowledgeContent.trim();
    if (!title || !content) return;
    setKnowledgeSaving(true);
    try {
      const entry = await apiFetch<{ id: string; title: string; content: string }>('/team/knowledge', { method: 'POST', body: JSON.stringify({ title, content }) });
      setKnowledgeEntries((current) => [entry, ...current]);
      setNewKnowledgeTitle('');
      setNewKnowledgeContent('');
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo guardar la entrada'); }
    finally { setKnowledgeSaving(false); }
  };

  const deleteKnowledgeEntry = async (id: string) => {
    setKnowledgeEntries((current) => current.filter((item) => item.id !== id));
    try { await apiFetch(`/team/knowledge/${id}`, { method: 'DELETE' }); }
    catch (err) { setError(err instanceof Error ? err.message : 'No se pudo borrar la entrada'); }
  };

  const updateIncidentStatus = async (incident: Incident, status: IncidentStatus) => {
    setIncidents((current) => current.map((item) => item.id === incident.id ? { ...item, status } : item));
    try {
      await apiFetch(`/incidents/${incident.id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
    } catch (err) {
      setIncidents((current) => current.map((item) => item.id === incident.id ? { ...item, status: incident.status } : item));
      setError(err instanceof Error ? err.message : 'No se pudo actualizar la incidencia');
    }
  };

  const toggleConversationPin = async (e: { stopPropagation: () => void }, conversation: Conversation) => {
    e.stopPropagation();
    const pinned = !conversation.pinned;
    setConversations((current) => sortConversations(current.map((item) => item.id === conversation.id ? { ...item, pinned } : item)));
    try {
      await apiFetch(`/conversations/${conversation.id}`, { method: 'PATCH', body: JSON.stringify({ pinned }) });
    } catch (err) {
      setConversations((current) => sortConversations(current.map((item) => item.id === conversation.id ? { ...item, pinned: !pinned } : item)));
      setError(err instanceof Error ? err.message : 'No se pudo fijar la conversación');
    }
  };

  const toggleMessageMenu = (e: { currentTarget: HTMLElement }, messageId: string) => {
    if (openMessageMenuId === messageId) { setOpenMessageMenuId(null); return; }
    messageMenuButtonRef.current = e.currentTarget;
    setOpenMessageMenuId(messageId);
  };

  const copyMessageText = async (message: Message) => {
    const text = message.body || message.caption || '';
    if (!text) return;
    try { await navigator.clipboard.writeText(text); } catch { setError('No se pudo copiar el texto'); }
    setOpenMessageMenuId(null);
  };

  const toggleFlag = async (message: Message, field: 'pinned' | 'starred') => {
    if (!selectedId) return;
    setOpenMessageMenuId(null);
    const value = !message[field];
    setMessages((current) => current.map((item) => item.id === message.id ? { ...item, [field]: value } : item));
    try {
      await apiFetch(`/conversations/${selectedId}/messages/${message.id}`, { method: 'PATCH', body: JSON.stringify({ [field]: value }) });
    } catch (err) {
      setMessages((current) => current.map((item) => item.id === message.id ? { ...item, [field]: !value } : item));
      setError(err instanceof Error ? err.message : 'No se pudo actualizar el mensaje');
    }
  };

  // "Eliminar" (delete for everyone), same as WhatsApp Web. Only ever offered for the
  // agent's own outbound messages — see the menu below and the backend guard.
  const deleteMessageForEveryone = async (message: Message) => {
    setOpenMessageMenuId(null);
    if (!selectedId) return;
    if (!(await confirm('¿Eliminar este mensaje para todos? Esta acción no se puede deshacer.', { confirmText: 'Eliminar' }))) return;
    setMessages((current) => current.map((item) => item.id === message.id ? { ...item, deleted: true } : item));
    try {
      await apiFetch(`/conversations/${selectedId}/messages/${message.id}`, { method: 'DELETE' });
    } catch (err) {
      setMessages((current) => current.map((item) => item.id === message.id ? { ...item, deleted: false } : item));
      setError(err instanceof Error ? err.message : 'No se pudo eliminar el mensaje');
    }
  };

  const saveNotes = async (value: string) => {
    if (!selectedId) return;
    setNotesSaving(true);
    try {
      await apiFetch(`/conversations/${selectedId}/notes`, { method: 'PATCH', body: JSON.stringify({ notes: value }) });
      setConversations((current) => current.map((item) => item.id === selectedId ? { ...item, contact: { ...item.contact, notes: value } } : item));
      setNotesSaved(true);
      if (notesSavedTimeoutRef.current) clearTimeout(notesSavedTimeoutRef.current);
      notesSavedTimeoutRef.current = setTimeout(() => setNotesSaved(false), 2200);
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo guardar la nota'); }
    finally { setNotesSaving(false); }
  };

  const startEditContactName = () => {
    if (!selected) return;
    setContactNameDraft(displayName(selected.contact));
    setEditingContactName(true);
  };

  const saveContactName = async () => {
    setEditingContactName(false);
    if (cancelContactNameEditRef.current) { cancelContactNameEditRef.current = false; return; }
    if (!selectedId) return;
    const name = contactNameDraft.trim();
    if (!name) return;
    try {
      await apiFetch(`/conversations/${selectedId}/contact-name`, { method: 'PATCH', body: JSON.stringify({ name }) });
      setConversations((current) => current.map((item) => item.id === selectedId ? { ...item, contact: { ...item.contact, name } } : item));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo renombrar el cliente'); }
  };

  const addToNote = (message: Message) => {
    const text = message.body || message.caption || '';
    if (!text) { setOpenMessageMenuId(null); return; }
    const next = notesDraft ? `${notesDraft}\n${text}` : text;
    setNotesDraft(next);
    void saveNotes(next);
    setOpenMessageMenuId(null);
  };

  const openForward = (messageId: string) => {
    setForwardMessageId(messageId);
    setForwardSearch('');
    setOpenMessageMenuId(null);
  };

  const confirmForward = async (targetConversationId: string) => {
    if (!selectedId) return;
    const ids = bulkForwardOpen ? Array.from(selectedMessageIds) : forwardMessageId ? [forwardMessageId] : [];
    if (!ids.length) return;
    try {
      for (const id of ids) {
        await apiFetch(`/conversations/${selectedId}/messages/${id}/forward`, { method: 'POST', body: JSON.stringify({ targetConversationId }) });
      }
      void loadConversations();
      if (bulkForwardOpen) exitSelectMode();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo reenviar el mensaje');
    } finally {
      setForwardMessageId(null);
      setBulkForwardOpen(false);
    }
  };

  // "Responder": quotes a message in the composer, WhatsApp Web style.
  const startReply = (message: Message) => {
    setReplyToMessage(message);
    setOpenMessageMenuId(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };
  const cancelReply = () => setReplyToMessage(null);

  const quoteSenderLabel = (quoted: { direction: string; author?: Author | null }) => {
    if (quoted.direction === 'OUTBOUND') return 'Tú';
    return authorName(quoted.author) || (selected ? displayName(selected.contact) : 'Contacto');
  };
  const quoteTypeLabels: Record<string, string> = { IMAGE: '📷 Foto', VIDEO: '🎥 Video', AUDIO: '🎤 Audio', STICKER: '😊 Sticker' };
  const quoteSnippet = (quoted: { type: string; body?: string | null; caption?: string | null; fileName?: string | null }) => {
    if (quoted.body || quoted.caption) return quoted.body || quoted.caption || '';
    if (quoted.type === 'DOCUMENT') return `📄 ${quoted.fileName || 'Documento'}`;
    return quoteTypeLabels[quoted.type] || quoted.type;
  };

  // Scrolls to and briefly highlights the original message when its quote preview is clicked.
  const scrollToMessage = (id: string) => {
    const el = document.getElementById(`msg-${id}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightMessageId(id);
    setTimeout(() => setHighlightMessageId((current) => current === id ? null : current), 1500);
  };

  // "Seleccionar": multi-select messages to bulk copy/star/forward, WhatsApp Web style.
  const enterSelectMode = (messageId: string) => {
    setSelectMode(true);
    setSelectedMessageIds(new Set([messageId]));
    setOpenMessageMenuId(null);
  };
  const exitSelectMode = () => { setSelectMode(false); setSelectedMessageIds(new Set()); };
  const toggleMessageSelected = (messageId: string) => {
    setSelectedMessageIds((current) => {
      const next = new Set(current);
      if (next.has(messageId)) next.delete(messageId); else next.add(messageId);
      return next;
    });
  };

  const bulkCopy = async () => {
    const texts = messages.filter((m) => selectedMessageIds.has(m.id)).map((m) => m.body || m.caption || '').filter(Boolean);
    if (!texts.length) return;
    try { await navigator.clipboard.writeText(texts.join('\n')); } catch { setError('No se pudo copiar el texto'); }
  };

  const bulkStar = async () => {
    if (!selectedId) return;
    const ids = Array.from(selectedMessageIds);
    setMessages((current) => current.map((item) => ids.includes(item.id) ? { ...item, starred: true } : item));
    try {
      await Promise.all(ids.map((id) => apiFetch(`/conversations/${selectedId}/messages/${id}`, { method: 'PATCH', body: JSON.stringify({ starred: true }) })));
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudieron destacar los mensajes'); }
  };

  // Reactions: optimistic local update (clicking your own already-set emoji again removes
  // it, matching WhatsApp's toggle behavior), reconciled by the `message.reaction` realtime
  // event once the worker actually confirms the send to WhatsApp.
  const toggleReactionMenu = (e: { currentTarget: HTMLElement }, messageId: string) => {
    if (reactionMessageId === messageId) { setReactionMessageId(null); return; }
    // Anchor to the whole bubble, not the small trigger icon pinned to its top-right corner —
    // on a short, single-line bubble the icon sits so close to the top edge that the picker's
    // "grow upward from here" math left it overlapping the message text instead of clearing it.
    reactionButtonRef.current = e.currentTarget.closest('.message-bubble') || e.currentTarget;
    setReactionMoreOpen(false);
    setReactionMessageId(messageId);
  };

  const sendReaction = async (message: Message, emoji: string) => {
    if (!selectedId) return;
    const mine = message.reactions?.find((r) => r.reactorJid === 'me');
    const nextEmoji = mine?.emoji === emoji ? '' : emoji;
    setReactionMessageId(null);
    setReactionMoreOpen(false);
    const previous = message.reactions || [];
    const withoutMine = previous.filter((r) => r.reactorJid !== 'me');
    const optimistic = nextEmoji ? [...withoutMine, { id: `optimistic-${message.id}`, emoji: nextEmoji, fromMe: true, reactorJid: 'me' }] : withoutMine;
    setMessages((current) => current.map((item) => item.id === message.id ? { ...item, reactions: optimistic } : item));
    try {
      await apiFetch(`/conversations/${selectedId}/messages/${message.id}/reaction`, { method: 'POST', body: JSON.stringify({ emoji: nextEmoji }) });
    } catch (err) {
      setMessages((current) => current.map((item) => item.id === message.id ? { ...item, reactions: previous } : item));
      setError(err instanceof Error ? err.message : 'No se pudo enviar la reacción');
    }
  };

  // Cuerpo + estado del envío: motivo y "Reenviar" si falló, o "esperando reconexión".
  const renderMessageBody = (message: Message) => {
    const content = renderMessageContent(message);
    if (message.direction !== 'OUTBOUND' || message.deleted) return content;
    if (message.status === 'FAILED') {
      return (
        <>
          {content}
          <div className="send-failed" role="status">
            <AlertCircle size={13} aria-hidden="true" />
            <span><strong>No se envió.</strong> {sendFailureReason(message.error)}</span>
            <button type="button" className="button small" disabled={resendingIds.has(message.id)} onClick={() => void resendFailedMessage(message)}>
              {resendingIds.has(message.id) ? 'Reenviando…' : 'Reenviar'}
            </button>
          </div>
        </>
      );
    }
    if ((message.status === 'QUEUED' || message.status === 'PROCESSING') && message.error && /reconecte/i.test(message.error)) {
      return <>{content}<div className="send-waiting"><Clock size={12} aria-hidden="true" />Esperando que la línea se reconecte…</div></>;
    }
    return content;
  };

  const renderMessageContent = (message: Message) => {
    if (message.deleted) return <div className="message-deleted"><Ban size={13} />Se eliminó este mensaje</div>;
    if (MEDIA_LABELS[message.type] && message.mediaUrl === null) {
      return <MediaUnavailable message={message} retrying={retryingMedia.has(message.id)} onRetry={() => void retryMediaDownload(message)} />;
    }
    switch (message.type) {
      case 'IMAGE':
        return <div className="message-media"><button className="media-zoom" onClick={() => setLightboxUrl(mediaUrl(message.id))} title="Ampliar imagen"><img src={mediaUrl(message.id)} alt={message.caption || 'Imagen'} onError={handleMediaError} /><div className="media-fallback"><AlertCircle size={18} />Imagen no disponible</div><span className="media-zoom-hint"><ZoomIn size={15} /></span></button>{message.caption && <div className="media-caption">{formatMessageText(message.caption, openNewChatWithPhone)}</div>}</div>;
      case 'VIDEO':
        return <div className="message-media"><video controls src={mediaUrl(message.id)} />{message.caption && <div className="media-caption">{formatMessageText(message.caption, openNewChatWithPhone)}</div>}</div>;
      case 'AUDIO':
        return <audio controls src={mediaUrl(message.id)} className="message-audio" />;
      case 'DOCUMENT': {
        const ext = fileExtLabel(message.fileName, message.mimeType);
        const meta = [ext, formatFileSize(message.fileSize)].filter(Boolean).join(' · ');
        const colors = FILE_TYPE_COLORS[ext];
        return (
          <div className="message-media">
            <div className="doc-card">
              <div className="doc-card-main">
                <div className="doc-card-icon" style={colors ? { background: colors.bg, color: colors.fg } : undefined}>
                  {colors ? <span className="doc-card-icon-label">{ext}</span> : <FileText size={20} />}
                </div>
                <div className="doc-card-info">
                  <div className="doc-card-name">{message.fileName || 'Documento'}</div>
                  {meta && <div className="doc-card-meta">{meta}</div>}
                </div>
              </div>
              <div className="doc-card-actions">
                <a href={mediaUrl(message.id)} target="_blank" rel="noreferrer">Abrir</a>
                <a href={`${mediaUrl(message.id)}&download=1`}>Guardar como...</a>
              </div>
            </div>
            {message.caption && <div className="media-caption">{formatMessageText(message.caption, openNewChatWithPhone)}</div>}
          </div>
        );
      }
      case 'STICKER': {
        const saved = savedStickerMsgIds.has(message.id);
        return (
          <div className="sticker-wrap">
            <img className="message-sticker" src={mediaUrl(message.id)} alt="Sticker" onError={handleMediaError} />
            <div className="media-fallback"><AlertCircle size={18} />Sticker no disponible</div>
            <button className={`sticker-save-btn ${saved ? 'saved' : ''}`} onClick={() => void saveStickerToLibrary(message.id)} title={saved ? 'Guardado en tu galería' : 'Guardar en mi galería de stickers'}>
              {saved ? <Check size={12} /> : <Plus size={12} />}
            </button>
          </div>
        );
      }
      case 'LOCATION': {
        const { latitude, longitude, name, address } = message.metadata || {};
        const hasCoords = typeof latitude === 'number' && typeof longitude === 'number';
        return (
          <div className="doc-card">
            <div className="doc-card-main">
              <div className="doc-card-icon"><MapPin size={20} /></div>
              <div className="doc-card-info">
                <div className="doc-card-name">{name || 'Ubicación compartida'}</div>
                {address && <div className="doc-card-meta">{address}</div>}
              </div>
            </div>
            {hasCoords && (
              <div className="doc-card-actions">
                <a href={`https://www.google.com/maps?q=${latitude},${longitude}`} target="_blank" rel="noreferrer">Ver en el mapa</a>
              </div>
            )}
          </div>
        );
      }
      case 'CONTACT': {
        const contacts = message.metadata?.contacts?.length ? message.metadata.contacts : [{}];
        return (
          <>
            {contacts.map((c, i) => {
              const parsed = parseVCard(c.vcard);
              const name = c.displayName || parsed.name || 'Contacto compartido';
              const phoneDigits = parsed.phones[0]?.replace(/[^0-9]/g, '');
              // Same avatar the shared contact already has in our own inbox, if we happen
              // to know them too — otherwise WhatsApp's own generic silhouette placeholder.
              const matched = phoneDigits ? conversations.find((item) => item.contact.phone === phoneDigits)?.contact : undefined;
              return (
                <div className="doc-card" key={i}>
                  <div className="doc-card-main">
                    <div className="chat-avatar contact-card-avatar">{matched ? avatarContent(matched) : <User size={18} />}</div>
                    <div className="doc-card-info">
                      <div className="doc-card-name">{name}</div>
                      {parsed.phones.length > 0 && <div className="doc-card-meta">{parsed.phones.join(' · ')}</div>}
                    </div>
                  </div>
                  {phoneDigits && (
                    <div className="doc-card-actions">
                      <a href="#" onClick={(e) => { e.preventDefault(); void openNewChatWithPhone(phoneDigits, c.displayName || parsed.name); }}>Mensaje</a>
                    </div>
                  )}
                </div>
              );
            })}
          </>
        );
      }
      case 'CALL':
        return (
          <div className="doc-card">
            <div className="doc-card-main">
              <div className="doc-card-icon"><Phone size={20} /></div>
              <div className="doc-card-info">
                <div className="doc-card-name">{callLabel(message.metadata)}</div>
              </div>
            </div>
          </div>
        );
      default: {
        const texto = message.body || message.caption || message.type;
        const menciones = message.metadata?.mentions;
        if (!menciones?.length) return formatMessageText(texto, openNewChatWithPhone);
        // "@telefono" (lo que viaja a WhatsApp) se muestra como "@Nombre" resaltado.
        const porDigitos = new Map(menciones.map((m) => [m.digits, m.name]));
        return texto.split(/(@\d{6,15})/).map((parte, i) => {
          const nombre = parte.startsWith('@') ? porDigitos.get(parte.slice(1)) : undefined;
          return nombre ? <span key={i} className="message-mention">@{nombre}</span> : <Fragment key={i}>{formatMessageText(parte, openNewChatWithPhone)}</Fragment>;
        });
      }
    }
  };

  // Handlers estables para los componentes memoizados (MessageList / ChatRow): llaman siempre a
  // la última versión, así que no quedan con estado viejo y no rompen el memo.
  const latestHandlers = useRef({ renderMessageBody, toggleMessageSelected, startReply, toggleMessageMenu, toggleReactionMenu, scrollToMessage, quoteSenderLabel, quoteSnippet, toggleConversationPin, setConversationArchived, openAuthorChat });
  latestHandlers.current = { renderMessageBody, toggleMessageSelected, startReply, toggleMessageMenu, toggleReactionMenu, scrollToMessage, quoteSenderLabel, quoteSnippet, toggleConversationPin, setConversationArchived, openAuthorChat };
  const messageListApi = useMemo<MessageListApi>(() => ({
    renderMessageBody: (m) => latestHandlers.current.renderMessageBody(m),
    toggleMessageSelected: (id) => latestHandlers.current.toggleMessageSelected(id),
    startReply: (m) => latestHandlers.current.startReply(m),
    toggleMessageMenu: (e, id) => latestHandlers.current.toggleMessageMenu(e, id),
    toggleReactionMenu: (e, id) => latestHandlers.current.toggleReactionMenu(e, id),
    scrollToMessage: (id) => latestHandlers.current.scrollToMessage(id),
    quoteSenderLabel: (q) => latestHandlers.current.quoteSenderLabel(q),
    quoteSnippet: (q) => latestHandlers.current.quoteSnippet(q),
    openAuthorChat: (a) => { void latestHandlers.current.openAuthorChat(a); },
  }), []);
  const openChat = useCallback((id: string) => { setSelectedId(id); setMobileChatOpen(true); }, []);
  const toggleConversationArchiveStable = useCallback((conversation: Conversation) => { void latestHandlers.current.setConversationArchived(conversation.id, !conversation.archived); }, []);
  const toggleConversationPinStable = useCallback((e: { stopPropagation: () => void }, conversation: Conversation) => latestHandlers.current.toggleConversationPin(e, conversation), []);

  return (
    <>
    <AppShell
      title="Conversaciones"
      actions={(
        <>
        <button className="icon-button inbox-expand-button" type="button" onClick={toggleExpanded} title="Pantalla grande: ocultar el menú y esta barra" aria-label="Pantalla grande"><Maximize2 size={18} /></button>
        <button className="icon-button" type="button" onClick={toggleSound} title={soundEnabled ? 'Silenciar el sonido de mensajes nuevos' : 'Activar el sonido de mensajes nuevos'} aria-label={soundEnabled ? 'Silenciar sonido' : 'Activar sonido'}>
          {soundEnabled ? <Volume2 size={19} /> : <VolumeX size={19} />}
        </button>
        </>
      )}
    >
      {error && <div className="error-box">{error}</div>}
      <section className={`chat-layout ${mobileChatOpen ? 'mobile-chat-open' : ''} ${expanded ? 'expanded' : ''}`}>
        <aside className="chat-list">
          <div className="chat-list-head">
            <div className="chat-head-bar">
              {searchOpen ? (
                <>
                  <button className="icon-button ghost" onClick={() => { setSearch(''); setSearchOpen(false); }} title="Cerrar búsqueda" aria-label="Cerrar búsqueda"><ArrowLeft size={18} /></button>
                  <div className="searchbox clearable">
                    <Search size={16} />
                    <input autoFocus value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { setSearch(''); setSearchOpen(false); } }} placeholder="Buscar cliente o palabra en la conversación..." />
                    {search && <button className="searchbox-clear" onClick={() => { setSearch(''); setSearchOpen(false); }} title="Cerrar búsqueda" aria-label="Cerrar búsqueda"><X size={14} /></button>}
                  </div>
                </>
              ) : (
                <>
                  {lines.length > 1 ? (
                    <LinePicker lines={lines} value={lineFilter} onChange={changeLineFilter} />
                  ) : <h2 className="chat-head-title">Conversaciones</h2>}
                  <button className="icon-button ghost" onClick={() => setSearchOpen(true)} title="Buscar cliente o palabra" aria-label="Buscar"><Search size={18} /></button>
                  <button className={`icon-button ghost ${hasActiveFilters ? 'filters-active' : ''}`} onClick={() => setFiltersOpen((v) => !v)} title="Filtrar por agente, departamento o proyecto" aria-label="Filtros"><SlidersHorizontal size={18} /></button>
                  {expanded && <button className="icon-button ghost inbox-expand-button" onClick={toggleExpanded} title="Salir de pantalla grande" aria-label="Salir de pantalla grande"><Minimize2 size={18} /></button>}
                  <button className="icon-button primary chat-head-new" onClick={() => void openNewChatModal()} title="Nuevo chat: escribir a un número" aria-label="Nuevo chat"><Plus size={18} /></button>
                </>
              )}
            </div>
            <div className="chat-quick-filters" onWheel={(e) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY; }}>
              <button className={`chat-quick-tab ${quickFilter === 'all' ? 'active' : ''}`} onClick={() => setQuickFilter('all')}>Todos</button>
              <button className={`chat-quick-tab ${quickFilter === 'unread' ? 'active' : ''}`} onClick={() => setQuickFilter('unread')}>No leídos{unreadTabCount > 0 && ` ${unreadTabCount}`}</button>
              <button className={`chat-quick-tab ${quickFilter === 'pinned' ? 'active' : ''}`} onClick={() => setQuickFilter('pinned')}>Favoritos</button>
              <button className={`chat-quick-tab chat-quick-tab-awaiting ${quickFilter === 'awaiting' ? 'active' : ''} ${awaitingTabCount > 0 ? 'has-items' : ''}`} onClick={() => setQuickFilter('awaiting')} title="Clientes que escribieron y llevan 1 día o más sin respuesta (el más atrasado primero)">Sin responder{awaitingTabCount > 0 && ` ${awaitingTabCount}`}</button>
              <div className="chat-quick-more">
                <button ref={quickMenuButtonRef} className={`chat-quick-tab chat-quick-tab-icon ${quickFilter === 'groups' || quickFilter === 'ai' || quickFilter.startsWith('tag:') ? 'active' : ''}`} onClick={() => setQuickMenuOpen((v) => !v)} title="Más filtros"><ChevronDown size={13} /></button>
              </div>
            </div>
            {filtersOpen && (
            <div className="chat-filters">
              <div className="chat-filters-head">
                <span className="chat-filters-title">Filtros</span>
                {hasActiveFilters && <button className="filter-clear" onClick={() => { setFilterAgent(''); setFilterDept([]); setFilterProject([]); setFilterStage([]); setFilterTags([]); setDateFilter('all'); }}><X size={12} />Limpiar</button>}
                <button className="chat-filters-hide" onClick={() => setFiltersOpen(false)} title="Ocultar filtros" aria-label="Ocultar filtros"><ChevronUp size={16} /></button>
              </div>
              <div className="chat-date-presets">
                <span className="chat-filters-label">Periodo</span>
                {(['all', 'today', 'yesterday', '7d', '30d', 'month'] as DatePreset[]).map((preset) => (
                  <button key={preset} className={`chat-quick-tab ${dateFilter === preset ? 'active' : ''}`} onClick={() => setDateFilter(preset)}>{datePresetLabels[preset]}</button>
                ))}
              </div>
              <select value={filterAgent} onChange={(e) => setFilterAgent(e.target.value)}>
                <option value="">Todos los agentes</option>
                <option value="unassigned">Sin asignar</option>
                {teamUsers.map((user) => <option value={user.id} key={user.id}>{user.name}</option>)}
              </select>
              <MultiSelectFilter
                label="Departamentos"
                options={departments.map((department) => ({ id: department.id, label: department.name }))}
                selected={filterDept}
                onChange={setFilterDept}
              />
              <MultiSelectFilter
                label="Proyectos"
                options={projects.map((project) => ({ id: project.id, label: project.name }))}
                selected={filterProject}
                onChange={setFilterProject}
              />
              <MultiSelectFilter
                label="Etapas"
                options={Object.values(stagesByDept).flat().map((stage) => ({ id: stage.id, label: stage.name, color: stage.color }))}
                selected={filterStage}
                onChange={setFilterStage}
              />
              <MultiSelectFilter
                label="Etiquetas"
                options={companyTags.map((tag) => ({ id: tag.id, label: tag.name, color: tag.color }))}
                selected={filterTags}
                onChange={setFilterTags}
              />
            </div>
            )}
          </div>
          <div className="chat-list-scroll">
            {/* Igual que WhatsApp: una fila "Archivados" arriba del primer chat (solo si hay alguno)
                que abre la lista de archivados; ahí la misma fila lleva la flecha para volver. */}
            {quickFilter === 'archived' ? (
              <button className="chat-archived-entry open" onClick={() => setQuickFilter('all')} title="Volver a los chats">
                <ArrowLeft size={16} /><strong>Archivados</strong><span className="chat-archived-count">{archivedList.length}</span>
              </button>
            ) : quickFilter === 'all' && !debouncedSearch && archivedSummary.count > 0 && (
              <button className="chat-archived-entry" onClick={() => setQuickFilter('archived')} title="Ver chats archivados">
                <Archive size={16} /><strong>Archivados</strong>
                {archivedSummary.unread > 0 ? <span className="chat-unread">{archivedSummary.unread > 9 ? '9+' : archivedSummary.unread}</span> : <span className="chat-archived-count">{archivedSummary.count}</span>}
              </button>
            )}
            {quickFilter === 'archived' && archivedList.length === 0 && (
              <div className="empty-state"><div><strong>No hay chats archivados</strong>Archiva un chat desde su fila o desde la cabecera del chat.</div></div>
            )}
            {filtered.map((conversation) => (
              <ChatRow key={conversation.id} conversation={conversation} active={selectedId === conversation.id} showAgent={teamUsers.length > 1} typing={typingConversations.has(conversation.id)} onOpen={openChat} onTogglePin={toggleConversationPinStable} onToggleArchive={toggleConversationArchiveStable} />
            ))}
          </div>
        </aside>

        <div
          className="chat-main"
          onDragEnter={selected ? onChatDragEnter : undefined}
          onDragOver={selected ? onChatDragOver : undefined}
          onDragLeave={selected ? onChatDragLeave : undefined}
          onDrop={selected ? onChatDrop : undefined}
        >
          {selected && dragActive && (
            <div className="chat-drop-overlay">
              <div className="chat-drop-overlay-box">
                <Paperclip size={28} />
                <span>Suelta el archivo para adjuntarlo</span>
              </div>
            </div>
          )}
          {selected ? <>
            <header className="chat-header">
              <button className="chat-back-button" onClick={closeMobileChat} title="Volver a la lista"><ArrowLeft size={18} /></button>
              <div className="chat-avatar">{avatarContent(selected.contact, 17)}</div>
              <div className="chat-header-copy">
                {editingContactName ? (
                  <input className="chat-header-name-input" autoFocus value={contactNameDraft} onChange={(e) => setContactNameDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void saveContactName(); if (e.key === 'Escape') { cancelContactNameEditRef.current = true; setEditingContactName(false); } }} onBlur={() => void saveContactName()} />
                ) : (
                  <div className="chat-header-name-row">
                    <strong>{displayName(selected.contact)}</strong>
                    <button className="chat-header-edit-btn" onClick={startEditContactName} title="Editar nombre"><Pencil size={11} /></button>
                  </div>
                )}
                <div className="chat-header-meta">
                  {(() => {
                    // Visitante del enlace de Clienera Chat sin teléfono: en vez de "Visitante web"
                    // se muestra por dónde llegó (la cabecera es angosta y el chip al final se cortaba).
                    const origin = !selected.contact.phone && selected.instance.provider === 'CLIENERA_CHAT' ? linkSourceInfo(selected.contact.source) : null;
                    if (!origin) return <span className="chat-header-phone">{selected.contact.phone || (selected.instance.provider === 'CLIENERA_CHAT' ? 'Visitante web' : selected.contact.waId)}</span>;
                    const OriginIcon = origin.icon;
                    return <span className="chat-header-phone link-origin-chip" title={`Llegó por el enlace de Clienera Chat · ${origin.label}`}><OriginIcon size={11} aria-hidden="true" />Vía {origin.label}</span>;
                  })()}
                  <span className="chat-header-status">
                    {typingConversations.has(selected.id)
                      ? 'Escribiendo...'
                      : selected.instance.provider === 'CLIENERA_CHAT'
                        ? `💬 ${selected.instance.name}`
                        : selected.instance.status === 'CONNECTED' ? `● ${selected.instance.name} conectado` : `${selected.instance.name} · ${selected.instance.status}`}
                  </span>
                  {selected.contact.sourceUrl && (
                    <span className="chat-header-source" title={selected.contact.sourceUrl}><Globe size={11} />{hostnameFromUrl(selected.contact.sourceUrl)}</span>
                  )}

                  {adOrigin && (() => {
                    // Chip con el anuncio completo; si la cabecera es angosta se corta con "…" (el
                    // detalle completo también está en el panel derecho, sección Conversación).
                    const label = <><Megaphone size={11} /><span className="ad-chip-label">{adOriginLabel(adOrigin)}</span></>;
                    const title = [adOrigin.title, adOrigin.body, adOrigin.sourceUrl].filter(Boolean).join(' · ');
                    return adOrigin.sourceUrl
                      ? <a className="chat-header-source ad-chip" href={adOrigin.sourceUrl} target="_blank" rel="noreferrer" title={`${title}\nClic para abrir el anuncio`}>{label}</a>
                      : <span className="chat-header-source ad-chip" title={title}>{label}</span>;
                  })()}
                </div>
              </div>
              <div className="chat-header-actions">
                {!selected.assignedUser && <button className="button small chat-header-action-extra" onClick={() => void take()}><UserRoundCheck size={14} />Tomar conversación</button>}
                <button className={`icon-button ${selected.aiEnabled ? 'ai-toggle-on' : ''}`} onClick={() => void toggleAi()} title={selected.aiEnabled ? 'El agente IA está respondiendo automáticamente aquí. Click para desactivarlo.' : 'Activar respuesta automática con IA en esta conversación'}><Bot size={17} /></button>
                {isAdmin && <button className="icon-button chat-header-action-extra" onClick={() => void openAiPromptModal()} title="Configurar instrucciones del agente IA"><Settings size={16} /></button>}
                <button className="icon-button chat-header-action-extra" onClick={openIncidentModal} title="Reportar una incidencia de este cliente"><AlertTriangle size={16} /></button>
                <button className="icon-button chat-header-action-extra" onClick={openAppointmentModal} title="Agendar una cita con este cliente"><CalendarDays size={16} /></button>
                {selected.contact.phone ? <a className="icon-button chat-header-action-extra" href={`tel:${selected.contact.phone}`} title={`Llamar a ${selected.contact.phone}`}><Phone size={16} /></a> : <button className="icon-button chat-header-action-extra" disabled title="No hay un número de teléfono para este contacto"><Phone size={16} /></button>}
                <button className="icon-button" onClick={toggleArchive} title={selected.archived ? 'Desarchivar chat (solo en el panel)' : 'Archivar chat (solo en el panel; no cambia el WhatsApp del teléfono)'}>{selected.archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}</button>
                <button className="icon-button contact-panel-toggle" onClick={() => setContactPanelOpen(true)} title="Ver etiquetas, notas e incidencias"><Info size={16} /></button>
                {/* En celular no caben los 7 botones de arriba — .chat-header-action-extra se
                    esconde por CSS a partir de 850px y sus acciones se agrupan acá, ya que este
                    boton "..." existia sin funcion. */}
                <button ref={chatHeaderMenuButtonRef} className="icon-button chat-header-more-btn" onClick={() => setChatHeaderMenuOpen((v) => !v)} title="Más opciones"><MoreHorizontal size={17} /></button>
              </div>
            </header>
            <div className="message-stream-wrap">
            <div
              className="message-stream"
              ref={messageStreamRef}
              onWheel={markUserScroll}
              onTouchStart={markUserScroll}
              onKeyDown={markUserScroll}
              onPointerDown={markUserScroll}
              onScroll={(e) => {
                const el = e.currentTarget;
                // 80px de margen: el navegador redondea y con `scroll-behavior: smooth`
                // el valor final puede quedar un par de píxeles corto del fondo real.
                const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
                const u = scrollUserRef.current;
                const now = Date.now();
                const byUser = now - u.lastUserAt < 1000;
                if (gap < 80) anclarAbajoRef.current = true;
                else if (byUser && now - u.openedAt > 300) anclarAbajoRef.current = false;
                // Sin acción del agente (fotos cargando, acuses que recargan el hilo) y aún
                // anclado: se vuelve al fondo en vez de soltarlo.
                else if (anclarAbajoRef.current) el.scrollTop = el.scrollHeight;
                setShowJumpBottom(!anclarAbajoRef.current && gap > 300);
                if (gap < 80) setJumpNewCount(0);
                // Cerca del inicio: pedir la página anterior antes de tocar el borde.
                if (el.scrollTop < 600 && !anclarAbajoRef.current) void loadOlderMessages();
              }}
            >
              <div className={`message-stream-inner ${selectMode ? 'select-mode' : ''}`}>
                {messages.length > 0 && (olderState.hasMore || olderState.loading) && (
                  <div className="older-messages">
                    <button type="button" className="button small" disabled={olderState.loading} onClick={() => void loadOlderMessages()}>
                      {olderState.loading ? 'Cargando mensajes anteriores…' : 'Cargar mensajes anteriores'}
                    </button>
                  </div>
                )}
                {messages.length > 0 && !olderState.hasMore && !olderState.loading && messages.length >= INITIAL_PAGE && (
                  <div className="older-messages older-messages-end">Inicio de la conversación en BrainWSP</div>
                )}
                <MessageList
                  messages={messages}
                  events={chatEvents}
                  selectMode={selectMode}
                  selectedMessageIds={selectedMessageIds}
                  highlightMessageId={highlightMessageId}
                  savedStickerMsgIds={savedStickerMsgIds}
                  retryingMedia={retryingMedia}
                  resendingIds={resendingIds}
                  conversations={conversations}
                  selectedId={selectedId}
                  api={messageListApi}
                />
              </div>
            </div>
            <button
              type="button"
              className={`jump-bottom-btn${showJumpBottom ? ' visible' : ''}`}
              onClick={jumpToBottom}
              aria-label="Ir al último mensaje"
              title="Ir al último mensaje"
              tabIndex={showJumpBottom ? 0 : -1}
            >
              <ChevronDown size={22} />
              {jumpNewCount > 0 && <span className="jump-bottom-count">{jumpNewCount > 99 ? '99+' : jumpNewCount}</span>}
            </button>
            </div>

            {selectMode ? (
              <div className="bulk-select-bar">
                <button className="icon-button ghost" onClick={exitSelectMode} title="Cancelar"><X size={18} /></button>
                <span className="bulk-select-count">{selectedMessageIds.size} seleccionado{selectedMessageIds.size === 1 ? '' : 's'}</span>
                <div className="bulk-select-actions">
                  <button className="icon-button ghost" onClick={() => void bulkCopy()} disabled={!selectedMessageIds.size} title="Copiar"><Copy size={17} /></button>
                  <button className="icon-button ghost" onClick={() => void bulkStar()} disabled={!selectedMessageIds.size} title="Destacar"><Star size={17} /></button>
                  <button className="icon-button ghost" onClick={() => setBulkForwardOpen(true)} disabled={!selectedMessageIds.size} title="Reenviar"><Forward size={17} /></button>
                </div>
              </div>
            ) : <>
            {selected.instance.provider === 'BAILEYS' && ['QR_PENDING', 'LOGGED_OUT', 'DISCONNECTED', 'ERROR'].includes(selected.instance.status) && (
              <div className="line-down-banner" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>
                  <strong>La línea {selected.instance.name} está desconectada.</strong>{' '}
                  {selected.instance.status === 'QR_PENDING' || selected.instance.status === 'LOGGED_OUT'
                    ? 'Los mensajes no saldrán hasta escanear el QR en WhatsApp → líneas.'
                    : 'Los mensajes saldrán cuando se reconecte.'}
                </span>
                {isAdmin && <Link className="button small" href="/instances">Ir a WhatsApp</Link>}
              </div>
            )}
            {replyToMessage && (
              <div className="composer-reply-preview">
                <div className="composer-reply-bar" />
                <div className="composer-reply-body">
                  <strong>{quoteSenderLabel(replyToMessage)}</strong>
                  <span>{quoteSnippet(replyToMessage)}</span>
                </div>
                <button className="icon-button ghost" onClick={cancelReply}><X size={14} /></button>
              </div>
            )}
            {pendingFiles.length > 0 && (
              <div className="composer-attachments">
                {pendingFiles.map((item) => (
                  <div className="composer-attachment" key={item.id} title={item.file.name}>
                    {item.previewUrl && isImageFile(item.file) && <img src={item.previewUrl} alt={item.file.name} />}
                    {item.previewUrl && isVideoFile(item.file) && <video src={item.previewUrl} muted />}
                    {!item.previewUrl && <span className="composer-attachment-name">📎 {item.file.name}</span>}
                    <button className="composer-attachment-remove" onClick={() => removePendingFile(item.id)} disabled={sending} title="Quitar" aria-label={`Quitar ${item.file.name}`}><X size={12} /></button>
                  </div>
                ))}
                {pendingFiles.length < MAX_PENDING_FILES && <button className="composer-attachment-add" onClick={pickFile} disabled={sending} title="Agregar más archivos"><Plus size={18} /></button>}
                {pendingFiles.length > 1 && <button className="composer-attachments-clear" onClick={clearPendingFiles} disabled={sending}>Quitar todos</button>}
              </div>
            )}

            <div className="chat-composer">
              <input ref={fileInputRef} type="file" multiple hidden accept="image/*,video/*,application/pdf,.doc,.docx,.xls,.xlsx" onChange={onFileChange} />
              <input ref={stickerFileInputRef} type="file" hidden accept="image/*" onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void uploadSticker(file); }} />
              {mentionOpen && (
                <div className="quick-reply-autocomplete mention-autocomplete" ref={mentionListRef} role="listbox">
                  {mentionItems.map((contact, index) => (
                    <button
                      key={contact.id}
                      role="option"
                      aria-selected={index === mentionIndex}
                      className={`quick-reply-autocomplete-item ${index === mentionIndex ? 'active' : ''}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setMentionIndex(index)}
                      onClick={() => applyMention(contact)}
                    >
                      <div className="chat-avatar">{avatarContent(contact, 13)}</div>
                      <span className="mention-name">{displayName(contact)}</span>
                      <span className="quick-reply-autocomplete-title">{contact.phone}</span>
                    </button>
                  ))}
                </div>
              )}
              {qrAutocompleteOpen && qrAutocompleteMatches.length > 0 && (
                <div className="quick-reply-autocomplete">
                  {qrAutocompleteMatches.map((qr, index) => (
                    <button
                      key={qr.id}
                      className={`quick-reply-autocomplete-item ${index === qrAutocompleteIndex ? 'active' : ''}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => applyQuickReplyAutocomplete(qr)}
                    >
                      <span className="quick-reply-autocomplete-shortcut">/{qr.shortcut}</span>
                      <span className="quick-reply-autocomplete-title">{qr.title}{qr.content && <em> · {qr.content}</em>}</span>
                      <QuickReplyThumbs qr={qr} />
                    </button>
                  ))}
                </div>
              )}
              {recording ? (
                <div className="recording-indicator">
                  <span className="recording-dot" />
                  <span>Grabando · {formatTime(recordSeconds)}</span>
                  <button className="icon-button ghost" onClick={() => stopRecording(false)}><Trash2 size={16} /></button>
                </div>
              ) : (
                <>
                  <button ref={composerMenuButtonRef} className={`composer-plus ${showComposerMenu ? 'active' : ''}`} onClick={() => setShowComposerMenu((v) => !v)} title="Adjuntar, emojis, stickers y respuestas rápidas"><Plus size={17} /></button>
                  <div className={`composer-input-wrap ${text || pendingFiles.length ? 'has-clear' : ''}`}>
                  <textarea
                    ref={textareaRef}
                    rows={1}
                    placeholder={pendingFiles.length > 1 ? 'Mensaje para el primer archivo (opcional)...' : pendingFiles.length === 1 ? 'Agrega un mensaje (opcional)...' : 'Escribe un mensaje ("/" respuestas, "@" mencionar)'}
                    defaultValue={textRef.current}
                    onChange={onComposerTextChange}
                    onSelect={(e) => { const t = e.currentTarget; syncMention(t.value, t.selectionStart ?? t.value.length); }}
                    onBlur={() => setMentionQuery(null)}
                    onKeyDown={(e) => {
                      if (mentionOpen && !e.nativeEvent.isComposing) {
                        if (e.key === 'ArrowDown') { e.preventDefault(); setMentionIndex((i) => (i + 1) % mentionItems.length); return; }
                        if (e.key === 'ArrowUp') { e.preventDefault(); setMentionIndex((i) => (i - 1 + mentionItems.length) % mentionItems.length); return; }
                        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); if (!mentionLoading && mentionItems[mentionIndex]) applyMention(mentionItems[mentionIndex]); return; }
                        if (e.key === 'Escape') { e.preventDefault(); setMentionQuery(null); return; }
                      }
                      if (qrAutocompleteOpen && qrAutocompleteMatches.length) {
                        if (e.key === 'ArrowDown') { e.preventDefault(); setQrAutocompleteIndex((i) => (i + 1) % qrAutocompleteMatches.length); return; }
                        if (e.key === 'ArrowUp') { e.preventDefault(); setQrAutocompleteIndex((i) => (i - 1 + qrAutocompleteMatches.length) % qrAutocompleteMatches.length); return; }
                        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); applyQuickReplyAutocomplete(qrAutocompleteMatches[qrAutocompleteIndex]); return; }
                        if (e.key === 'Escape') { e.preventDefault(); setQrAutocompleteOpen(false); return; }
                      }
                      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
                    }}
                    onPaste={onComposerPaste}
                  />
                  {(text || pendingFiles.length > 0) && (
                    <button className="composer-clear" onMouseDown={(e) => e.preventDefault()} onClick={clearComposer} title="Limpiar texto y adjuntos"><BroomIcon size={15} /></button>
                  )}
                  </div>
                </>
              )}
              {!recording && !text.trim() && pendingFiles.length === 0 ? (
                <button className="send-button" onClick={() => void startRecording()} title="Grabar nota de voz"><Mic size={17} /></button>
              ) : recording ? (
                <button className="send-button" onClick={() => stopRecording(true)} title="Enviar nota de voz"><Square size={15} /></button>
              ) : (
                <button className="send-button" disabled={sending && pendingFiles.length > 0} onClick={() => void send()}><Send size={17} /></button>
              )}
            </div>
            </>}
          </> : <div className="empty-state"><div><strong>Selecciona una conversación</strong>Los mensajes aparecerán aquí en tiempo real.</div></div>}
        </div>

        <div className={`contact-panel-backdrop ${contactPanelOpen ? 'open' : ''}`} onClick={() => setContactPanelOpen(false)} />
        <aside className={`contact-panel ${contactPanelOpen ? 'mobile-open' : ''}`}>
          <button className="icon-button ghost contact-panel-close" onClick={() => setContactPanelOpen(false)} title="Cerrar"><X size={18} /></button>
          {selected ? <>{linkedChats.length > 0 && (
            <div className="contact-section linked-chats" role="note">
              <h4>{linkedChats.some((c) => c.provider !== 'CLIENERA_CHAT') ? 'También escribe por WhatsApp' : 'También escribe por la web'}</h4>
              <p className="contact-empty-hint">{linkedChats.every((c) => c.matchedBy === 'email') ? 'Mismo correo' : 'Mismo celular'} en otro chat. No se mezclan los mensajes.</p>
              {emailUnverified && <p className="linked-unverified">⚠ Usó un correo que ya tenía otro chat y no lo verificó con el código: puede no ser la misma persona.</p>}
              {linkedChats.map((chat) => (
                <a key={chat.id} className="linked-chat-row" href={`/conversations?id=${chat.id}`}>
                  {chat.provider === 'CLIENERA_CHAT' ? <Globe size={14} aria-hidden="true" /> : <MessageCircle size={14} aria-hidden="true" />}
                  <span><strong>{chat.contactName || 'Sin nombre'}</strong><small>{chat.provider === 'CLIENERA_CHAT' ? 'Clienera Chat' : `Línea ${chat.instanceName}`} · mismo {chat.matchedBy === 'email' ? 'correo' : 'celular'}</small></span>
                  <span className="linked-chat-open">Abrir chat</span>
                </a>
              ))}
            </div>
          )}{selected.instance.provider === 'CLIENERA_CHAT' && (selected.contact.email || selected.contact.phone) && (
            <div className="contact-section">
              <h4>Datos del visitante</h4>
              {selected.contact.email && <div className="contact-line"><span>Correo</span><a href={`mailto:${selected.contact.email}`} className="contact-line-value" title={selected.contact.email}>{selected.contact.email}</a></div>}
              {selected.contact.phone && <div className="contact-line"><span>Celular</span><strong className="contact-line-value">+{selected.contact.phone}</strong></div>}
              {selected.contact.email && (
                <div className="contact-line">
                  <span>Avisos por correo</span>
                  <strong className="contact-line-value" title={selected.lastEmailNotifiedAt ? `Último aviso: ${new Date(selected.lastEmailNotifiedAt).toLocaleString('es-PE')}` : undefined}>
                    {selected.contact.emailNotify === false ? 'Desactivados por el cliente'
                      : selected.lastEmailNotifiedAt ? `Último: ${new Date(selected.lastEmailNotifiedAt).toLocaleString('es-PE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`
                      : 'Activos'}
                  </strong>
                </div>
              )}
            </div>
          )}<div className="contact-section"><div className="card-header" style={{padding:0,marginBottom:10}}><h4 style={{margin:0,display:'flex',alignItems:'center',gap:6}}><TagIcon size={13} />Etiquetas</h4><div className="tag-add-wrap" ref={tagMenuRef}><button className="icon-button" onClick={() => setTagMenuOpen((v) => !v)} title="Agregar etiqueta"><Plus size={14} /></button>{tagMenuOpen && (<div className="tag-menu">{companyTags.filter((tag) => !selected.contact.tags?.some((t) => t.tag.id === tag.id)).map((tag) => (<div className="tag-menu-row" key={tag.id}><label className="tag-dot-picker" style={{ background: tag.color }} title="Cambiar color" onClick={(e) => e.stopPropagation()}><input type="color" value={tag.color} onChange={(e) => void updateTagColor(tag.id, e.target.value)} /></label>{editingTagId === tag.id ? (<input className="tag-menu-name-input" autoFocus value={editingTagName} onChange={(e) => setEditingTagName(e.target.value)} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Enter') void saveTagName(tag.id); if (e.key === 'Escape') { cancelTagEditRef.current = true; setEditingTagId(null); } }} onBlur={() => void saveTagName(tag.id)} />) : (<button className="tag-menu-name" onClick={() => void addTag(tag.id)}>{tag.name}</button>)}{canDeleteTags && editingTagId !== tag.id && <button className="tag-menu-edit" onClick={(e) => { e.stopPropagation(); startEditTagName(tag); }} title="Renombrar etiqueta"><Pencil size={12} /></button>}{canDeleteTags && <button className="tag-menu-delete" onClick={() => void deleteCompanyTag(tag)} title="Eliminar etiqueta de la empresa"><Trash2 size={12} /></button>}</div>))}{!companyTags.length && <p className="contact-empty-hint">Aún no hay etiquetas.</p>}<div className="tag-menu-create"><input type="color" value={newTagColor} onChange={(e) => setNewTagColor(e.target.value)} title="Color" /><input value={newTagName} onChange={(e) => setNewTagName(e.target.value)} placeholder="Nueva etiqueta..." onKeyDown={(e) => { if (e.key === 'Enter') void createTag(); }} /><button onClick={() => void createTag()} disabled={!newTagName.trim()}><Plus size={12} /></button></div></div>)}</div></div><div className="tag-pills">{selected.contact.tags?.map(({ tag }) => (<span className="tag-pill" key={tag.id} style={{ background: `${tag.color}22`, color: `color-mix(in srgb, ${tag.color} var(--user-color-weight), var(--text))`, borderColor: `${tag.color}55` }}>{tag.name}<button onClick={() => void removeTag(tag.id)} title="Quitar etiqueta"><X size={10} /></button></span>))}{!selected.contact.tags?.length && <p className="contact-empty-hint">Sin etiquetas.</p>}</div></div><div className="contact-section"><h4>Etapa</h4>{selected.department ? (() => {
              const stages = stagesByDept[selected.department!.id] || [];
              return stages.length ? (
                <select className="lead-stage-select" style={{ background: selected.stage?.color ? `${selected.stage.color}22` : 'var(--stage-empty-bg)', borderColor: selected.stage?.color ? `${selected.stage.color}55` : 'var(--stage-empty-border)', color: selected.stage?.color ? `color-mix(in srgb, ${selected.stage.color} var(--user-color-weight), var(--text))` : 'var(--text-neutral-15)' }} value={selected.stage?.id || ''} onChange={(e) => void updateStage(e.target.value || null)}>
                  <option value="">Sin etapa</option>
                  {stages.map((stage) => <option value={stage.id} key={stage.id}>{stage.name}</option>)}
                </select>
              ) : <p className="contact-empty-hint">"{selected.department.name}" todavía no tiene etapas configuradas. Créalas desde Equipo y agentes.</p>;
            })() : <p className="contact-empty-hint">Asigna un departamento para poder usar etapas.</p>}</div><div className="contact-section"><h4>Conversación</h4><div className="contact-line"><span>Estado</span><strong>{selected.status}</strong></div>{adOrigin && <div className="contact-line"><span>Origen</span>{adOrigin.sourceUrl ? <a className="contact-ad-origin" href={adOrigin.sourceUrl} target="_blank" rel="noreferrer" title={adOriginLabel(adOrigin)}><Megaphone size={12} />{adOriginLabel(adOrigin)}</a> : <strong className="contact-ad-origin" title={adOriginLabel(adOrigin)}><Megaphone size={12} />{adOriginLabel(adOrigin)}</strong>}</div>}{(() => { const origin = linkSourceInfo(selected.contact.source); if (!origin) return null; const OriginIcon = origin.icon; return <div className="contact-line"><span>Llegó por</span><strong className="contact-link-origin"><OriginIcon size={12} aria-hidden="true" />Enlace · {origin.label}</strong></div>; })()}{selected.contact.sourceUrl && <div className="contact-line"><span>Página de origen</span><a href={selected.contact.sourceUrl} target="_blank" rel="noreferrer" title={selected.contact.sourceUrl} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 170 }}>{hostnameFromUrl(selected.contact.sourceUrl)}</a></div>}{conversationLead &&<div className="contact-line"><span>Prospecto</span><span style={{ display: 'flex', gap: 6 }}>{conversationLead.convertedDealId ? <><Link className="icon-button small" href="/crm/deals" title="Ver trato"><Handshake size={14} /></Link><Link className="icon-button small" href={conversationLead.departmentId ? `/crm/pipelines?departmentId=${conversationLead.departmentId}` : '/crm/pipelines'} title="Ver Pipelines"><Kanban size={14} /></Link></> : <button className="icon-button small primary" disabled={converting || !conversationLead.departmentId} title={!conversationLead.departmentId ? 'Asigna un departamento antes de convertir' : 'Convertir en trato'} onClick={() => void convertToDeal()}><Handshake size={14} /></button>}</span></div>}<div className="field compact-field"><label>Agente asignado</label><select value={selected.assignedUser?.id || ''} onChange={(e) => void updateAssignment('assignedUserId', e.target.value)}><option value="">Sin asignar</option>{teamUsers.map((user) => <option value={user.id} key={user.id}>{user.name}</option>)}</select></div><div className="field compact-field"><label>Departamento</label><select value={selected.department?.id || ''} onChange={(e) => void updateAssignment('departmentId', e.target.value)}><option value="">Sin departamento</option>{departments.map((department) => <option value={department.id} key={department.id}>{department.name}</option>)}</select></div><div className="field compact-field"><label>Proyecto</label><select value={selected.project?.id || ''} onChange={(e) => void updateAssignment('projectId', e.target.value)}><option value="">Sin definir</option>{projects.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}</select></div></div><div className="contact-section"><div className="card-header" style={{padding:0,marginBottom:10}}><h4 style={{margin:0}}>Notas</h4><button className={`button small notes-save-button ${notesSaved ? 'saved' : ''}`} disabled={notesSaving} onMouseDown={(e) => e.preventDefault()} onClick={() => void saveNotes(notesDraft)}>{notesSaved ? <Check size={13} /> : null}{notesSaving ? 'Guardando...' : notesSaved ? 'Guardado' : 'Guardar'}</button></div><textarea className="notes-textarea" placeholder="Notas internas sobre este cliente..." value={notesDraft} onChange={(e) => setNotesDraft(e.target.value)} onBlur={() => void saveNotes(notesDraft)} /></div><div className="contact-section"><div className="card-header" style={{padding:0,marginBottom:10}}><h4 style={{margin:0}}>Incidencias</h4><button className="button small" onClick={openIncidentModal}><AlertTriangle size={13} />Nueva</button></div>{conversationIncidents.map((incident) => (<div className="incident-row" key={incident.id}><div className="incident-row-copy"><strong>{incident.subject}</strong><span>{incident.department.name}</span></div>{canManageIncident(incident) ? (<select className={`status-select status-select-${incident.status.toLowerCase()}`} value={incident.status} onChange={(e) => void updateIncidentStatus(incident, e.target.value as IncidentStatus)}><option value="PENDING">Pendiente</option><option value="IN_PROGRESS">En proceso</option><option value="RESOLVED">Solucionado</option></select>) : (<span className={`status-pill ${incident.status === 'RESOLVED' ? 'success' : incident.status === 'IN_PROGRESS' ? 'warning' : 'neutral'}`}><span className="status-dot" />{incidentStatusLabels[incident.status]}</span>)}</div>))}{!conversationIncidents.length && <p className="contact-empty-hint">Sin incidencias para este cliente.</p>}</div><div className="contact-section"><div className="card-header" style={{padding:0,marginBottom:10}}><h4 style={{margin:0}}>Citas</h4><button className="button small" onClick={openAppointmentModal}><CalendarDays size={13} />Nueva</button></div>{conversationAppointments.map((appointment) => (<div className="incident-row" key={appointment.id}><div className="incident-row-copy"><strong>{appointment.title}</strong><span>{new Date(appointment.startAt).toLocaleString('es-PE', { dateStyle: 'medium', timeStyle: 'short' })}</span></div><button className="icon-button" onClick={() => void cancelAppointment(appointment)} title="Cancelar cita"><Trash2 size={12} /></button></div>))}{!conversationAppointments.length && <p className="contact-empty-hint">Sin citas agendadas para este cliente.</p>}</div></> : null}
        </aside>
      </section>

      {lightboxUrl && (
        <div className="lightbox-overlay" onClick={() => setLightboxUrl(null)}>
          <button className="icon-button ghost lightbox-close" onClick={() => setLightboxUrl(null)}><X size={20} /></button>
          <img src={lightboxUrl} alt="Imagen ampliada" onClick={(e) => e.stopPropagation()} />
        </div>
      )}

      {(forwardMessageId || bulkForwardOpen) && (
        <div className="lightbox-overlay" onClick={() => { setForwardMessageId(null); setBulkForwardOpen(false); }}>
          <div className="forward-modal" onClick={(e) => e.stopPropagation()}>
            <h3>{bulkForwardOpen ? `Reenviar ${selectedMessageIds.size} mensaje${selectedMessageIds.size === 1 ? '' : 's'} a...` : 'Reenviar a...'}</h3>
            <div className="searchbox"><Search size={16} /><input autoFocus value={forwardSearch} onChange={(e) => setForwardSearch(e.target.value)} placeholder="Buscar conversación..." /></div>
            <div className="forward-list">
              {conversations
                .filter((c) => displayName(c.contact).toLowerCase().includes(forwardSearch.toLowerCase()))
                .map((c) => (
                  <button key={c.id} className="forward-row" onClick={() => void confirmForward(c.id)}>
                    <div className="chat-avatar">{avatarContent(c.contact)}</div>
                    <span>{displayName(c.contact)}</span>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      {shareContactOpen && (
        <div className="lightbox-overlay" onClick={() => setShareContactOpen(false)}>
          <div className="forward-modal" onClick={(e) => e.stopPropagation()}>
            <h3>Compartir contacto...</h3>
            <div className="searchbox"><Search size={16} /><input autoFocus value={shareContactSearch} onChange={(e) => setShareContactSearch(e.target.value)} placeholder="Buscar contacto..." /></div>
            <div className="forward-list">
              {shareContactLoading ? (
                <div className="forward-list-state"><div className="spinner" /></div>
              ) : (() => {
                const shareContactMatches = shareContactResults.filter((c) => !isGroupContact(c.contact));
                return shareContactMatches.length === 0
                  ? <p className="forward-list-state contact-empty-hint">No se encontraron contactos.</p>
                  : shareContactMatches.map((c) => (
                    // Sin telefono no se puede armar la tarjeta de contacto (el backend
                    // tambien lo exige) — antes esto se sacaba de la lista en silencio,
                    // dando la sensacion de que la busqueda no encontraba al contacto
                    // cuando en realidad si lo encontraba, solo que no se podia compartir.
                    <button key={c.id} className="forward-row" disabled={!c.contact.phone} title={c.contact.phone ? undefined : 'Este contacto no tiene un número de teléfono guardado'} onClick={() => c.contact.phone && void sendContactCard(c.contact.id)}>
                      <div className="chat-avatar">{avatarContent(c.contact)}</div>
                      <span>{displayName(c.contact)}{!c.contact.phone && <em className="forward-row-hint"> · sin teléfono</em>}</span>
                    </button>
                  ));
              })()}
            </div>
          </div>
        </div>
      )}

      {newChatModal && (
        <div className="modal-backdrop" onClick={closeNewChatModal}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close" onClick={closeNewChatModal} title="Cerrar"><X size={16} /></button>
            <div className="modal-header"><h2>Nuevo chat</h2><p>Escríbele primero a un número que todavía no te ha contactado.</p></div>
            <div className="modal-body">
              {newChatError && <div className="error-box">{newChatError}</div>}
              <div className="form-grid">
                <div className="field">
                  <label>Línea de WhatsApp</label>
                  <select value={newChatInstanceId} onChange={(e) => setNewChatInstanceId(e.target.value)}>
                    {newChatInstances.length === 0 && <option value="">No hay líneas conectadas</option>}
                    {newChatInstances.map((instance) => <option value={instance.id} key={instance.id}>{instance.name}</option>)}
                  </select>
                </div>
                <div className="field">
                  <label>Número de WhatsApp</label>
                  <div className="phone-input">
                    <select value={newChatCountry} onChange={(e) => setNewChatCountry(e.target.value)} aria-label="País">
                      {PHONE_COUNTRIES.map((country) => <option value={country.iso} key={country.iso}>{country.name} +{country.dial}</option>)}
                      <option value={OTHER_COUNTRY}>Otro país</option>
                    </select>
                    {newChatCountry === OTHER_COUNTRY && <input className="phone-input-dial" value={newChatDial} onChange={(e) => setNewChatDial(e.target.value.replace(/\D/g, ''))} placeholder="+ código" inputMode="numeric" aria-label="Código de país" />}
                    <input value={newChatPhone} onChange={(e) => changeNewChatPhone(e.target.value)} placeholder={newChatCountry === 'PE' ? 'Ej: 987654321' : 'Número'} inputMode="tel" aria-label="Número" />
                  </div>
                </div>
                <div className="field">
                  <label>Nombre (opcional)</label>
                  <input value={newChatName} onChange={(e) => setNewChatName(e.target.value)} placeholder="Ej: Alexander" />
                </div>
                <div className="field">
                  <label>Primer mensaje</label>
                  <textarea value={newChatText} onChange={(e) => setNewChatText(e.target.value)} placeholder="Escribe el mensaje..." rows={4} />
                </div>
              </div>
            </div>
            <div className="modal-actions">
              <button className="button" onClick={closeNewChatModal}>Cancelar</button>
              <button className="button primary" disabled={newChatSaving || newChatInstances.length === 0} onClick={() => void submitNewChat()}>{newChatSaving ? 'Enviando...' : 'Iniciar conversación'}</button>
            </div>
          </div>
        </div>
      )}

      {aiPromptModal && (
        <div className="modal-backdrop" onClick={() => setAiPromptModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close" onClick={() => setAiPromptModal(false)} title="Cerrar"><X size={16} /></button>
            <div className="modal-header"><h2>Configuración del agente IA</h2><p>Aplica a toda la empresa. Se usa cuando actives "IA activa" en una conversación.</p></div>
            <div className="modal-body">
              <div className="field">
                <label>Instrucciones del sistema</label>
                <textarea value={aiPromptDraft} onChange={(e) => setAiPromptDraft(e.target.value)} placeholder="Ej: Eres el asistente de ventas de Brain Tech. Responde en español, sé breve y ofrece agendar una llamada si el cliente muestra interés real... (vacío = comportamiento por defecto)" rows={5} />
              </div>
              <div className="field">
                <label>Base de conocimiento</label>
                <p className="contact-empty-hint" style={{ margin: '0 0 8px' }}>El agente usa estas entradas como referencia para responder con precisión (horarios, precios, políticas...).</p>
                <div className="knowledge-list">
                  {knowledgeEntries.map((entry) => (
                    <div className="knowledge-row" key={entry.id}>
                      <div className="knowledge-row-copy"><strong>{entry.title}</strong><span>{entry.content}</span></div>
                      <button className="icon-button" onClick={() => void deleteKnowledgeEntry(entry.id)} title="Eliminar"><Trash2 size={14} /></button>
                    </div>
                  ))}
                  {!knowledgeEntries.length && <p className="contact-empty-hint">Aún no hay entradas.</p>}
                </div>
                <div className="knowledge-add">
                  <input value={newKnowledgeTitle} onChange={(e) => setNewKnowledgeTitle(e.target.value)} placeholder="Título (ej: Horario de atención)" />
                  <textarea value={newKnowledgeContent} onChange={(e) => setNewKnowledgeContent(e.target.value)} placeholder="Contenido..." rows={2} />
                  <button className="button small" disabled={knowledgeSaving || !newKnowledgeTitle.trim() || !newKnowledgeContent.trim()} onClick={() => void addKnowledgeEntry()}><Plus size={13} />Agregar</button>
                </div>
              </div>
            </div>
            <div className="modal-actions">
              <button className="button" onClick={() => setAiPromptModal(false)}>Cancelar</button>
              <button className="button primary" disabled={aiPromptSaving} onClick={() => void saveAiPrompt()}>{aiPromptSaving ? 'Guardando...' : 'Guardar'}</button>
            </div>
          </div>
        </div>
      )}

      {incidentModal && selected && (
        <div className="modal-backdrop" onClick={closeIncidentModal}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close" onClick={closeIncidentModal} title="Cerrar"><X size={16} /></button>
            <div className="modal-header"><h2>Reportar incidencia</h2><p>Cliente: {displayName(selected.contact)}. Se asignará al área que la debe resolver.</p></div>

            {incidentSent ? (
              <div className="modal-body">
                <div className="empty-state"><div><strong>Incidencia creada</strong>El área asignada podrá darle seguimiento desde Equipo y agentes.</div></div>
              </div>
            ) : (
              <div className="modal-body">
                {incidentError && <div className="error-box">{incidentError}</div>}
                <div className="feedback-type-tabs">
                  {INCIDENT_TYPES.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button key={item.id} className={`feedback-type-tab ${incidentType === item.id ? 'active' : ''}`} onClick={() => setIncidentType(item.id)}>
                        <Icon size={14} />{item.label}
                      </button>
                    );
                  })}
                </div>
                <div className="form-grid">
                  <div className="field">
                    <label>Asunto</label>
                    <input value={incidentSubject} onChange={(e) => setIncidentSubject(e.target.value)} placeholder="Ej: No se genera el comprobante" />
                  </div>
                  <div className="field">
                    <label>Detalle</label>
                    <textarea value={incidentMessage} onChange={(e) => setIncidentMessage(e.target.value)} placeholder="Cuenta qué reportó el cliente..." rows={4} />
                  </div>
                  <div className="field">
                    <label>Asignar al área</label>
                    <select value={incidentDepartmentId} onChange={(e) => setIncidentDepartmentId(e.target.value)}>
                      <option value="">Selecciona un área</option>
                      {departments.map((department) => <option value={department.id} key={department.id}>{department.name}</option>)}
                    </select>
                  </div>
                </div>
              </div>
            )}

            <div className="modal-actions">
              {incidentSent ? (
                <button className="button primary" onClick={closeIncidentModal}>Cerrar</button>
              ) : (
                <>
                  <button className="button" onClick={closeIncidentModal}>Cancelar</button>
                  <button className="button primary" disabled={incidentSaving} onClick={() => void submitIncident()}>{incidentSaving ? 'Enviando...' : 'Crear incidencia'}</button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
      {appointmentModal && selected && (
        <div className="modal-backdrop" onClick={closeAppointmentModal}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close" onClick={closeAppointmentModal} title="Cerrar"><X size={16} /></button>
            <div className="modal-header"><h2>Agendar cita</h2><p>Cliente: {displayName(selected.contact)}. Se creará en Google Calendar si el calendario está conectado.</p></div>
            <div className="modal-body">
              {appointmentError && <div className="error-box">{appointmentError}</div>}
              <div className="form-grid">
                <div className="field">
                  <label>Título</label>
                  <input value={appointmentTitle} onChange={(e) => setAppointmentTitle(e.target.value)} placeholder="Ej: Llamada de seguimiento" />
                </div>
                <div className="field">
                  <label>Inicio</label>
                  <input type="datetime-local" value={appointmentStart} onChange={(e) => onAppointmentStartChange(e.target.value)} />
                </div>
                <div className="field">
                  <label>Fin</label>
                  <input type="datetime-local" value={appointmentEnd} onChange={(e) => setAppointmentEnd(e.target.value)} />
                </div>
                <div className="field">
                  <label>Lugar (opcional)</label>
                  <input value={appointmentLocation} onChange={(e) => setAppointmentLocation(e.target.value)} placeholder="Ej: Oficina, videollamada, etc." />
                </div>
                <div className="field">
                  <label>Detalle (opcional)</label>
                  <textarea value={appointmentDescription} onChange={(e) => setAppointmentDescription(e.target.value)} placeholder="Notas sobre la cita..." rows={3} />
                </div>
              </div>
            </div>
            <div className="modal-actions">
              <button className="button" onClick={closeAppointmentModal}>Cancelar</button>
              <button className="button primary" disabled={appointmentSaving} onClick={() => void submitAppointment()}>{appointmentSaving ? 'Agendando...' : 'Agendar cita'}</button>
            </div>
          </div>
        </div>
      )}
    </AppShell>
    {quickMenuOpen && quickMenuPos && typeof document !== 'undefined' && createPortal(
      <div ref={quickMenuRef} className="chat-quick-menu" style={{ position: 'fixed', top: quickMenuPos.top, left: quickMenuPos.left, right: 'auto' }}>
        <button className={quickFilter === 'groups' ? 'active' : ''} onClick={() => { setQuickFilter('groups'); setQuickMenuOpen(false); }}><Users size={14} />Grupos{groupTabCount > 0 && <span className="chat-quick-menu-count">{groupTabCount}</span>}</button>
        <button className={quickFilter === 'ai' ? 'active' : ''} onClick={() => { setQuickFilter('ai'); setQuickMenuOpen(false); }}><Bot size={14} />Con IA activa{aiTabCount > 0 && <span className="chat-quick-menu-count">{aiTabCount}</span>}</button>
        {companyTags.length > 0 && <div className="chat-quick-menu-divider" />}
        {companyTags.map((tag) => (
          <button key={tag.id} className={quickFilter === `tag:${tag.id}` ? 'active' : ''} onClick={() => { setQuickFilter(`tag:${tag.id}`); setQuickMenuOpen(false); }}>
            <span className="tag-dot" style={{ background: tag.color }} />{tag.name}
          </button>
        ))}
      </div>,
      document.body,
    )}
    {chatHeaderMenuOpen && chatHeaderMenuPos && selected && typeof document !== 'undefined' && createPortal(
      <div ref={chatHeaderMenuRef} className="chat-quick-menu" style={{ position: 'fixed', top: chatHeaderMenuPos.top, left: chatHeaderMenuPos.left, right: 'auto' }}>
        {!selected.assignedUser && <button onClick={() => { setChatHeaderMenuOpen(false); void take(); }}><UserRoundCheck size={14} />Tomar conversación</button>}
        {isAdmin && <button onClick={() => { setChatHeaderMenuOpen(false); void openAiPromptModal(); }}><Settings size={14} />Configurar IA</button>}
        <button onClick={() => { setChatHeaderMenuOpen(false); openIncidentModal(); }}><AlertTriangle size={14} />Reportar incidencia</button>
        <button onClick={() => { setChatHeaderMenuOpen(false); openAppointmentModal(); }}><CalendarDays size={14} />Agendar cita</button>
        {selected.contact.phone
          ? <a href={`tel:${selected.contact.phone}`} onClick={() => setChatHeaderMenuOpen(false)}><Phone size={14} />Llamar</a>
          : <button disabled><Phone size={14} />Sin número para llamar</button>}
      </div>,
      document.body,
    )}
    {showComposerMenu && composerMenuPos && typeof document !== 'undefined' && createPortal(
      <div ref={composerMenuRef} className="chat-quick-menu" style={{ position: 'fixed', top: composerMenuPos.top, left: composerMenuPos.left, right: 'auto', transform: 'translateY(-100%) translateY(-10px)' }}>
        <button onClick={() => { setShowComposerMenu(false); pickFile(); }}><Paperclip size={14} />Adjuntar archivo</button>
        <button onClick={() => { setShowComposerMenu(false); setShowEmoji(true); }}><Smile size={14} />Emojis</button>
        <button onClick={() => { setShowComposerMenu(false); setShowStickerTray(true); }}><StickerIcon size={14} />Stickers</button>
        <button onClick={() => { setShowComposerMenu(false); setShareContactSearch(''); setShareContactOpen(true); }}><Phone size={14} />Compartir contacto</button>
        <button onClick={() => { setShowComposerMenu(false); setShowQuickReplyTray(true); }}><Zap size={14} />Respuestas rápidas</button>
      </div>,
      document.body,
    )}
    {showEmoji && emojiPos && typeof document !== 'undefined' && createPortal(
      <div ref={emojiPopoverRef} className="emoji-popover" style={{ top: emojiPos.top, left: emojiPos.left }}>
        <EmojiPicker theme={theme === 'dark' ? EmojiTheme.DARK : EmojiTheme.LIGHT} onEmojiClick={insertEmoji} emojiData={emojiDataEs} />
      </div>,
      document.body,
    )}
    {showStickerTray && stickerTrayPos && typeof document !== 'undefined' && createPortal(
      <div ref={stickerTrayRef} className="sticker-tray" style={{ top: stickerTrayPos.top, left: stickerTrayPos.left }}>
        <div className="sticker-tray-grid">
          <button className="sticker-tray-add" onClick={() => stickerFileInputRef.current?.click()} disabled={stickerUploading} title="Subir sticker nuevo">
            {stickerUploading ? '...' : <Plus size={20} />}
          </button>
          {stickers.map((sticker) => (
            <div className="sticker-tray-item" key={sticker.id}>
              <button onClick={() => void sendStickerFromTray(sticker.id)}><img src={stickerFileUrl(sticker.id)} alt="Sticker" /></button>
              <button className="sticker-tray-delete" onClick={() => void deleteStickerItem(sticker.id)} title="Eliminar sticker"><Trash2 size={11} /></button>
            </div>
          ))}
        </div>
        {!stickers.length && <p className="contact-empty-hint">Sube tu primer sticker con el botón "+".</p>}
      </div>,
      document.body,
    )}
    {showQuickReplyTray && quickReplyTrayPos && typeof document !== 'undefined' && createPortal(
      <div ref={quickReplyTrayRef} className="quick-reply-tray" style={{ top: quickReplyTrayPos.top, left: quickReplyTrayPos.left }}>
        <input className="quick-reply-tray-search" value={qrTraySearch} onChange={(e) => setQrTraySearch(e.target.value)} placeholder="Buscar por atajo, título o texto…" />
        <div className="quick-reply-tray-list">
          {quickReplies.filter((qr) => !qrTraySearch.trim() || normalizeText(`${qr.shortcut} ${qr.title} ${qr.content || ''}`).includes(normalizeText(qrTraySearch.trim()))).map((qr) => (
            <div className="quick-reply-tray-item" key={qr.id}>
              <button className="quick-reply-tray-body" onClick={() => void sendQuickReplyFromTray(qr)} disabled={qrSendingId === qr.id}>
                <span className="quick-reply-tray-shortcut">/{qr.shortcut}{!qr.active && ' · inactiva'}{qrSendingId === qr.id && ' · cargando…'}{qr.department && <span className="quick-reply-tray-dept">{qr.department.name}</span>}</span>
                <strong>{qr.title}</strong>
                <span className="quick-reply-tray-preview">{qr.content || qr.fileName}</span>
                <QuickReplyThumbs qr={qr} />
              </button>
              {canManageQuickReplies && (
                <div className="quick-reply-tray-actions">
                  <button onClick={() => startEditQuickReply(qr)} title="Editar"><Pencil size={12} /></button>
                  <button onClick={() => void deleteQuickReply(qr)} title="Eliminar"><Trash2 size={12} /></button>
                </div>
              )}
            </div>
          ))}
          {!quickReplies.length && <p className="contact-empty-hint">Aún no hay respuestas rápidas.</p>}
          {!!quickReplies.length && !!qrTraySearch.trim() && !quickReplies.some((qr) => normalizeText(`${qr.shortcut} ${qr.title} ${qr.content || ''}`).includes(normalizeText(qrTraySearch.trim()))) && <p className="contact-empty-hint">Sin resultados.</p>}
        </div>
        {canManageQuickReplies && (
          <div className="quick-reply-tray-form" ref={qrFormRef}>
            <input value={qrShortcutDraft} onChange={(e) => setQrShortcutDraft(e.target.value)} placeholder="atajo (ej: saludo)" />
            <input value={qrTitleDraft} onChange={(e) => setQrTitleDraft(e.target.value)} placeholder="Título" />
            <textarea value={qrContentDraft} onChange={(e) => setQrContentDraft(e.target.value)} placeholder="Mensaje (opcional si adjuntas un archivo)..." rows={2} />
            <div className="quick-reply-vars">
              {QUICK_REPLY_VARIABLES.map((variable) => (
                <button key={variable} type="button" onClick={() => setQrContentDraft((current) => `${current}${current && !current.endsWith(' ') ? ' ' : ''}${variable}`)} title="Se reemplaza al usar la respuesta">{variable}</button>
              ))}
            </div>
            <select value={qrDepartmentDraft} onChange={(e) => setQrDepartmentDraft(e.target.value)} title="Quién puede verla">
              <option value="">Todos los departamentos</option>
              {departments.map((department) => <option key={department.id} value={department.id}>Solo {department.name}</option>)}
            </select>
            <input
              ref={qrFileInputRef}
              type="file"
              hidden
              accept="image/*,video/*,application/pdf,.doc,.docx,.xls,.xlsx"
              multiple
              onChange={(e) => { const files = Array.from(e.target.files || []); e.target.value = ''; if (files.length) void uploadQuickReplyMedia(files); }}
            />
            {qrFilesDraft.map((item, index) => {
              const previewSrc = item.previewUrl || (editingQuickReplyId && item.savedIndex !== undefined ? quickReplyFileUrl(editingQuickReplyId, item.savedIndex) : undefined);
              const isImage = item.mimeType.startsWith('image/');
              const isVideo = item.mimeType.startsWith('video/');
              return (
                <div className="quick-reply-tray-form-media" key={`${item.mediaUrl}-${index}`}>
                  {previewSrc && isImage && <img src={previewSrc} alt="" />}
                  {previewSrc && isVideo && <video src={previewSrc} muted />}
                  <span className="quick-reply-tray-form-media-name">{(!previewSrc || (!isImage && !isVideo)) && <FileText size={12} />} {index + 1}. {item.fileName}</span>
                  {qrFilesDraft.length > 1 && <button onClick={() => moveQuickReplyMedia(index, -1)} disabled={index === 0} title="Subir"><ChevronUp size={12} /></button>}
                  {qrFilesDraft.length > 1 && <button onClick={() => moveQuickReplyMedia(index, 1)} disabled={index === qrFilesDraft.length - 1} title="Bajar"><ChevronDown size={12} /></button>}
                  <button className="quick-reply-tray-form-media-remove" onClick={() => removeQuickReplyMedia(index)} title="Quitar archivo"><X size={12} /></button>
                </div>
              );
            })}
            {qrFilesDraft.length < MAX_PENDING_FILES && (
              <button className="quick-reply-tray-attach" onClick={() => qrFileInputRef.current?.click()} disabled={qrMediaUploading}>
                <Paperclip size={13} /> {qrMediaUploading ? 'Subiendo…' : qrFilesDraft.length ? 'Agregar otro archivo' : 'Adjuntar imagen, video, PDF o archivo'}
              </button>
            )}
            <div className="quick-reply-tray-form-actions">
              {editingQuickReplyId && <button onClick={resetQuickReplyForm} disabled={qrSaving}>Cancelar</button>}
              <button onClick={() => void saveQuickReply()} disabled={qrSaving || qrMediaUploading || !qrShortcutDraft.trim() || !qrTitleDraft.trim() || (!qrContentDraft.trim() && !qrFilesDraft.length)}>{editingQuickReplyId ? 'Actualizar' : 'Guardar'}</button>
            </div>
          </div>
        )}
      </div>,
      document.body,
    )}
    {openMessageMenuId && messageMenuPos && typeof document !== 'undefined' && createPortal(
      (() => {
        const message = messages.find((m) => m.id === openMessageMenuId);
        if (!message) return null;
        const hasText = !!(message.body || message.caption);
        return (
          <div ref={messageMenuRef} className="message-actions-menu" style={{ top: messageMenuPos.top, left: messageMenuPos.left }}>
            <button onClick={() => startReply(message)}><Reply size={14} />Responder</button>
            <button disabled={!hasText} onClick={() => void copyMessageText(message)}><Copy size={14} />Copiar</button>
            <button onClick={() => openForward(message.id)}><Forward size={14} />Reenviar</button>
            <button onClick={() => void toggleFlag(message, 'pinned')}><Pin size={14} />{message.pinned ? 'Desfijar' : 'Fijar'}</button>
            <button onClick={() => void toggleFlag(message, 'starred')}><Star size={14} />{message.starred ? 'Quitar destacado' : 'Destacar'}</button>
            <button disabled={!hasText} onClick={() => addToNote(message)}><StickyNote size={14} />Añadir texto a la nota</button>
            <button onClick={() => enterSelectMode(message.id)}><CheckSquare size={14} />Seleccionar</button>
            {message.direction === 'OUTBOUND' && !message.deleted && ['SENT', 'DELIVERED', 'READ'].includes(message.status) && <button className="danger" onClick={() => void deleteMessageForEveryone(message)}><Trash2 size={14} />Eliminar</button>}
          </div>
        );
      })(),
      document.body,
    )}
    {reactionMessageId && reactionPos && typeof document !== 'undefined' && createPortal(
      (() => {
        const message = messages.find((m) => m.id === reactionMessageId);
        if (!message) return null;
        return (
          <div ref={reactionMenuRef} className={`reaction-picker ${reactionMoreOpen ? 'expanded' : ''}`} style={{ top: reactionPos.top, left: reactionPos.left }}>
            {reactionMoreOpen ? (
              <EmojiPicker theme={theme === 'dark' ? EmojiTheme.DARK : EmojiTheme.LIGHT} onEmojiClick={(data) => void sendReaction(message, data.emoji)} emojiData={emojiDataEs} />
            ) : (
              <>
                {QUICK_REACTIONS.map((emoji) => (
                  <button key={emoji} className="reaction-picker-emoji" onClick={() => void sendReaction(message, emoji)}>{emoji}</button>
                ))}
                <button className="reaction-picker-more" onClick={() => setReactionMoreOpen(true)} title="Más emojis">+</button>
              </>
            )}
          </div>
        );
      })(),
      document.body,
    )}
    </>
  );
}
