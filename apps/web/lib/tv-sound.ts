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
