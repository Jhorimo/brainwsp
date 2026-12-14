import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ffmpegPath: string | null = createRequire(import.meta.url)('ffmpeg-static');

// Videos pesados enviados desde el panel (2026-12-14: catálogos de 164 y 201 MB). WhatsApp
// rechazaba el de 201 MB ("Media upload failed on all hosts") y el de 164 MB pasaba al límite;
// además el cliente tenía que descargar todo eso en el celular. Por encima del umbral se
// comprime a 720p/H.264 antes de mandarlo. El original guardado en MinIO no se toca.
export function videoCompressThresholdBytes(env: NodeJS.ProcessEnv = process.env) {
  const mb = Number(env.VIDEO_COMPRESS_OVER_MB ?? 40);
  return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : Infinity; // 0 = desactivado
}

const CACHE_DIR = join(tmpdir(), 'brainwsp-video-comprimido');
const CACHE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 15 * 60 * 1000;

// Un mismo video se manda a muchos clientes (y cada envío reintenta hasta 5 veces): el
// comprimido se guarda unos días por huella del original para no repetir el trabajo.
// De a uno por vez: comprimir usa mucho procesador y el worker comparte máquina.
let queue: Promise<unknown> = Promise.resolve();

export function compressVideo(input: Buffer): Promise<Buffer> {
  const run = queue.then(() => compressOne(input));
  queue = run.catch(() => {});
  return run;
}

async function compressOne(input: Buffer): Promise<Buffer> {
  if (!ffmpegPath) throw new Error('ffmpeg binary not available');
  const hash = createHash('sha256').update(input).digest('hex');
  const cached = join(CACHE_DIR, `${hash}.mp4`);
  await mkdir(CACHE_DIR, { recursive: true });
  await pruneCache();
  try {
    const hit = await readFile(cached);
    await utimes(cached, new Date(), new Date()).catch(() => {});
    return hit;
  } catch {}

  const source = join(CACHE_DIR, `${hash}.origen`);
  const partial = join(CACHE_DIR, `${hash}.parcial.mp4`);
  try {
    await writeFile(source, input);
    await runFfmpeg([
      '-y', '-i', source,
      // Lado mayor a 1280 como máximo, sin agrandar los chicos y con dimensiones pares.
      '-vf', "scale='min(iw,1280)':'min(ih,1280)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-threads', '2',
      '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
      partial,
    ]);
    const output = await readFile(partial);
    if (output.length === 0) throw new Error('ffmpeg produjo un archivo vacío');
    await rename(partial, cached);
    return output;
  } finally {
    await rm(source, { force: true });
    await rm(partial, { force: true });
  }
}

function runFfmpeg(args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const proc = spawn(ffmpegPath as string, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    const timer = setTimeout(() => proc.kill('SIGKILL'), TIMEOUT_MS);
    proc.on('error', (error) => { clearTimeout(timer); reject(error); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-500)}`));
    });
  });
}

async function pruneCache() {
  const names = await readdir(CACHE_DIR).catch(() => [] as string[]);
  for (const name of names) {
    const path = join(CACHE_DIR, name);
    const info = await stat(path).catch(() => null);
    if (info && Date.now() - info.mtimeMs > CACHE_MAX_AGE_MS) await rm(path, { force: true });
  }
}
