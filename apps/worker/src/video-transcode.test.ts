import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compressVideo, videoCompressThresholdBytes } from './video-transcode.js';

const ffmpegPath: string = createRequire(import.meta.url)('ffmpeg-static');

test('umbral: 40 MB por defecto, ajustable, y 0 lo desactiva', () => {
  assert.equal(videoCompressThresholdBytes({}), 40 * 1024 * 1024);
  assert.equal(videoCompressThresholdBytes({ VIDEO_COMPRESS_OVER_MB: '100' }), 100 * 1024 * 1024);
  assert.equal(videoCompressThresholdBytes({ VIDEO_COMPRESS_OVER_MB: '0' }), Infinity);
});

test('comprime un video 1080p pesado a un mp4 más liviano de 1280 como máximo, y la segunda vez sale de la copia guardada', async () => {
  const source = join(mkdtempSync(join(tmpdir(), 'video-test-')), 'origen.mp4');
  const made = spawnSync(ffmpegPath, ['-y', '-f', 'lavfi', '-i', `testsrc2=size=1920x1080:rate=30:duration=3`, '-f', 'lavfi', '-i', 'sine=duration=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '5', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-t', String(3 + Math.random()), source]);
  assert.equal(made.status, 0, made.stderr?.toString().slice(-300));
  const original = readFileSync(source);

  const compressed = await compressVideo(original);
  assert.ok(compressed.length > 0 && compressed.length < original.length / 2, `${original.length} -> ${compressed.length}`);
  assert.equal(compressed.subarray(4, 8).toString(), 'ftyp'); // mp4 con la cabecera al inicio (faststart)

  const probe = spawnSync(ffmpegPath, ['-i', 'pipe:0'], { input: compressed });
  assert.match(probe.stderr.toString(), /Video: h264.* 1280x720/);
  assert.match(probe.stderr.toString(), /Audio: aac/);

  const startedAt = Date.now();
  const again = await compressVideo(original);
  assert.ok(again.equals(compressed));
  assert.ok(Date.now() - startedAt < 500);
});

test('un archivo que no es video falla (quien llama envía el original)', async () => {
  await assert.rejects(compressVideo(Buffer.from(`esto no es un video ${Math.random()}`)));
});
