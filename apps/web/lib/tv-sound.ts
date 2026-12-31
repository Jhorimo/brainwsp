import type { TvTone } from './tv';

// Tonos del tablero del televisor, sintetizados con Web Audio (sin archivos de audio con
// licencia, igual que lib/notification-sound.ts). El navegador solo deja sonar después de un
// clic: `unlockTvAudio` se llama desde el botón "Activar sonido" y deja el contexto abierto.
let ctx: AudioContext | null = null;

export async function unlockTvAudio() {
  try {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return false;
    if (!ctx) ctx = new Ctor();
    if (ctx.state === 'suspended') await ctx.resume();
    return ctx.state === 'running';
  } catch {
    return false;
  }
}

const TONES: Record<TvTone, Array<{ freq: number; at: number; length: number; type?: OscillatorType }>> = {
  campana: [{ freq: 784, at: 0, length: 1.1 }, { freq: 1568, at: 0, length: 0.7 }, { freq: 1047, at: 0.22, length: 1.2 }, { freq: 2093, at: 0.22, length: 0.6 }],
  ding: [{ freq: 1319, at: 0, length: 0.9 }, { freq: 2637, at: 0, length: 0.35 }],
  pop: [{ freq: 880, at: 0, length: 0.14 }, { freq: 1175, at: 0.1, length: 0.18 }],
  triple: [{ freq: 659, at: 0, length: 0.3, type: 'triangle' }, { freq: 831, at: 0.16, length: 0.3, type: 'triangle' }, { freq: 988, at: 0.32, length: 0.55, type: 'triangle' }],
};

// Varios mensajes que llegan juntos (un cliente que escribe tres líneas seguidas, o el
// televisor que los recibe en tanda) no deben disparar el tono varias veces a la vez: las
// notas se suman, saturan el parlante y suena a ruido. Un tono a la vez.
const TONE_GAP_SECONDS = 1.6;
let lastToneAt = -Infinity;

export function playTvTone(tone: TvTone, volume: number) {
  if (!ctx || ctx.state !== 'running' || volume <= 0) return;
  if (ctx.currentTime - lastToneAt < TONE_GAP_SECONDS) return;
  lastToneAt = ctx.currentTime;
  const peak = 0.35 * Math.min(1, volume);
  for (const note of TONES[tone]) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = note.type || 'sine';
    osc.frequency.value = note.freq;
    osc.connect(gain).connect(ctx.destination);
    const t0 = ctx.currentTime + note.at;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + note.length);
    osc.start(t0);
    osc.stop(t0 + note.length + 0.05);
  }
}

// El mismo tono, pero como archivo de sonido (WAV generado aquí mismo) que suena por un
// elemento de audio, igual que los audios de los clientes. En algunos televisores el sonido
// sintetizado en vivo se mezcla mal con un video que ya está sonando; este camino usa la
// misma salida que el resto. Por ahora solo se usa en la prueba de sonido del tablero.
const RATE = 44100;
const wavUrls: Partial<Record<TvTone, string>> = {};

function toneWav(tone: TvTone) {
  const cached = wavUrls[tone];
  if (cached) return cached;
  const notes = TONES[tone];
  const seconds = Math.max(...notes.map((note) => note.at + note.length)) + 0.1;
  const total = Math.ceil(seconds * RATE);
  const mix = new Float32Array(total);
  const attack = 0.015;
  for (const note of notes) {
    const from = Math.floor(note.at * RATE);
    const count = Math.floor(note.length * RATE);
    for (let i = 0; i < count && from + i < total; i++) {
      const t = i / RATE;
      // Misma envolvente que el tono en vivo: sube en 15 ms y se apaga hasta el final.
      const level = t < attack ? 0.0001 * Math.pow(0.35 / 0.0001, t / attack) : 0.35 * Math.pow(0.0001 / 0.35, (t - attack) / (note.length - attack));
      const phase = note.freq * t;
      const wave = note.type === 'triangle' ? 4 * Math.abs(phase - Math.floor(phase + 0.5)) - 1 : Math.sin(2 * Math.PI * phase);
      mix[from + i] += wave * level;
    }
  }
  const view = new DataView(new ArrayBuffer(44 + total * 2));
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + total * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, total * 2, true);
  for (let i = 0; i < total; i++) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, mix[i])) * 32767, true);
  const url = URL.createObjectURL(new Blob([view.buffer], { type: 'audio/wav' }));
  wavUrls[tone] = url;
  return url;
}

export function playTvToneMedia(tone: TvTone, volume: number) {
  if (volume <= 0) return;
  try {
    const el = new Audio(toneWav(tone));
    el.volume = Math.min(1, volume);
    const play = el.play();
    if (play) play.catch(() => {});
  } catch { /* sin sonido en este navegador */ }
}
