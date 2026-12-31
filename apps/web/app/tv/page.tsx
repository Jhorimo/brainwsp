'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { io } from 'socket.io-client';
import { AlertTriangle, Maximize, Mic, PhoneIncoming, PhoneMissed, PhoneOff, Settings, Volume2, VolumeX, X } from 'lucide-react';
import { apiFetch, getStoredUser, getToken, mediaUrl, pinSessionToWindow, SOCKET_URL } from '@/lib/api';
import { clearTvDevice, pollTvDevice, requestTvCode, TvDeviceGone, tvDeviceFetch, tvDevicePost, tvDeviceToken, tvImageUrl, tvMediaUrl, tvVideoUrl } from '@/lib/tv-device';
import {
  bucketOf, clockLabel, displayName, hourlyLocal, initials, inQuietHours, maskPhone, previewText, toneFor, waitLabel,
  TV_TONE_LABELS, TV_VIEW_LABELS, type Bucket, type TvBoard, type TvSettings, type TvSong, type TvMusicJump, type TvTone, type TvView, type TvWaiting, type TvChatPreview, durationLabel, agentRows, featuredMedia } from '@/lib/tv';
import { playTvTone, playTvToneMedia, unlockTvAudio } from '@/lib/tv-sound';
import { loadYouTubeApi, youtubeId, youtubeInfo, youtubeThumb, YT_ENDED, YT_PLAYING, type YtPlayer } from '@/lib/tv-music';
import './tv.css';

// Tablero para el televisor de la oficina. Vive fuera del AppShell y de <Protected> a
// propósito: en un televisor nadie mueve el mouse, y el cierre de sesión por inactividad lo
// apagaría a los 20 minutos. Se dibuja sobre un lienzo fijo de 1920×1080 que se escala a la
// pantalla, para que se vea igual en cualquier televisor.
const STAGE_W = 1920;
const EMPTY_SONGS: TvSong[] = [];
const DEFAULT_MUSIC: TvSettings['music'] = { enabled: false, volume: 0.4, intro: true, items: [] };
// La canción que empieza se muestra en grande este tiempo y luego baja al encabezado.
const MUSIC_INTRO_MS = 8000;
const MASTER_KEY = 'brainwsp.tv.volume';
const STAGE_H = 1080;
const REFRESH_MS = 30_000;
const FEED_MS = 4000;
// Cómo entró esta pantalla: con un usuario del panel, como televisor conectado con código,
// o todavía sin nada (muestra el código para conectarlo).
type Mode = 'user' | 'device' | 'pair';
const ARRIVAL_FRESH_MS = 12_000;
const ROTATION_PAUSE_MS = 90_000;
const ALL_VIEWS: TvView[] = ['espera', 'agentes', 'llamadas', 'resumen'];

type Arrival = { key: string; convId: string; name: string; sub: string; avatarUrl: string | null; type: string; text: string; at: number; count: number };
type AudioState = { name: string; line: string; current: number; duration: number; queued: number };
type QueuedAudio = { id: string; name: string; line: string };
type TvPhoto = { kind: 'image' | 'video'; id: string; name: string; sub: string; avatarUrl: string | null; caption: string };

type RealtimeEvent = {
  message: { id: string; direction: string; type: string; body?: string | null; caption?: string | null; fileName?: string | null; mediaUrl?: string | null };
  conversation: {
    id: string; archived?: boolean; instanceId?: string; departmentId?: string | null;
    instance?: { id: string; name: string } | null;
    contact?: { name?: string | null; pushName?: string | null; phone?: string | null; waId?: string; avatarUrl?: string | null } | null;
  };
};

const BUCKETS: Array<{ key: Bucket; title: string }> = [
  { key: 'urgente', title: 'Urgente' },
  { key: 'esperando', title: 'Esperando' },
  { key: 'reciente', title: 'Recién llegados' },
];
const LINE_STATUS: Record<string, { label: string; tone: 'ok' | 'warn' | 'bad' }> = {
  CONNECTED: { label: 'Conectada', tone: 'ok' },
  CONNECTING: { label: 'Conectando', tone: 'warn' },
  RECONNECTING: { label: 'Reconectando', tone: 'warn' },
  QR_PENDING: { label: 'Falta escanear el QR', tone: 'bad' },
  DISCONNECTED: { label: 'Desconectada', tone: 'bad' },
  LOGGED_OUT: { label: 'Sesión cerrada', tone: 'bad' },
  ERROR: { label: 'Con error', tone: 'bad' },
};
const ROLE_LABELS: Record<string, string> = { OWNER: 'Propietario', ADMIN: 'Administrador', SUPERVISOR: 'Supervisor', AGENT: 'Agente', NONE: 'Chats sin agente', AUTO: 'Asistente y automatizaciones' };
const ORIGIN_LABELS: Record<string, string> = { panel: 'panel', phone: 'teléfono', auto: 'automático' };
const WAVE = Array.from({ length: 48 }, (_, i) => ({ h: Math.round(62 * (0.3 + 0.7 * Math.abs(Math.sin(i * 1.7) + Math.cos(i * 0.6)) / 2)), d: (i % 7) * 0.08 }));

function Avatar({ name, src, size }: { name: string; src?: string | null; size: number }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  const style = { width: size, height: size, fontSize: Math.round(size * 0.37) };
  if (src && !broken) return <img className="tv-avatar" style={style} src={src} alt="" onError={() => setBroken(true)} />;
  return <div className="tv-avatar" style={{ ...style, background: toneFor(name) }} aria-hidden="true">{initials(name)}</div>;
}

const PREVIEW_OPEN_MS = 350;
const PREVIEW_CLOSE_MS = 180;
// Dos mensajes del mismo chat cuentan como «seguidos» si no pasan más de 3 minutos entre ellos.
const STREAK_MS = 3 * 60_000;
const PREVIEW_CACHE_MS = 20_000;

