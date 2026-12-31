// Música de fondo del tablero: reproductor oficial de YouTube (IFrame Player API).

export type YtPlayer = {
  loadVideoById(id: string): void;
  playVideo(): void;
  setVolume(volume: number): void;
  getVideoData?: () => { title?: string } | undefined;
  destroy(): void;
};
type YtEvents = { onReady?: () => void; onStateChange?: (event: { data: number }) => void; onError?: (event: { data: number }) => void };
type YtApi = { Player: new (el: HTMLElement, options: { width: string; height: string; videoId: string; playerVars: Record<string, string | number>; events: YtEvents }) => YtPlayer };

export const YT_PLAYING = 1;
export const YT_ENDED = 0;

// Acepta los enlaces habituales (watch?v=, youtu.be/, shorts/, embed/, live/, music.youtube.com)
// o el id suelto. Devuelve null si no es un video de YouTube.
export function youtubeId(text: string): string | null {
  const value = text.trim();
  if (/^[\w-]{11}$/.test(value)) return value;
  let url: URL;
  try { url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let id: string | null = null;
  if (host === 'youtu.be') id = url.pathname.split('/')[1] || null;
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const parts = url.pathname.split('/');
    id = url.pathname === '/watch' ? url.searchParams.get('v') : ['shorts', 'embed', 'live', 'v'].includes(parts[1]) ? parts[2] || null : null;
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

export function youtubeThumb(id: string) {
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

// Título del video. `blocked`: el dueño no permite reproducirlo fuera de YouTube.
export async function youtubeInfo(id: string): Promise<{ title: string; blocked: boolean }> {
  try {
    const response = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`);
    if (response.status === 401 || response.status === 403) return { title: '', blocked: true };
    if (!response.ok) return { title: '', blocked: false };
    const data = (await response.json()) as { title?: string };
    return { title: typeof data.title === 'string' ? data.title : '', blocked: false };
  } catch {
    return { title: '', blocked: false };
  }
}

let api: Promise<YtApi> | null = null;

export function loadYouTubeApi(): Promise<YtApi> {
  if (api) return api;
  api = new Promise<YtApi>((resolve, reject) => {
    const w = window as unknown as { YT?: YtApi; onYouTubeIframeAPIReady?: () => void };
    if (w.YT && w.YT.Player) { resolve(w.YT); return; }
    const previous = w.onYouTubeIframeAPIReady;
    w.onYouTubeIframeAPIReady = () => { if (previous) previous(); if (w.YT) resolve(w.YT); };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => { api = null; reject(new Error('No se pudo cargar YouTube')); };
    document.head.appendChild(script);
  });
  return api;
}
