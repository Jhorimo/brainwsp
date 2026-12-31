// Ajustes del tablero para el televisor (/tv). Se guardan por empresa en Company.tvSettings;
// lo que falte o venga mal se reemplaza por el valor por defecto, así un ajuste nuevo nunca
// rompe a las empresas que ya tenían algo guardado.
export const TV_VIEWS = ['espera', 'agentes', 'llamadas', 'resumen'] as const;
export const TV_TONES = ['campana', 'ding', 'pop', 'triple'] as const;
export type TvView = (typeof TV_VIEWS)[number];
export type TvTone = (typeof TV_TONES)[number];

export interface TvSettings {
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
  music: { enabled: boolean; volume: number; intro: boolean; items: Array<{ id: string; title: string }> };
  // Televisores conectados a los que no se les permite la música (ids de TvDevice). No se
  // edita con el resto de los ajustes: lo cambia cada televisor desde su fila.
  musicOffDevices: string[];
  privacy: { hideText: boolean; maskPhone: boolean };
  rotation: { enabled: boolean; seconds: number; views: TvView[] };
}

export const DEFAULT_TV_SETTINGS: TvSettings = {
  title: '',
  theme: 'light',
  windowHours: 72,
  warnMinutes: 5,
  urgentMinutes: 15,
  includeGroups: false,
  instanceIds: [],
  departmentIds: [],
  sound: { enabled: true, volume: 0.7, tone: 'campana', onEvery: 'message' },
  audio: { autoplay: true, maxSeconds: 60, quietFrom: null, quietTo: null },
  images: { autoShow: true, seconds: 5 },
  videos: { autoShow: true, maxSeconds: 30 },
  music: { enabled: false, volume: 0.4, intro: true, items: [] },
  musicOffDevices: [],
  privacy: { hideText: false, maskPhone: true },
  // Por defecto el tablero se queda en la sala de espera, que es la vista útil; rotar es opcional.
  rotation: { enabled: false, seconds: 25, views: [...TV_VIEWS] },
};

const obj = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);
const num = (value: unknown, fallback: number, min: number, max: number) => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const oneOf = <T extends string>(value: unknown, options: readonly T[], fallback: T) => (options.includes(value as T) ? (value as T) : fallback);
const ids = (value: unknown) => (Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)))].slice(0, 200) : []);
const hhmm = (value: unknown) => (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null);

// Canciones de YouTube que suenan de fondo: solo el id del video (11 caracteres) y su título.
const songs = (value: unknown) => {
  const out: Array<{ id: string; title: string }> = [];
  for (const item of Array.isArray(value) ? value : []) {
    const { id, title } = obj(item);
    if (typeof id !== 'string' || !/^[\w-]{11}$/.test(id) || out.some((song) => song.id === id)) continue;
    out.push({ id, title: typeof title === 'string' ? title.trim().slice(0, 120) : '' });
    if (out.length === 50) break;
  }
  return out;
};

export function normalizeTvSettings(input: unknown): TvSettings {
  const d = DEFAULT_TV_SETTINGS;
  const raw = obj(input);
  const sound = obj(raw.sound);
  const audio = obj(raw.audio);
  const images = obj(raw.images);
  const videos = obj(raw.videos);
  const music = obj(raw.music);
  const privacy = obj(raw.privacy);
  const rotation = obj(raw.rotation);
  const warnMinutes = Math.round(num(raw.warnMinutes, d.warnMinutes, 1, 720));
  const views = Array.isArray(rotation.views) ? TV_VIEWS.filter((view) => (rotation.views as unknown[]).includes(view)) : d.rotation.views;
  const quietFrom = hhmm(audio.quietFrom);
  const quietTo = hhmm(audio.quietTo);
  return {
    title: typeof raw.title === 'string' ? raw.title.trim().slice(0, 60) : d.title,
    theme: oneOf(raw.theme, ['light', 'dark'] as const, d.theme),
    windowHours: Math.round(num(raw.windowHours, d.windowHours, 1, 720)),
    warnMinutes,
    // El rojo siempre después del amarillo: si no, la columna "Esperando" quedaría vacía.
    urgentMinutes: Math.max(warnMinutes + 1, Math.round(num(raw.urgentMinutes, d.urgentMinutes, 2, 1440))),
    includeGroups: bool(raw.includeGroups, d.includeGroups),
    instanceIds: ids(raw.instanceIds),
    departmentIds: ids(raw.departmentIds),
    sound: {
      enabled: bool(sound.enabled, d.sound.enabled),
      volume: num(sound.volume, d.sound.volume, 0, 1),
      tone: oneOf(sound.tone, TV_TONES, d.sound.tone),
      onEvery: oneOf(sound.onEvery, ['message', 'chat'] as const, d.sound.onEvery),
    },
    audio: {
      autoplay: bool(audio.autoplay, d.audio.autoplay),
      maxSeconds: Math.round(num(audio.maxSeconds, d.audio.maxSeconds, 5, 600)),
      // El horario de silencio vale solo con las dos horas puestas.
      quietFrom: quietFrom && quietTo ? quietFrom : null,
      quietTo: quietFrom && quietTo ? quietTo : null,
    },
    images: { autoShow: bool(images.autoShow, d.images.autoShow), seconds: Math.round(num(images.seconds, d.images.seconds, 2, 30)) },
    videos: { autoShow: bool(videos.autoShow, d.videos.autoShow), maxSeconds: Math.round(num(videos.maxSeconds, d.videos.maxSeconds, 5, 180)) },
    music: { enabled: bool(music.enabled, d.music.enabled), volume: num(music.volume, d.music.volume, 0, 1), intro: bool(music.intro, d.music.intro), items: songs(music.items) },
    musicOffDevices: ids(raw.musicOffDevices),
    privacy: { hideText: bool(privacy.hideText, d.privacy.hideText), maskPhone: bool(privacy.maskPhone, d.privacy.maskPhone) },
    rotation: {
      enabled: bool(rotation.enabled, d.rotation.enabled),
      seconds: Math.round(num(rotation.seconds, d.rotation.seconds, 8, 600)),
      // Sin ninguna vista elegida no habría nada que mostrar.
      views: views.length ? views : [...d.rotation.views],
    },
  };
}