function ChatPreview({ data, closing, maskPhone: mask }: { data: TvChatPreview | null; closing: boolean; maskPhone: boolean }) {
  const media = data ? featuredMedia(data.messages) : null;
  const name = data ? displayName(data.name, data.phone, mask) : '';
  return (
    <div className={`tv-preview-veil${closing ? ' tv-preview-out' : ''}`} aria-hidden="true">
      <div className="tv-preview">
        {!data && <div className="tv-preview-loading">Cargando…</div>}
        {data && (
          <>
            <header>
              <Avatar name={name} src={data.avatarUrl} size={64} />
              <div><strong>{name}</strong><span>{data.line} · {data.agent || 'Sin asignar'}</span></div>
            </header>
            {media && (
              <div className="tv-preview-media">
                {media.type === 'VIDEO'
                  ? <video src={mediaUrl(media.id)} autoPlay muted loop playsInline />
                  : <img src={mediaUrl(media.id)} alt="" />}
              </div>
            )}
            <div className="tv-preview-thread">
              {data.messages.slice(media ? -3 : -6).map((message) => (
                <div className={`tv-bubble tv-bubble-${message.direction === 'INBOUND' ? 'in' : 'out'}`} key={message.id}>
                  <p>{previewText(message.type, message.text, false)}</p>
                  <span>{message.direction === 'INBOUND' ? '' : `${message.by || 'Teléfono'} · `}{new Date(message.at).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' })}</span>
                </div>
              ))}
            </div>
            <footer>Haz clic en la tarjeta para abrir el chat en el panel</footer>
          </>
        )}
      </div>
    </div>
  );
}

function Kpi({ label, value, unit, tone }: { label: string; value: string | number; unit?: string; tone?: 'brand' | 'bad' | 'ok' }) {
  return (
    <div className="tv-kpi">
      <div className="tv-kpi-label">{label}</div>
      <div className={`tv-kpi-value${tone ? ` tv-${tone}` : ''}`}>{value}{unit && <span>{unit}</span>}</div>
    </div>
  );
}

export default function TvPage() {
  const router = useRouter();
  const [board, setBoard] = useState<TvBoard | null>(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const [view, setView] = useState<TvView>('espera');
  const [scale, setScale] = useState(1);
  const [soundOn, setSoundOn] = useState(false);
  const [arrival, setArrival] = useState<Arrival | null>(null);
  const [audio, setAudio] = useState<AudioState | null>(null);
  const [audioNote, setAudioNote] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [canConfigure, setCanConfigure] = useState(false);
  const [photo, setPhoto] = useState<(TvPhoto & { seconds: number; closing: boolean }) | null>(null);
  const photoQueueRef = useRef<TvPhoto[]>([]);
  const photoTimerRef = useRef<number | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const streakRef = useRef({ convId: '', count: 0, at: 0 });
  const [track, setTrack] = useState<TvSong | null>(null);
  const [musicBig, setMusicBig] = useState(false);
  const [toneDuck, setToneDuck] = useState(false);
  // Volumen general de esta pantalla (se guarda en este navegador): multiplica avisos,
  // audios, videos y música, para subir o bajar todo desde el propio televisor.
  const [master, setMaster] = useState(1);
  const masterRef = useRef(1);
  const musicNowRef = useRef(0);
  const toneDuckTimerRef = useRef<number | null>(null);
  const [miniAt, setMiniAt] = useState({ left: 1200, top: 24 });
  const songsRef = useRef<TvSong[]>(EMPTY_SONGS);
  const musicLevelRef = useRef(40);
  const musicIntroRef = useRef(true);
  const musicPlayerRef = useRef<YtPlayer | null>(null);
  const musicHostRef = useRef<HTMLDivElement | null>(null);
  const musicSlotRef = useRef<HTMLSpanElement | null>(null);
  const musicIndexRef = useRef(0);
  const musicIdRef = useRef('');
  const musicErrorsRef = useRef(0);
  const musicWatchRef = useRef<number | null>(null);
  const musicRetryRef = useRef<number | null>(null);
  const songFailedRef = useRef<(code?: number) => void>(() => {});
  const applyJumpRef = useRef<(jump?: TvMusicJump | null) => void>(() => {});
  const jumpSeenRef = useRef<number | null>(null);
  const jumpPendingRef = useRef('');
  const reportedRef = useRef('');
  const attemptFailedRef = useRef(false);
  const [mode, setMode] = useState<Mode | null>(null);
  const modeRef = useRef<Mode | null>(null);
  modeRef.current = mode;

  const settingsRef = useRef<TvSettings | null>(null);
  const soundOnRef = useRef(false);
  const waitingIdsRef = useRef(new Set<string>());
  const audioQueueRef = useRef<QueuedAudio[]>([]);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const rotationPausedUntilRef = useRef(0);
  const refreshTimerRef = useRef<number | null>(null);

  // Vista previa al pasar el cursor por un chat. Es para quien mira el tablero desde su
  // computadora; en el televisor nadie tiene ratón. No recibe el cursor (se cierra al salir
  // de la tarjeta), así que el clic en la tarjeta es lo que abre el chat en el panel.
  const [preview, setPreview] = useState<{ id: string; data: TvChatPreview | null; closing: boolean } | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewCacheRef = useRef(new Map<string, { at: number; data: TvChatPreview }>());
  const hoverChat = (id: string) => ({
    onMouseEnter: () => {
      if (modeRef.current !== 'user' || settingsRef.current?.privacy.hideText) return;
      rotationPausedUntilRef.current = Date.now() + ROTATION_PAUSE_MS;
      if (previewTimerRef.current) window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = window.setTimeout(() => {
        const cached = previewCacheRef.current.get(id);
        const hit = cached && Date.now() - cached.at < PREVIEW_CACHE_MS ? cached.data : null;
        setPreview({ id, data: hit, closing: false });
        if (hit) return;
        apiFetch<TvChatPreview>(`/dashboard/tv/chat/${id}`)
          .then((data) => {
            previewCacheRef.current.set(id, { at: Date.now(), data });
            setPreview((current) => (current && current.id === id && !current.closing ? { ...current, data } : current));
          })
          .catch(() => setPreview((current) => (current?.id === id ? null : current)));
      }, PREVIEW_OPEN_MS);
    },
    onMouseLeave: () => {
      if (previewTimerRef.current) window.clearTimeout(previewTimerRef.current);
      setPreview((current) => (current ? { ...current, closing: true } : current));
      previewTimerRef.current = window.setTimeout(() => setPreview(null), PREVIEW_CLOSE_MS);
    },
    onClick: () => { if (modeRef.current === 'user') window.open(`/conversations?id=${id}`, '_blank', 'noopener'); },
  });
  useEffect(() => () => { if (previewTimerRef.current) window.clearTimeout(previewTimerRef.current); }, []);

  const settings = board?.settings ?? null;
  settingsRef.current = settings;
  soundOnRef.current = soundOn;
  masterRef.current = master;
  useEffect(() => {
    const saved = Number(window.localStorage.getItem(MASTER_KEY));
    if (window.localStorage.getItem(MASTER_KEY) !== null && saved >= 0 && saved <= 1) setMaster(saved);
  }, []);
  const changeMaster = (value: number) => {
    setMaster(value);
    try { window.localStorage.setItem(MASTER_KEY, String(value)); } catch { /* sin almacenamiento: vale solo hasta recargar */ }
    const base = settingsRef.current?.sound.volume ?? 0.7;
    if (audioElRef.current) audioElRef.current.volume = base * value;
    if (videoElRef.current) videoElRef.current.volume = base * value;
  };

  const load = useCallback(async () => {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const path = `/dashboard/tv?from=${encodeURIComponent(midnight.toISOString())}`;
    const asDevice = modeRef.current === 'device';
    // En cada carga: si la copia de esta ventana venció, toma la sesión vigente del panel.
    if (!asDevice) pinSessionToWindow();
    try {
      const data = asDevice ? await tvDeviceFetch<TvBoard>(path) : await apiFetch<TvBoard>(path);
      waitingIdsRef.current = new Set(data.waiting.map((item) => item.id));
      setBoard(data);
      applyJumpRef.current(data.musicJump);
      setError('');
    } catch (err) {
      // Televisor desconectado desde el panel (o vencido): vuelve a mostrar un código.
      if (asDevice && err instanceof TvDeviceGone) { clearTvDevice(); setBoard(null); setMode('pair'); return; }
      if (!asDevice && !getToken()) { router.replace('/login'); return; }
      setError(err instanceof Error ? err.message : 'No se pudo cargar el tablero');
    }
  }, [router]);

  // Varios eventos seguidos (una ráfaga de mensajes) piden una sola recarga.
  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = window.setTimeout(() => { refreshTimerRef.current = null; void load(); }, 1500);
  }, [load]);

  // Los audios suenan de a uno, en el orden en que llegaron.
  const pumpAudio = useCallback(() => {
    if (audioElRef.current) return;
    const next = audioQueueRef.current.shift();
    if (!next) { setAudio(null); return; }
    const current = settingsRef.current;
    const maxSeconds = current?.audio.maxSeconds ?? 60;
    let tries = 0;
    const start = () => {
      const el = new Audio(modeRef.current === 'device' ? tvMediaUrl(next.id) : mediaUrl(next.id));
      let finished = false;
      audioElRef.current = el;
      el.preload = 'auto';
      el.volume = (current?.sound.volume ?? 0.7) * masterRef.current;
      const done = (note?: string) => {
        if (finished) return;
        finished = true;
        el.pause();
        el.removeAttribute('src');
        audioElRef.current = null;
        if (note) setAudioNote(note);
        setAudio(null);
        window.setTimeout(pumpAudio, 600);
      };
      el.onloadedmetadata = () => {
        if (Number.isFinite(el.duration) && el.duration > maxSeconds) done(`El audio de ${next.name} dura ${clockLabel(el.duration)}: pasa del límite y no se reproduce.`);
      };
      el.ontimeupdate = () => {
        if (finished) return;
        if (el.currentTime >= maxSeconds) { done(); return; }
        setAudio({ name: next.name, line: next.line, current: el.currentTime, duration: Number.isFinite(el.duration) ? el.duration : 0, queued: audioQueueRef.current.length });
      };
      el.onended = () => done();
      el.onerror = () => {
        if (finished) return;
        tries += 1;
        // El archivo puede tardar un instante en quedar disponible: se reintenta antes de rendirse.
        if (tries < 3) { finished = true; audioElRef.current = null; window.setTimeout(start, 2500); return; }
        done(`No se pudo reproducir el audio de ${next.name}.`);
      };
      // La voz manda: si hay un video abierto, sigue en silencio.
      if (videoElRef.current) videoElRef.current.muted = true;
      setAudioNote('');
      setAudio({ name: next.name, line: next.line, current: 0, duration: 0, queued: audioQueueRef.current.length });
      // Deja terminar el tono de aviso antes de que empiece la voz.
      window.setTimeout(() => { if (!finished) el.play().catch(() => done('El navegador bloqueó el audio. Pulsa «Activar sonido».')); }, 900);
      // Si a los 15 s no avanzó (formato que este navegador no reproduce, o red caída), se
      // salta: un audio trabado no debe dejar en cola a los que vienen detrás.
      window.setTimeout(() => { if (!finished && el.currentTime === 0) done(`No se pudo reproducir el audio de ${next.name}.`); }, 15_000);
    };
    start();
  }, []);

  // Las fotos que llegan se muestran solas en grande unos segundos, de a una: en un televisor
  // nadie va a pasar el cursor para abrirlas.
  const pumpPhoto = useCallback(() => {
    if (photoTimerRef.current) return;
    const next = photoQueueRef.current.shift();
    if (!next) return;
    // Una foto se queda los segundos configurados. Un video se cierra al terminar; aquí solo
    // va el tope (duración máxima) y, en la barra, 0 hasta conocer cuánto dura.
    const video = next.kind === 'video';
    const limit = video ? settingsRef.current?.videos?.maxSeconds ?? 30 : settingsRef.current?.images?.seconds ?? 5;
    setPhoto({ ...next, seconds: video ? 0 : limit, closing: false });
    rotationPausedUntilRef.current = Math.max(rotationPausedUntilRef.current, Date.now() + limit * 1000 + 2000);
    photoTimerRef.current = window.setTimeout(() => {
      setPhoto((current) => (current ? { ...current, closing: true } : current));
      photoTimerRef.current = window.setTimeout(() => { photoTimerRef.current = null; setPhoto(null); pumpPhoto(); }, PREVIEW_CLOSE_MS);
    }, limit * 1000);
  }, []);
  const skipPhoto = useCallback(() => {
    if (photoTimerRef.current) window.clearTimeout(photoTimerRef.current);
    photoTimerRef.current = null;
    setPhoto(null);
    pumpPhoto();
  }, [pumpPhoto]);

  // Video abierto: arranca solo, con sonido si el tablero lo tiene activo y no hay un audio
  // de cliente sonando. Si el navegador no deja sonar, se reproduce en silencio; si a los
  // 12 s no avanzó (formato que este navegador no reproduce), se salta.
  const videoId = photo?.kind === 'video' ? photo.id : '';
  useEffect(() => {
    const el = videoElRef.current;
    if (!videoId || !el) return;
    const maxSeconds = settingsRef.current?.videos?.maxSeconds ?? 30;
    el.volume = (settingsRef.current?.sound.volume ?? 0.7) * masterRef.current;
    el.muted = !soundOnRef.current || Boolean(audioElRef.current);
    const play = el.play();
    if (play) play.catch(() => { el.muted = true; const again = el.play(); if (again) again.catch(() => {}); });
    const onMeta = () => {
      if (!Number.isFinite(el.duration)) return;
      const seconds = Math.max(1, Math.min(el.duration, maxSeconds));
      setPhoto((current) => (current && current.id === videoId && !current.seconds ? { ...current, seconds } : current));
    };
    el.addEventListener('loadedmetadata', onMeta);
    const watchdog = window.setTimeout(() => { if (el.currentTime === 0) skipPhoto(); }, 12_000);
    return () => { window.clearTimeout(watchdog); el.removeEventListener('loadedmetadata', onMeta); el.pause(); };
  }, [videoId, skipPhoto]);

  const handleMessage = useCallback((event: RealtimeEvent) => {
    scheduleRefresh();
    const current = settingsRef.current;
    const { message, conversation } = event;
    if (!current || message.direction !== 'INBOUND' || message.type === 'CALL' || conversation.archived) return;
    const contact = conversation.contact;
    if (contact?.waId?.endsWith('@g.us') && !current.includeGroups) return;
    const instanceId = conversation.instance?.id ?? conversation.instanceId;
    if (current.instanceIds.length && (!instanceId || !current.instanceIds.includes(instanceId))) return;
    if (current.departmentIds.length && (!conversation.departmentId || !current.departmentIds.includes(conversation.departmentId))) return;

    const name = displayName(contact?.name || contact?.pushName, contact?.phone, current.privacy.maskPhone);
    const line = conversation.instance?.name || '';
    const phone = contact?.phone ? (current.privacy.maskPhone ? maskPhone(contact.phone) : `+${contact.phone.replace(/\D/g, '')}`) : '';
    const alreadyWaiting = waitingIdsRef.current.has(conversation.id);
    waitingIdsRef.current.add(conversation.id);
    // Mensajes seguidos del mismo chat: el aviso lleva la cuenta para que se note que el
    // cliente está escribiendo varios.
    const streak = streakRef.current;
    const count = streak.convId === conversation.id && Date.now() - streak.at < STREAK_MS ? streak.count + 1 : 1;
    streakRef.current = { convId: conversation.id, count, at: Date.now() };
    setArrival({
      count, key: message.id, convId: conversation.id, name, avatarUrl: contact?.avatarUrl ?? null, type: message.type, at: Date.now(),
      sub: [phone && phone !== name ? phone : '', line].filter(Boolean).join(' · '),
      text: previewText(message.type, message.body || message.caption || message.fileName, current.privacy.hideText),
    });
    const showImage = message.type === 'IMAGE' && current.images?.autoShow !== false;
    const showVideo = message.type === 'VIDEO' && current.videos?.autoShow !== false;
    if ((showImage || showVideo) && message.mediaUrl && !current.privacy.hideText) {
      if (photoQueueRef.current.length < 8) photoQueueRef.current.push({ kind: showVideo ? 'video' : 'image', id: message.id, name, sub: line, avatarUrl: contact?.avatarUrl ?? null, caption: message.caption || '' });
      pumpPhoto();
    }
    if (!soundOnRef.current) return;
    if (current.sound.enabled && (current.sound.onEvery === 'message' || !alreadyWaiting)) {
      playTvTone(current.sound.tone, (audioElRef.current ? current.sound.volume * 0.3 : current.sound.volume) * masterRef.current);
      // La música baja un momento para que el aviso se oiga limpio.
      setToneDuck(true);
      if (toneDuckTimerRef.current) window.clearTimeout(toneDuckTimerRef.current);
      toneDuckTimerRef.current = window.setTimeout(() => setToneDuck(false), 2200);
    }
    if (message.type === 'AUDIO' && message.mediaUrl && current.audio.autoplay && !inQuietHours(new Date(), current.audio.quietFrom, current.audio.quietTo)) {
      audioQueueRef.current.push({ id: message.id, name, line });
      pumpAudio();
    }
  }, [pumpAudio, pumpPhoto, scheduleRefresh]);

  // Sin sesión de usuario no se manda al login: un televisor no tiene teclado cómodo, así que
  // muestra un código para que lo conecten desde el panel.
  useEffect(() => {
    pinSessionToWindow();
    setMode(getToken() ? 'user' : tvDeviceToken() ? 'device' : 'pair');
  }, []);

  useEffect(() => {
    if (mode !== 'user' && mode !== 'device') return;
    const role = mode === 'user' ? getStoredUser<{ role?: string }>().role : undefined;
    setCanConfigure(role === 'OWNER' || role === 'ADMIN');
    void load();
    const poll = window.setInterval(() => void load(), REFRESH_MS);
    const tick = window.setInterval(() => setNow(Date.now()), 5000);
    let stopLive = () => {};
    if (mode === 'user') {
      const socket = io(SOCKET_URL, { auth: { token: getToken() } });
      socket.on('message.created', handleMessage);
      socket.on('message.updated', scheduleRefresh);
      socket.on('conversation.updated', scheduleRefresh);
      socket.on('instance.updated', scheduleRefresh);
      socket.on('connect', () => void load());
      stopLive = () => socket.disconnect();
    } else {
      // El televisor no abre el canal en vivo del panel: pregunta qué entró desde la última vez.
      let cursor = '';
      let busy = false;
      const feed = window.setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          const first = cursor === '';
          const data = await tvDeviceFetch<{ now: string; events: RealtimeEvent[]; musicJump?: TvMusicJump | null }>(`/dashboard/tv/feed${first ? '' : `?after=${encodeURIComponent(cursor)}`}`);
          cursor = data.now;
          applyJumpRef.current(data.musicJump);
          // La primera respuesta solo fija el punto de partida: no se anuncia lo que ya estaba.
          if (!first) data.events.forEach(handleMessage);
        } catch (err) {
          if (err instanceof TvDeviceGone) void load();
        } finally {
          busy = false;
        }
      }, FEED_MS);
      stopLive = () => window.clearInterval(feed);
    }
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
      stopLive();
      audioElRef.current?.pause();
      audioElRef.current = null;
      audioQueueRef.current = [];
    };
  }, [mode, handleMessage, load, router, scheduleRefresh]);

  useEffect(() => {
    const fit = () => setScale(Math.min(window.innerWidth / STAGE_W, window.innerHeight / STAGE_H));
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  // Evita que el televisor (o la laptop conectada) apague la pantalla.
  useEffect(() => {
    type Lock = { release: () => Promise<void> };
    let lock: Lock | null = null;
    const request = () => {
      const api = (navigator as unknown as { wakeLock?: { request: (type: 'screen') => Promise<Lock> } }).wakeLock;
      if (document.visibilityState === 'visible') api?.request('screen').then((value) => { lock = value; }).catch(() => {});
    };
    request();
    document.addEventListener('visibilitychange', request);
    return () => { document.removeEventListener('visibilitychange', request); void lock?.release().catch(() => {}); };
  }, []);

  const rotationViews = settings?.rotation.views?.length ? settings.rotation.views : ALL_VIEWS;
  const rotationKey = `${settings?.rotation.enabled}|${settings?.rotation.seconds}|${rotationViews.join(',')}`;
  useEffect(() => {
    const current = settingsRef.current;
    if (!current?.rotation.enabled || settingsOpen) return;
    const views = current.rotation.views.length ? current.rotation.views : ALL_VIEWS;
    const timer = window.setInterval(() => {
      if (Date.now() < rotationPausedUntilRef.current) return;
      setView((active) => views[(views.indexOf(active) + 1) % views.length]);
    }, current.rotation.seconds * 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rotationKey, settingsOpen]);

  const pickView = (next: TvView) => { rotationPausedUntilRef.current = Date.now() + ROTATION_PAUSE_MS; setView(next); };

  // Televisor recién abierto: pregunta si activar sonido y pantalla completa. El navegador
  // exige una pulsación para dejar sonar algo, así que no puede hacerse solo al cargar.
  const [askStart, setAskStart] = useState(false);
  useEffect(() => { if (mode === 'device') setAskStart(true); }, [mode]);
  const acceptStart = useCallback(() => {
    setAskStart(false);
    void unlockTvAudio().then((ok) => {
      if (!ok) return;
      setSoundOn(true);
      const sound = settingsRef.current?.sound;
      if (sound) playTvTone(sound.tone, sound.volume * masterRef.current);
    });
    if (!document.fullscreenElement) void document.documentElement.requestFullscreen?.().catch(() => undefined);
  }, []);
  const startVisible = askStart && board !== null;

  // Prueba de sonido (se abre con /tv?prueba=sonido): compara en el propio televisor las dos
  // formas de sonar el aviso, con y sin bajar la música, para ubicar qué suena mal.
  const [soundTest, setSoundTest] = useState(false);
  useEffect(() => { setSoundTest(new URLSearchParams(window.location.search).get('prueba') === 'sonido'); }, []);
  const testTone = (media: boolean, duckMusic: boolean) => {
    const sound = settingsRef.current?.sound;
    if (!sound) return;
    if (media) playTvToneMedia(sound.tone, sound.volume * masterRef.current);
    else playTvTone(sound.tone, sound.volume * masterRef.current);
    if (!duckMusic) return;
    setToneDuck(true);
    if (toneDuckTimerRef.current) window.clearTimeout(toneDuckTimerRef.current);
    toneDuckTimerRef.current = window.setTimeout(() => setToneDuck(false), 2200);
  };

  const toggleSound = async () => {
    if (soundOn) {
      setSoundOn(false);
      audioQueueRef.current = [];
      audioElRef.current?.pause();
      audioElRef.current = null;
      setAudio(null);
      return;
    }
    const ok = await unlockTvAudio();
    setSoundOn(ok);
    if (ok && settings) playTvTone(settings.sound.tone, settings.sound.volume * master);
    if (!ok) setAudioNote('Este navegador no permitió activar el sonido.');
  };

  // ── Música de fondo (YouTube) ──────────────────────────────────────────────────────────
  // Suena solo donde el sonido está activo. La lista se repite sin fin; un video que no se
  // puede reproducir (el dueño lo bloqueó, o se borró) se salta.
  const music = settings?.music;
  const songs = music?.items ?? EMPTY_SONGS;
  const songsKey = songs.map((song) => song.id).join(',');
  const musicActive = Boolean(music?.enabled && songs.length && soundOn && (mode === 'user' || mode === 'device'));
  // El aviso y la voz de un cliente (audio o video) mandan: la música baja mientras suenan.
  // Con la voz baja más que con el tono corto del aviso.
  const duck = audio || photo?.kind === 'video' ? 0.2 : toneDuck ? 0.4 : 1;
  const musicLevel = Math.round((music?.volume ?? 0.4) * 100 * master * duck);
  songsRef.current = songs;
  musicLevelRef.current = musicLevel;
  musicIntroRef.current = music?.intro !== false;

  const playSong = useCallback((index: number) => {
    const list = songsRef.current;
    const player = musicPlayerRef.current;
    if (!list.length || !player) return;
    const at = ((index % list.length) + list.length) % list.length;
    const song = list[at];
    const repeated = musicIdRef.current === song.id;
    musicIndexRef.current = at;
    musicIdRef.current = song.id;
    reportedRef.current = '';
    attemptFailedRef.current = false;
    setTrack({ id: song.id, title: song.title });
    // Una sola canción en bucle no se anuncia en grande cada vez que vuelve a empezar.
    if (!repeated && musicIntroRef.current) setMusicBig(true);
    player.loadVideoById(song.id);
    musicNowRef.current = musicLevelRef.current;
    player.setVolume(musicLevelRef.current);
    if (musicWatchRef.current) window.clearTimeout(musicWatchRef.current);
    // Si en un minuto no arrancó (margen para un anuncio de YouTube), cuenta como fallo.
    musicWatchRef.current = window.setTimeout(() => songFailedRef.current(0), 60_000);
  }, []);
  // El tablero le cuenta al servidor qué suena y qué no pudo reproducir, para verlo en Ajustes.
  const reportMusic = (body: { id: string | null } | { failed: string; code: number }) => {
    if (modeRef.current === 'device') tvDevicePost('/dashboard/tv/music/now', body);
    else void apiFetch('/dashboard/tv/music/now', { method: 'POST', body: JSON.stringify(body) }).catch(() => {});
  };
  songFailedRef.current = (code = 0) => {
    // YouTube avisa el mismo error más de una vez: cada intento cuenta un solo fallo.
    if (attemptFailedRef.current) return;
    attemptFailedRef.current = true;
    if (musicIdRef.current) reportMusic({ failed: musicIdRef.current, code });
    if (musicWatchRef.current) window.clearTimeout(musicWatchRef.current);
    if (musicRetryRef.current) window.clearTimeout(musicRetryRef.current);
    musicErrorsRef.current += 1;
    const next = musicIndexRef.current + 1;
    if (musicErrorsRef.current >= songsRef.current.length) {
      // Falló la lista entera (sin internet, o todos bloqueados): se quita de pantalla y se
      // vuelve a intentar más tarde en vez de girar sin parar.
      musicErrorsRef.current = 0;
      musicIdRef.current = '';
      setTrack(null);
      setMusicBig(false);
      musicRetryRef.current = window.setTimeout(() => playSong(next), 5 * 60_000);
      return;
    }
    musicRetryRef.current = window.setTimeout(() => playSong(next), 1500);
  };

  useEffect(() => {
    const host = musicHostRef.current;
    if (!musicActive || !host) return;
    let cancelled = false;
    let created: YtPlayer | null = null;
    musicErrorsRef.current = 0;
    void loadYouTubeApi().then((YT) => {
      if (cancelled || !songsRef.current.length) return;
      const el = document.createElement('div');
      host.appendChild(el);
      const start = Math.min(musicIndexRef.current, songsRef.current.length - 1);
      const player: YtPlayer = new YT.Player(el, {
        width: '100%', height: '100%', videoId: songsRef.current[start].id,
        playerVars: { autoplay: 0, controls: 0, disablekb: 1, fs: 0, rel: 0, playsinline: 1, iv_load_policy: 3, origin: window.location.origin },
        events: {
          onReady: () => { if (cancelled) return; musicPlayerRef.current = player; playSong(start); },
          onStateChange: (event) => {
            if (cancelled) return;
            if (event.data === YT_PLAYING) {
              if (musicWatchRef.current) window.clearTimeout(musicWatchRef.current);
              musicErrorsRef.current = 0;
              // Cada video nuevo arranca con el volumen que toca ahora, no con uno anterior.
              player.setVolume(Math.round(musicNowRef.current));
              if (musicIdRef.current && reportedRef.current !== musicIdRef.current) { reportedRef.current = musicIdRef.current; reportMusic({ id: musicIdRef.current }); }
              const data = player.getVideoData ? player.getVideoData() : undefined;
              const title = data && data.title ? data.title : '';
              if (title) setTrack((current) => (current && !current.title ? { ...current, title } : current));
            }
            if (event.data === YT_ENDED) playSong(musicIndexRef.current + 1);
          },
          onError: (event) => { if (!cancelled) songFailedRef.current(typeof event.data === 'number' ? event.data : 0); },
        },
      });
      created = player;
    }).catch(() => {});
    return () => {
      cancelled = true;
      if (musicWatchRef.current) window.clearTimeout(musicWatchRef.current);
      if (musicRetryRef.current) window.clearTimeout(musicRetryRef.current);
      musicPlayerRef.current = null;
      musicIdRef.current = '';
      if (reportedRef.current) { reportedRef.current = ''; reportMusic({ id: null }); }
      try { if (created) created.destroy(); } catch { /* el reproductor ya no estaba */ }
      host.innerHTML = '';
      setTrack(null);
      setMusicBig(false);
    };
  }, [musicActive, playSong]);

  // «Reproducir esta ahora» pedido desde Ajustes. Lo primero que llega solo fija el punto de
  // partida (no se repite un salto viejo al abrir el tablero).
  applyJumpRef.current = (jump) => {
    const at = jump ? jump.at : 0;
    if (jumpSeenRef.current === null) { jumpSeenRef.current = at; return; }
    if (!jump || at <= jumpSeenRef.current) return;
    jumpSeenRef.current = at;
    const index = songsRef.current.findIndex((song) => song.id === jump.id);
    // Canción recién guardada que este tablero aún no tiene: se pide la lista y se salta al llegar.
    if (index < 0) { jumpPendingRef.current = jump.id; void load(); return; }
    if (!musicPlayerRef.current) return;
    musicIdRef.current = '';
    musicErrorsRef.current = 0;
    playSong(index);
  };

  // La lista cambió mientras sonaba: si la canción actual sigue en ella no se corta.
  useEffect(() => {
    if (!musicPlayerRef.current) return;
    const wanted = jumpPendingRef.current ? songsRef.current.findIndex((song) => song.id === jumpPendingRef.current) : -1;
    if (wanted >= 0) { jumpPendingRef.current = ''; musicIdRef.current = ''; musicErrorsRef.current = 0; playSong(wanted); return; }
    const at = songsRef.current.findIndex((song) => song.id === musicIdRef.current);
    if (at >= 0) musicIndexRef.current = at;
    else playSong(musicIndexRef.current);
  }, [songsKey, playSong]);

  // El volumen de la música nunca salta: baja en un tercio de segundo y vuelve a subir
  // despacio (2 s), para que al terminar un aviso no «pegue» de golpe.
  useEffect(() => {
    const from = musicNowRef.current;
    if (from === musicLevel) return;
    const total = musicLevel < from ? 300 : 2000;
    const started = Date.now();
    const timer = window.setInterval(() => {
      const part = Math.min(1, (Date.now() - started) / total);
      musicNowRef.current = from + (musicLevel - from) * part;
      if (musicPlayerRef.current) musicPlayerRef.current.setVolume(Math.round(musicNowRef.current));
      if (part >= 1) window.clearInterval(timer);
    }, 50);
    return () => window.clearInterval(timer);
  }, [musicLevel]);

  const trackId = track?.id;
  useEffect(() => {
    if (!musicBig) return;
    const timer = window.setTimeout(() => setMusicBig(false), MUSIC_INTRO_MS);
    return () => window.clearTimeout(timer);
  }, [musicBig, trackId]);

  // Dónde queda el video en pequeño: sobre su hueco del encabezado. Se mide en cada pintado
  // porque el hueco se mueve con el título, las pestañas y el tamaño de la pantalla.
  useEffect(() => {
    const slot = musicSlotRef.current;
    const stage = slot ? slot.closest('.tv-stage') : null;
    if (!slot || !stage) return;
    const a = slot.getBoundingClientRect();
    const b = stage.getBoundingClientRect();
    const k = b.width / STAGE_W || 1;
    const left = Math.round((a.left - b.left) / k);
    const top = Math.round((a.top - b.top) / k);
    setMiniAt((current) => (current.left === left && current.top === top ? current : { left, top }));
  });

  const columns = useMemo(() => {
    const out: Record<Bucket, TvWaiting[]> = { urgente: [], esperando: [], reciente: [] };
    if (!board) return out;
    for (const item of board.waiting) out[bucketOf(new Date(item.since).getTime(), now, board.settings.warnMinutes, board.settings.urgentMinutes)].push(item);
    // El orden de cada columna lo decide el servidor (ver TvController.board).
    return out;
  }, [board, now]);

  const clock = new Date(now).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', hour12: false });
  const stageStyle = { transform: `translate(-50%, -50%) scale(${scale})` };

  if (mode === 'pair') return <Pairing stageStyle={stageStyle} onApproved={() => setMode('device')} />;

  if (!board || !settings) {
    return (
      <div className="tv-root" data-theme="light">
        <div className="tv-stage tv-loading" style={stageStyle}>
          {error ? <><AlertTriangle size={64} aria-hidden="true" /><p>{error}</p><button type="button" className="tv-button" onClick={() => void load()}>Reintentar</button></> : <p>Cargando el tablero…</p>}
        </div>
      </div>
    );
  }

  const longest = board.kpis.longestSince ? waitLabel(now - new Date(board.kpis.longestSince).getTime()) : '—';
  const [longestValue, ...longestUnit] = longest.split(' ');
  const topAttended = Math.max(1, ...board.agents.map((agent) => agent.attended));
  const [replyValue, ...replyUnit] = durationLabel(board.kpis.firstReplySeconds).split(' ');
  const tableAgents = agentRows(board.agents, 7);
  const people = board.agents.filter((agent) => agent.role !== 'NONE' && agent.role !== 'AUTO');
  const fresh = arrival ? now - arrival.at < ARRIVAL_FRESH_MS : false;
  const hours = hourlyLocal(board.hourly, new Date(now), 20);
  const peak = Math.max(1, ...hours.map((row) => Math.max(row.inbound, row.outbound)));
  const audioPercent = audio && audio.duration > 0 ? Math.min(100, (audio.current / audio.duration) * 100) : 0;

  return (
    <div className="tv-root" data-theme={settings.theme}>
      <div className="tv-stage" style={stageStyle}>
        <header className="tv-header">
          <svg aria-hidden="true" width="50" height="50" viewBox="0 0 40 40"><rect width="40" height="40" rx="12" fill="#3c86ff" /><path d="M11 13h18a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H19l-6 5v-5h-2a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3z" fill="#fff" /></svg>
          <div className="tv-title">{settings.title || board.companyName}</div>
          <nav className="tv-tabs" aria-label="Vistas del tablero">
            {ALL_VIEWS.map((item) => (
              <button key={item} type="button" aria-pressed={view === item} onClick={() => pickView(item)}>{TV_VIEW_LABELS[item]}</button>
            ))}
          </nav>
          {track && (
            <div className="tv-music-slot">
              <span className="tv-music-thumb" ref={musicSlotRef} />
              <span className="tv-eq" aria-hidden="true"><i /><i /><i /><i /><i /></span>
              <span className="tv-music-name"><span>{track.title || 'Música'}</span></span>
            </div>
          )}
          <div className="tv-header-right">
            {soundOn ? (
              <div className="tv-volume">
                <button type="button" aria-label="Silenciar el tablero" title="Silenciar el tablero" onClick={() => void toggleSound()}>
                  {master > 0 ? <Volume2 size={24} aria-hidden="true" /> : <VolumeX size={24} aria-hidden="true" />}
                </button>
                <input type="range" aria-label="Volumen general de esta pantalla" min={0} max={1} step={0.05} value={master} onChange={(event) => changeMaster(Number(event.target.value))} />
                <b>{Math.round(master * 100)} %</b>
              </div>
            ) : (
              <button type="button" className="tv-sound tv-sound-off" onClick={() => void toggleSound()}>
                <VolumeX size={24} aria-hidden="true" />
                Activar sonido
              </button>
            )}
            {canConfigure && <button type="button" className="tv-icon" aria-label="Ajustes del tablero" title="Ajustes del tablero" onClick={() => setSettingsOpen(true)}><Settings size={24} /></button>}
            <button type="button" className="tv-icon" aria-label="Pantalla completa" title="Pantalla completa" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen().catch(() => {}); }}><Maximize size={24} /></button>
            <div className="tv-clock">{clock}</div>
          </div>
        </header>

        {soundTest && soundOn && (
          <div className="tv-test">
            <b>Prueba de sonido</b>
            <button type="button" onClick={() => testTone(false, false)}>1 · Aviso actual</button>
            <button type="button" onClick={() => testTone(true, false)}>2 · Aviso nuevo</button>
            <button type="button" onClick={() => testTone(false, true)}>3 · Actual y baja la música</button>
            <button type="button" onClick={() => testTone(true, true)}>4 · Nuevo y baja la música</button>
          </div>
        )}
        {error && <div className="tv-error" role="status"><AlertTriangle size={20} aria-hidden="true" /> Sin conexión con el servidor; se muestran los últimos datos. {error}</div>}

        <section className="tv-kpis">
          <Kpi label="Sin contestar" value={board.kpis.waiting} tone="brand" />
          <Kpi label="Espera más larga" value={longestValue} unit={longestUnit.join(' ')} tone={columns.urgente.length ? 'bad' : undefined} />
          <Kpi label="En atención ahora" value={board.kpis.attending} tone="ok" />
          <Kpi label="Sin asignar" value={board.kpis.unassigned} />
          <Kpi label="Atendidos hoy" value={board.kpis.attendedToday} />
          <Kpi label="Llamadas perdidas hoy" value={board.calls.missed} unit={`de ${board.calls.total}`} />
        </section>

        <section className="tv-body">
          {view === 'espera' && (
            <div className="tv-espera">
              {BUCKETS.map((bucket) => (
                <div className="tv-column" key={bucket.key}>
                  <div className="tv-column-head">
                    <span className={`tv-swatch tv-swatch-${bucket.key}`} aria-hidden="true" />
                    <strong>{bucket.title}</strong>
                    <span>{bucket.key === 'urgente' ? `más de ${settings.urgentMinutes} min` : bucket.key === 'esperando' ? `${settings.warnMinutes} a ${settings.urgentMinutes} min` : `menos de ${settings.warnMinutes} min`}</span>
                    <b>{Math.max(columns[bucket.key].length, board.waitingCounts?.[bucket.key] ?? 0)}</b>
                  </div>
                  {columns[bucket.key].slice(0, 3).map((item) => {
                    const name = displayName(item.name, item.phone, settings.privacy.maskPhone);
                    return (
                      <article className={`tv-card tv-hoverable${arrival?.convId === item.id && fresh ? ' tv-card-new' : ''}`} key={item.id} {...hoverChat(item.id)}>
                        <div className="tv-card-top">
                          <Avatar name={name} src={item.avatarUrl} size={54} />
                          <div className="tv-card-who"><strong>{name}</strong><span>{previewText(item.type, item.text, settings.privacy.hideText)}</span></div>
                        </div>
                        <div className="tv-card-foot">
                          <span>{item.line} · <b>{item.agent || 'Sin asignar'}</b></span>
                          <span className={`tv-wait tv-wait-${bucket.key}`}>{waitLabel(now - new Date(item.since).getTime())}</span>
                        </div>
                      </article>
                    );
                  })}
                  {columns[bucket.key].length === 0 && <div className="tv-empty">Nadie aquí</div>}
                  {Math.max(columns[bucket.key].length, board.waitingCounts?.[bucket.key] ?? 0) > 3 && <div className="tv-more">y {Math.max(columns[bucket.key].length, board.waitingCounts?.[bucket.key] ?? 0) - 3} más</div>}
                </div>
              ))}
              <aside className="tv-panel tv-agents-mini">
                <h2>En atención ahora <b>{board.kpis.attending}</b></h2>
                {board.attending.slice(0, 5).map((item) => {
                  const name = displayName(item.name, item.phone, settings.privacy.maskPhone);
                  return (
                    <div className="tv-agent-row tv-hoverable" key={item.id} {...hoverChat(item.id)}>
                      <Avatar name={name} src={item.avatarUrl} size={52} />
                      <div className="tv-agent-name"><strong>{name}</strong><span>{item.agent || item.line} · {ORIGIN_LABELS[item.origin]}</span></div>
                      <div className="tv-agent-num"><span>hace</span><strong>{waitLabel(now - new Date(item.at).getTime()).replace('ahora', '0 min')}</strong></div>
                    </div>
                  );
                })}
                {board.attending.length === 0 && <div className="tv-empty">Nadie respondiendo en este momento</div>}
                {board.kpis.attending > 5 && <div className="tv-more">y {board.kpis.attending - 5} más</div>}
              </aside>
            </div>
          )}

          {view === 'agentes' && (
            <div className="tv-panel tv-agents-full">
              <div className="tv-table-head"><span>Agente</span><span>Chats respondidos hoy</span><span>Panel</span><span>Teléfono</span><span>En atención</span><span>Nuevos</span><span>Esperando</span></div>
              {tableAgents.map((agent) => (
                <div className="tv-table-row" key={agent.id}>
                  <div className="tv-table-who"><Avatar name={agent.name} size={48} /><div><strong>{agent.name}</strong><span>{ROLE_LABELS[agent.role] || agent.role}</span></div></div>
                  <div className="tv-table-bar"><div className="tv-bar"><div style={{ width: `${(agent.attended / topAttended) * 100}%` }} /></div><strong>{agent.attended}</strong></div>
                  <strong className="tv-dim">{agent.fromPanel}</strong>
                  <strong className="tv-dim">{agent.fromPhone}</strong>
                  <strong className={agent.attending ? 'tv-ok' : ''}>{agent.attending}</strong>
                  <strong>{agent.newChats}</strong>
                  <strong className={agent.waiting ? 'tv-bad' : ''}>{agent.waiting}</strong>
                </div>
              ))}
              <p className="tv-footnote">Lo contestado desde el teléfono se cuenta a quien tiene el chat asignado. «Nuevos» son los chats abiertos hoy.{people.length > tableAgents.filter((agent) => agent.role !== 'NONE' && agent.role !== 'AUTO').length ? ` Se muestran los ${tableAgents.length} con más actividad de ${people.length} agentes.` : ''}</p>
            </div>
          )}

          {view === 'llamadas' && (
            <div className="tv-llamadas">
              <div className="tv-panel">
                <h2>Llamadas recibidas hoy</h2>
                <div className="tv-calls">
                  <div><PhoneIncoming size={34} aria-hidden="true" /><strong>{board.calls.answered}</strong><span>Contestadas</span></div>
                  <div className="tv-bad"><PhoneMissed size={34} aria-hidden="true" /><strong>{board.calls.missed}</strong><span>Perdidas</span></div>
                  <div><PhoneOff size={34} aria-hidden="true" /><strong>{board.calls.declined}</strong><span>Rechazadas</span></div>
                </div>
                <p className="tv-footnote">{board.calls.total === 0 ? 'Hoy todavía no entró ninguna llamada.' : `${Math.round((board.calls.answered / board.calls.total) * 100)} % de las ${board.calls.total} llamadas de hoy se contestó.`}</p>
              </div>
              <div className="tv-panel">
                <h2>Líneas</h2>
                {board.lines.slice(0, 7).map((line) => {
                  const status = LINE_STATUS[line.status] || { label: line.status, tone: 'warn' as const };
                  return <div className="tv-line" key={line.id}><strong>{line.name}</strong><span className={`tv-status tv-status-${status.tone}`}><i aria-hidden="true" />{status.label}</span></div>;
                })}
                {board.lines.length === 0 && <div className="tv-empty">Sin líneas activas</div>}
              </div>
            </div>
          )}

          {view === 'resumen' && (
            <div className="tv-resumen">
              <div className="tv-resumen-tiles">
                <Kpi label="Mensajes de clientes" value={board.kpis.inboundToday} />
                <Kpi label="Mensajes enviados" value={board.kpis.outboundToday} />
                <Kpi label="Chats nuevos hoy" value={board.kpis.newChatsToday} />
                <Kpi label="Clientes respondidos" value={board.kpis.answeredOfAsked} unit={`de ${board.kpis.askedToday}`} tone="ok" />
                <Kpi label="Primera respuesta (típica)" value={replyValue} unit={replyUnit.join(' ')} />
                <Kpi label={`Pendientes de más de ${settings.windowHours} h`} value={board.kpis.backlog} />
              </div>
              <figure className="tv-panel tv-chart">
                <figcaption><h2>Mensajes por hora</h2><span className="tv-legend"><i className="tv-serie-in" aria-hidden="true" />De clientes<i className="tv-serie-out" aria-hidden="true" />Enviados</span></figcaption>
                <div className="tv-plot" aria-hidden="true">
                  <div className="tv-grid"><span>{peak}</span><span>{Math.round(peak / 2)}</span><span>0</span></div>
                  <div className="tv-bars">
                    {hours.map((row) => (
                      <div className="tv-hour" key={row.hour} title={`${row.hour}:00 · ${row.inbound} de clientes, ${row.outbound} enviados`}>
                        <div className="tv-pair">
                          <div className="tv-serie-in" style={{ height: `${(row.inbound / peak) * 100}%` }} />
                          <div className="tv-serie-out" style={{ height: `${(row.outbound / peak) * 100}%` }} />
                        </div>
                        <span>{row.hour} h</span>
                      </div>
                    ))}
                  </div>
                </div>
                <table className="sr-only">
                  <caption>Mensajes por hora de hoy</caption>
                  <thead><tr><th>Hora</th><th>De clientes</th><th>Enviados</th></tr></thead>
                  <tbody>{hours.map((row) => <tr key={row.hour}><td>{row.hour}:00</td><td>{row.inbound}</td><td>{row.outbound}</td></tr>)}</tbody>
                </table>
              </figure>
            </div>
          )}
        </section>

        {preview && <ChatPreview data={preview.data} closing={preview.closing} maskPhone={settings.privacy.maskPhone} />}
        {photo && (
          <div className={`tv-preview-veil tv-photo-veil${photo.closing ? ' tv-preview-out' : ''}`}>
            <div className="tv-preview tv-photo">
              <header>
                <Avatar name={photo.name} src={photo.avatarUrl} size={72} />
                <div><strong>{photo.name}</strong><span>{photo.kind === 'video' ? 'Envió un video' : 'Envió una foto'}{photo.sub ? ` · ${photo.sub}` : ''}</span></div>
              </header>
              <div className="tv-photo-frame">
                {photo.kind === 'video'
                  ? <video ref={videoElRef} key={photo.id} src={mode === 'device' ? tvVideoUrl(photo.id) : mediaUrl(photo.id)} playsInline preload="auto" onEnded={skipPhoto} onError={skipPhoto} />
                  : <img src={mode === 'device' ? tvImageUrl(photo.id) : mediaUrl(photo.id)} alt="" onError={skipPhoto} />}
              </div>
              {photo.caption && <p className="tv-photo-caption">{photo.caption}</p>}
              <div className="tv-photo-timer" aria-hidden="true">{photo.seconds > 0 && <div style={{ animationDuration: `${photo.seconds}s` }} />}</div>
            </div>
          </div>
        )}
        <div className={`tv-music-veil${track && musicBig ? ' tv-music-on' : ''}`} aria-hidden="true" />
        <div className={`tv-music-card${track && musicBig ? ' tv-music-on' : ''}`} aria-hidden={!musicBig}>
          <div className="tv-eyebrow"><span className="tv-eq" aria-hidden="true"><i /><i /><i /><i /><i /></span> Sonando ahora</div>
          <strong>{track?.title || 'Música'}</strong>
        </div>
        <div ref={musicHostRef} className={`tv-music-player${track ? '' : ' tv-music-hidden'}${track && musicBig ? ' tv-music-big' : ''}`} style={track && musicBig ? undefined : { left: miniAt.left, top: miniAt.top }} />
        {startVisible && (
          <div className="tv-start" role="dialog" aria-modal="true" aria-label="Activar sonido y pantalla completa">
            <div className="tv-start-card">
              <h2>¿Activar sonido y pantalla completa?</h2>
              <p>Sonará un aviso con cada mensaje nuevo y se escucharán los audios de los clientes.</p>
              <div className="tv-start-actions">
                <button type="button" className="tv-button tv-button-soft" onClick={() => setAskStart(false)}>Sin sonido</button>
                <button type="button" className="tv-button" autoFocus onClick={acceptStart}>Aceptar</button>
              </div>
            </div>
          </div>
        )}

        <footer className="tv-strip">
          {arrival ? (
            <div className={`tv-arrival${fresh ? ' tv-arrival-fresh' : ''}`} key={arrival.key} role="status">
              <div className={`tv-arrival-avatar${fresh ? ' tv-pulse' : ''}`}>
                <Avatar name={arrival.name} src={arrival.avatarUrl} size={110} />
                {arrival.count > 1 && <b className="tv-arrival-count">{arrival.count > 99 ? '99+' : arrival.count}</b>}
              </div>
              <div className="tv-arrival-copy">
                <div className="tv-eyebrow">{arrival.count > 1 ? `${arrival.count} mensajes seguidos` : fresh ? 'Mensaje nuevo' : 'Último mensaje'}{arrival.sub ? ` · ${arrival.sub}` : ''}</div>
                <strong>{arrival.name}</strong>
                <p>{arrival.text}</p>
              </div>
            </div>
          ) : (
            <div className="tv-arrival tv-arrival-idle"><div className="tv-arrival-copy"><div className="tv-eyebrow">En vivo</div><strong>Esperando mensajes</strong><p>Aquí aparece cada mensaje nuevo, con el nombre y la foto del cliente.</p></div></div>
          )}
          <div className="tv-audio">
            {audio ? (
              <>
                <div className="tv-eyebrow"><Mic size={20} aria-hidden="true" /> Audio sonando · {audio.name}</div>
                <div className="tv-wave" aria-hidden="true">{WAVE.map((bar, index) => <i key={index} style={{ height: bar.h, animationDelay: `${bar.d}s`, opacity: audio.duration > 0 && (index / WAVE.length) * 100 > audioPercent ? 0.45 : 1 }} />)}</div>
                <p>{clockLabel(audio.current)}{audio.duration > 0 ? ` de ${clockLabel(audio.duration)}` : ''}{audio.line ? ` · ${audio.line}` : ''}{audio.queued ? ` · ${audio.queued} en cola` : ''}</p>
              </>
            ) : (
              <>
                <div className="tv-eyebrow"><Mic size={20} aria-hidden="true" /> Audios</div>
                <strong>{!soundOn ? 'Sonido apagado' : !settings.audio.autoplay ? 'Reproducción desactivada' : inQuietHours(new Date(now), settings.audio.quietFrom, settings.audio.quietTo) ? 'Horario de silencio' : 'Listo para reproducir'}</strong>
                <p>{audioNote || (!soundOn ? 'Pulsa «Activar sonido» para oír los avisos y los audios.' : `Los audios de hasta ${settings.audio.maxSeconds} s suenan solos al llegar.`)}</p>
              </>
            )}
          </div>
        </footer>
      </div>

      {settingsOpen && <SettingsDrawer current={settings} onClose={() => setSettingsOpen(false)} onSaved={() => { setSettingsOpen(false); void load(); }} onJump={() => void load()} />}
    </div>
  );
}

// Pantalla que ve un televisor sin conectar: un código de 6 dígitos que cambia cada 2 minutos.
function Pairing({ stageStyle, onApproved }: { stageStyle: React.CSSProperties; onApproved: () => void }) {
  const [code, setCode] = useState('');
  const [left, setLeft] = useState(1);
  const [problem, setProblem] = useState('');

  useEffect(() => {
    let alive = true;
    let deadline = 0;
    let total = 1;
    let busy = false;
    let ticks = 0;
    const ask = async () => {
      try {
        const data = await requestTvCode();
        if (!alive) return;
        total = data.expiresInSeconds * 1000;
        deadline = Date.now() + total;
        setCode(data.code);
        setProblem('');
      } catch {
        if (!alive) return;
        deadline = Date.now() + 6000;
        setProblem('Sin conexión con el servidor. Reintentando…');
      }
    };
    const step = async () => {
      if (busy) return;
      busy = true;
      ticks += 1;
      try {
        if (Date.now() >= deadline) await ask();
        else if (ticks % 3 === 0) {
          const status = await pollTvDevice().catch(() => null);
          if (!alive) return;
          if (status === 'approved') { onApproved(); return; }
          if (status === 'revoked') { clearTvDevice(); await ask(); }
        }
      } finally {
        busy = false;
        if (alive) setLeft(Math.max(0, Math.min(1, (deadline - Date.now()) / total)));
      }
    };
    void step();
    const timer = window.setInterval(() => void step(), 1000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [onApproved]);

  return (
    <div className="tv-root" data-theme="light">
      <div className="tv-stage tv-connect" style={stageStyle}>
        <div className="tv-connect-brand"><svg aria-hidden="true" width="64" height="64" viewBox="0 0 40 40"><rect width="40" height="40" rx="12" fill="#3c86ff" /><path d="M11 13h18a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H19l-6 5v-5h-2a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3z" fill="#fff" /></svg>Tablero BrainWSP</div>
        <h1>Conecta este televisor</h1>
        <div className="tv-connect-code" aria-label={`Código ${code.split('').join(' ')}`}>
          {(code || '······').split('').map((digit, index) => <span key={index} className={index === 3 ? 'tv-connect-gap' : ''}>{digit}</span>)}
        </div>
        <div className="tv-connect-timer" aria-hidden="true"><div style={{ width: `${left * 100}%` }} /></div>
        <ol>
          <li><span>En tu computadora, abre el panel y pulsa el icono del monitor.</span></li>
          <li><span>En el tablero, entra a <b>Ajustes</b> (la rueda) y busca <b>Televisores</b>.</span></li>
          <li><span>Escribe este código y pulsa <b>Conectar</b>.</span></li>
        </ol>
        <p className="tv-connect-note">{problem || 'El código cambia solo cada 2 minutos. No hace falta escribir ninguna contraseña aquí.'}</p>
        <a className="tv-connect-login" href="/login">Entrar con usuario y contraseña</a>
      </div>
    </div>
  );
}

type TvDeviceRow = { id: string; name: string | null; approvedAt: string | null; expiresAt: string | null; lastSeenAt: string | null; music?: boolean };

// Televisores conectados con código: se aprueban y se desconectan desde aquí.
function DevicesSection() {
  const [devices, setDevices] = useState<TvDeviceRow[]>([]);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [allowMusic, setAllowMusic] = useState(true);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    apiFetch<{ devices: TvDeviceRow[] }>('/dashboard/tv/devices').then((data) => setDevices(data.devices)).catch(() => {});
  }, []);

  const run = async (action: () => Promise<{ devices: TvDeviceRow[] }>, done: string) => {
    setBusy(true);
    setNote(null);
    try {
      setDevices((await action()).devices);
      setNote({ ok: true, text: done });
    } catch (err) {
      setNote({ ok: false, text: err instanceof Error ? err.message : 'No se pudo completar' });
    } finally {
      setBusy(false);
    }
  };
  const connect = () => run(async () => {
    const data = await apiFetch<{ devices: TvDeviceRow[] }>('/dashboard/tv/devices/approve', { method: 'POST', body: JSON.stringify({ code, name, music: allowMusic }) });
    setCode('');
    setName('');
    return data;
  }, 'Televisor conectado. En unos segundos mostrará el tablero.');
  const seen = (value: string | null) => {
    if (!value) return 'todavía no se conectó';
    const minutes = Math.floor((Date.now() - new Date(value).getTime()) / 60_000);
    return minutes < 3 ? 'encendido ahora' : `visto hace ${waitLabel(minutes * 60_000)}`;
  };

  return (
    <fieldset>
      <legend>Televisores</legend>
      <p className="tv-hint">Abre <b>wsp.braintech.pe/tv</b> en el navegador del televisor y escribe aquí el código que aparece. El televisor solo podrá ver este tablero.</p>
      <div className="tv-two">
        <label>Código del televisor<input type="text" inputMode="numeric" autoComplete="off" maxLength={7} placeholder="000 000" value={code} onChange={(event) => setCode(event.target.value.replace(/[^\d ]/g, ''))} /></label>
        <label>Nombre (opcional)<input type="text" maxLength={60} placeholder="TV de soporte" value={name} onChange={(event) => setName(event.target.value)} /></label>
      </div>
      <label className="tv-check"><input type="checkbox" checked={allowMusic} onChange={(event) => setAllowMusic(event.target.checked)} />Permitir la música en este televisor</label>
      <button type="button" className="tv-button" disabled={busy || code.replace(/\D/g, '').length !== 6} onClick={() => void connect()}>Conectar</button>
      {note && <p className={note.ok ? 'tv-hint tv-hint-ok' : 'tv-hint tv-hint-bad'} role="status">{note.text}</p>}
      {devices.map((device) => (
        <div className="tv-device" key={device.id}>
          <div><strong>{device.name || 'Televisor'}</strong><span>{seen(device.lastSeenAt)}{device.expiresAt ? ` · vence el ${new Date(device.expiresAt).toLocaleDateString('es-PE', { day: 'numeric', month: 'short' })}` : ''}</span></div>
          <label className="tv-check tv-device-music"><input type="checkbox" disabled={busy} checked={device.music !== false} onChange={(event) => { const allowed = event.target.checked; void run(() => apiFetch<{ devices: TvDeviceRow[] }>(`/dashboard/tv/devices/${device.id}/music`, { method: 'PUT', body: JSON.stringify({ allowed }) }), allowed ? 'Ese televisor ya puede poner música.' : 'Ese televisor ya no pondrá música.'); }} />Música</label>
          <button type="button" className="tv-button tv-button-ghost" disabled={busy} onClick={() => void run(() => apiFetch<{ devices: TvDeviceRow[] }>(`/dashboard/tv/devices/${device.id}`, { method: 'DELETE' }), 'Televisor desconectado.')}>Desconectar</button>
        </div>
      ))}
    </fieldset>
  );
}

// Por qué el tablero no pudo reproducir una canción (código de error del reproductor de YouTube).
function songFailure(code: number) {
  if (code === 101 || code === 150) return 'El dueño del video no permite verlo fuera de YouTube: el tablero la salta. Cambia el enlace por otro video de la misma canción.';
  if (code === 100) return 'El video ya no existe o es privado: el tablero la salta.';
  if (code === 2) return 'El enlace no es válido: el tablero la salta.';
  return 'El tablero no pudo reproducirla y la saltó.';
}

function MusicSection({ value, onChange, onJump }: { value: TvSettings['music']; onChange: (next: TvSettings['music']) => void; onJump: () => void }) {
  const [live, setLive] = useState<{ id: string | null; failed: Array<{ id: string; code: number }> }>({ id: null, failed: [] });
  const [asked, setAsked] = useState('');
  useEffect(() => {
    let alive = true;
    const pull = () => { void apiFetch<{ id: string | null; failed: Array<{ id: string; code: number }> }>('/dashboard/tv/music/now').then((data) => { if (alive) setLive(data); }).catch(() => {}); };
    pull();
    const timer = window.setInterval(pull, 5000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);
  const play = async (id: string) => {
    try {
      await apiFetch('/dashboard/tv/music/play', { method: 'POST', body: JSON.stringify({ id }) });
      setAsked(id);
      setNote('');
      onJump();
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'No se pudo pedir la canción');
    }
  };

  const [link, setLink] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    const id = youtubeId(link);
    if (!id) { setNote('Ese enlace no es de un video de YouTube.'); return; }
    if (value.items.some((song) => song.id === id)) { setNote('Esa canción ya está en la lista.'); return; }
    if (value.items.length >= 50) { setNote('La lista admite hasta 50 canciones.'); return; }
    setBusy(true);
    const info = await youtubeInfo(id);
    setBusy(false);
    if (info.blocked) { setNote('Ese video no permite reproducirse fuera de YouTube. Prueba con otro enlace de la misma canción.'); return; }
    onChange({ ...value, items: [...value.items, { id, title: info.title }] });
    setLink('');
    setNote('');
  };
  const move = (index: number) => {
    const items = [...value.items];
    [items[index - 1], items[index]] = [items[index], items[index - 1]];
    onChange({ ...value, items });
  };
  return (
    <fieldset>
      <legend>Música de fondo (YouTube)</legend>
      <label className="tv-check"><input type="checkbox" checked={value.enabled} onChange={(event) => onChange({ ...value, enabled: event.target.checked })} />Poner música en el tablero</label>
      <label>Volumen de la música: {Math.round(value.volume * 100)} %<input type="range" min={0} max={1} step={0.05} value={value.volume} onChange={(event) => onChange({ ...value, volume: Number(event.target.value) })} /></label>
      <label className="tv-check"><input type="checkbox" checked={value.intro} onChange={(event) => onChange({ ...value, intro: event.target.checked })} />Mostrar en grande cada canción que empieza</label>
      <label>Enlace de YouTube
        <span className="tv-inline">
          <input type="text" value={link} placeholder="https://www.youtube.com/watch?v=…" onChange={(event) => setLink(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void add(); } }} />
          <button type="button" className="tv-button tv-button-soft" disabled={busy || !link.trim()} onClick={() => void add()}>{busy ? 'Buscando…' : 'Agregar'}</button>
        </span>
      </label>
      {note && <p className="tv-hint tv-hint-bad">{note}</p>}
      {value.items.map((song, index) => (
        <div className={`tv-song${live.id === song.id ? ' tv-song-playing' : ''}`} key={song.id}>
          <img src={youtubeThumb(song.id)} alt="" />
          <div className="tv-song-main">
            <strong>{song.title || `Video ${song.id}`}</strong>
            {live.id === song.id
              ? <p className="tv-song-now"><span className="tv-eq" aria-hidden="true"><i /><i /><i /><i /><i /></span>Sonando ahora</p>
              : <p className="tv-song-status">{asked === song.id ? 'Pedida al tablero: empieza en unos segundos' : `${index + 1} de ${value.items.length}`}</p>}
            {live.failed.filter((item) => item.id === song.id).map((item) => <p className="tv-song-bad" key="bad">{songFailure(item.code)}</p>)}
            <div className="tv-song-actions">
              {live.id !== song.id && <button type="button" className="tv-button tv-button-soft" aria-label={`Reproducir ahora ${song.title || song.id}`} onClick={() => void play(song.id)}>Reproducir</button>}
              {index > 0 && <button type="button" className="tv-button tv-button-soft" aria-label={`Subir ${song.title || song.id}`} onClick={() => move(index)}>Subir</button>}
              <button type="button" className="tv-button tv-button-ghost" aria-label={`Quitar ${song.title || song.id}`} onClick={() => onChange({ ...value, items: value.items.filter((item) => item.id !== song.id) })}>Quitar</button>
            </div>
          </div>
        </div>
      ))}
      <p className="tv-hint">{value.items.length ? 'Suenan en este orden y al terminar la lista vuelve a empezar. Con una sola canción, se repite.' : 'Agrega uno o varios enlaces. Suenan en orden y la lista se repite sola.'} La música baja sola cuando se escucha el audio o el video de un cliente, y solo suena donde el sonido del tablero está activo. «Reproducir» salta a esa canción en el tablero y luego sigue la lista (solo con canciones ya guardadas). Recuerda pulsar «Guardar».</p>
    </fieldset>
  );
}

function SettingsDrawer({ current, onClose, onSaved, onJump }: { current: TvSettings; onClose: () => void; onSaved: () => void; onJump: () => void }) {
  const [draft, setDraft] = useState<TvSettings>(current);
  const [options, setOptions] = useState<{ instances: Array<{ id: string; name: string }>; departments: Array<{ id: string; name: string }> }>({ instances: [], departments: [] });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    apiFetch<{ settings: TvSettings; instances: Array<{ id: string; name: string }>; departments: Array<{ id: string; name: string }> }>('/dashboard/tv/settings')
      .then((data) => { setDraft(data.settings); setOptions({ instances: data.instances, departments: data.departments }); })
      .catch((err) => setError(err instanceof Error ? err.message : 'No se pudieron cargar los ajustes'));
  }, []);

  const set = (patch: Partial<TvSettings>) => setDraft((value) => ({ ...value, ...patch }));
  // Un servidor aún sin actualizar no manda este ajuste.
  const images = draft.images ?? { autoShow: true, seconds: 5 };
  const videos = draft.videos ?? { autoShow: true, maxSeconds: 30 };
  const music = draft.music ?? DEFAULT_MUSIC;
  const toggleId = (key: 'instanceIds' | 'departmentIds', id: string) => set({ [key]: draft[key].includes(id) ? draft[key].filter((item) => item !== id) : [...draft[key], id] } as Partial<TvSettings>);
  const toggleView = (item: TvView) => set({ rotation: { ...draft.rotation, views: draft.rotation.views.includes(item) ? draft.rotation.views.filter((value) => value !== item) : ALL_VIEWS.filter((value) => value === item || draft.rotation.views.includes(value)) } });
  const number = (value: string, fallback: number) => (value.trim() === '' || Number.isNaN(Number(value)) ? fallback : Number(value));

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await apiFetch('/dashboard/tv/settings', { method: 'PUT', body: JSON.stringify(draft) });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudieron guardar los ajustes');
      setSaving(false);
    }
  };

  return (
    <div className="tv-drawer-backdrop" onClick={onClose}>
      <aside className="tv-drawer" role="dialog" aria-label="Ajustes del tablero" onClick={(event) => event.stopPropagation()}>
        <div className="tv-drawer-head"><h2>Ajustes del tablero</h2><button type="button" className="tv-icon" aria-label="Cerrar" onClick={onClose}><X size={22} /></button></div>
        <div className="tv-drawer-body">
          <DevicesSection />
          <fieldset>
            <legend>Apariencia</legend>
            <label>Título en pantalla<input type="text" maxLength={60} placeholder="Nombre de la empresa" value={draft.title} onChange={(event) => set({ title: event.target.value })} /></label>
            <label>Tema<select value={draft.theme} onChange={(event) => set({ theme: event.target.value as TvSettings['theme'] })}><option value="light">Claro</option><option value="dark">Oscuro</option></select></label>
          </fieldset>

          <fieldset>
            <legend>Sonido de aviso</legend>
            <label className="tv-check"><input type="checkbox" checked={draft.sound.enabled} onChange={(event) => set({ sound: { ...draft.sound, enabled: event.target.checked } })} />Sonar cuando llega un mensaje</label>
            <label>Suena<select value={draft.sound.onEvery} onChange={(event) => set({ sound: { ...draft.sound, onEvery: event.target.value as 'message' | 'chat' } })}><option value="message">En cada mensaje nuevo</option><option value="chat">Solo cuando un cliente empieza a esperar</option></select></label>
            <label>Tono
              <span className="tv-inline">
                <select value={draft.sound.tone} onChange={(event) => set({ sound: { ...draft.sound, tone: event.target.value as TvTone } })}>{(Object.keys(TV_TONE_LABELS) as TvTone[]).map((tone) => <option key={tone} value={tone}>{TV_TONE_LABELS[tone]}</option>)}</select>
                <button type="button" className="tv-button tv-button-soft" onClick={() => void unlockTvAudio().then(() => playTvTone(draft.sound.tone, draft.sound.volume))}>Probar</button>
              </span>
            </label>
            <label>Volumen: {Math.round(draft.sound.volume * 100)} %<input type="range" min={0} max={1} step={0.05} value={draft.sound.volume} onChange={(event) => set({ sound: { ...draft.sound, volume: Number(event.target.value) } })} /></label>
          </fieldset>

          <fieldset>
            <legend>Audios de los clientes</legend>
            <label className="tv-check"><input type="checkbox" checked={draft.audio.autoplay} onChange={(event) => set({ audio: { ...draft.audio, autoplay: event.target.checked } })} />Reproducir los audios al llegar</label>
            <label>Duración máxima (segundos)<input type="number" min={5} max={600} value={draft.audio.maxSeconds} onChange={(event) => set({ audio: { ...draft.audio, maxSeconds: number(event.target.value, 60) } })} /></label>
            <div className="tv-pair-fields">
              <label>Silencio desde<input type="time" value={draft.audio.quietFrom || ''} onChange={(event) => set({ audio: { ...draft.audio, quietFrom: event.target.value || null } })} /></label>
              <label>hasta<input type="time" value={draft.audio.quietTo || ''} onChange={(event) => set({ audio: { ...draft.audio, quietTo: event.target.value || null } })} /></label>
            </div>
            <p className="tv-hint">En el horario de silencio los audios no suenan; el tono de aviso sí. Deja las dos horas vacías para no usarlo.</p>
          </fieldset>
          <fieldset>
            <legend>Fotos de los clientes</legend>
            <label className="tv-check"><input type="checkbox" checked={images.autoShow} onChange={(event) => set({ images: { ...images, autoShow: event.target.checked } })} />Mostrar en grande cada foto que llega</label>
            <label>Segundos en pantalla<input type="number" min={2} max={30} value={images.seconds} onChange={(event) => set({ images: { ...images, seconds: number(event.target.value, 5) } })} /></label>
            <p className="tv-hint">Se cierra sola. Si llegan varias, se muestran una tras otra. No se muestran con «Ocultar el texto» activado.</p>
          </fieldset>
          <fieldset>
            <legend>Videos de los clientes</legend>
            <label className="tv-check"><input type="checkbox" checked={videos.autoShow} onChange={(event) => set({ videos: { ...videos, autoShow: event.target.checked } })} />Reproducir en grande cada video que llega</label>
            <label>Duración máxima (segundos)<input type="number" min={5} max={180} value={videos.maxSeconds} onChange={(event) => set({ videos: { ...videos, maxSeconds: number(event.target.value, 30) } })} /></label>
            <p className="tv-hint">Se cierra al terminar o al llegar a la duración máxima. Suena con el volumen de los avisos; en silencio si en ese momento se escucha un audio.</p>
          </fieldset>
          <MusicSection value={music} onChange={(next) => set({ music: next })} onJump={onJump} />

          <fieldset>
            <legend>Sala de espera</legend>
            <div className="tv-pair-fields">
              <label>Amarillo a los (min)<input type="number" min={1} max={720} value={draft.warnMinutes} onChange={(event) => set({ warnMinutes: number(event.target.value, 5) })} /></label>
              <label>Rojo a los (min)<input type="number" min={2} max={1440} value={draft.urgentMinutes} onChange={(event) => set({ urgentMinutes: number(event.target.value, 15) })} /></label>
            </div>
            <label>Mostrar lo que espera desde hace (horas)<input type="number" min={1} max={720} value={draft.windowHours} onChange={(event) => set({ windowHours: number(event.target.value, 72) })} /></label>
            <label className="tv-check"><input type="checkbox" checked={draft.includeGroups} onChange={(event) => set({ includeGroups: event.target.checked })} />Incluir grupos de WhatsApp</label>
          </fieldset>

          <fieldset>
            <legend>Líneas</legend>
            <p className="tv-hint">Sin marcar ninguna se muestran todas.</p>
            {options.instances.map((item) => <label className="tv-check" key={item.id}><input type="checkbox" checked={draft.instanceIds.includes(item.id)} onChange={() => toggleId('instanceIds', item.id)} />{item.name}</label>)}
          </fieldset>

          {options.departments.length > 0 && (
            <fieldset>
              <legend>Áreas</legend>
              <p className="tv-hint">Sin marcar ninguna se muestran todas, también los chats sin área.</p>
              {options.departments.map((item) => <label className="tv-check" key={item.id}><input type="checkbox" checked={draft.departmentIds.includes(item.id)} onChange={() => toggleId('departmentIds', item.id)} />{item.name}</label>)}
            </fieldset>
          )}

          <fieldset>
            <legend>Privacidad</legend>
            <label className="tv-check"><input type="checkbox" checked={draft.privacy.hideText} onChange={(event) => set({ privacy: { ...draft.privacy, hideText: event.target.checked } })} />Ocultar el texto de los mensajes</label>
            <label className="tv-check"><input type="checkbox" checked={draft.privacy.maskPhone} onChange={(event) => set({ privacy: { ...draft.privacy, maskPhone: event.target.checked } })} />Ocultar parte del teléfono</label>
          </fieldset>

          <fieldset>
            <legend>Cambio automático de vista</legend>
            <label className="tv-check"><input type="checkbox" checked={draft.rotation.enabled} onChange={(event) => set({ rotation: { ...draft.rotation, enabled: event.target.checked } })} />Rotar entre las vistas</label>
            <label>Cada cuántos segundos<input type="number" min={8} max={600} value={draft.rotation.seconds} onChange={(event) => set({ rotation: { ...draft.rotation, seconds: number(event.target.value, 25) } })} /></label>
            {ALL_VIEWS.map((item) => <label className="tv-check" key={item}><input type="checkbox" checked={draft.rotation.views.includes(item)} onChange={() => toggleView(item)} />{TV_VIEW_LABELS[item]}</label>)}
          </fieldset>
        </div>
        {error && <p className="tv-drawer-error" role="alert">{error}</p>}
        <div className="tv-drawer-foot"><button type="button" className="tv-button tv-button-soft" onClick={onClose}>Cancelar</button><button type="button" className="tv-button" disabled={saving} onClick={() => void save()}>{saving ? 'Guardando…' : 'Guardar'}</button></div>
      </aside>
    </div>
  );
}
