// Parche a Baileys (2026-12-04). Las líneas ignoran los estados (historias) con `shouldIgnoreJid`.
// Desde la 7.0.0-rc, Baileys responde a cada mensaje ignorado con un RECHAZO (ack con error 500)
// en vez del acuse normal de siempre. WhatsApp no da por entregado un mensaje rechazado: se
// queda en la cola de pendientes de la línea, la cola deja de avanzar y la línea queda
// "conectada" sin recibir nada (43 líneas el 2026-12-04). Aquí se vuelve al acuse normal.
// (El corte cada 50 min con class=status NO venía de aquí: ver apps/worker/src/status-ack.ts.)
//
// Se ejecuta al construir la imagen del worker y al arrancar en local. Es idempotente, y falla a
// propósito si el código de Baileys cambió y ya no encuentra la línea: mejor una construcción
// rota que volver a producción con el rechazo sin darse cuenta.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = dirname(dirname(require.resolve('@whiskeysockets/baileys')));
const file = join(root, 'lib', 'Socket', 'messages-recv.js');
const ORIGINAL = "await sendMessageAck(node, type === 'message' ? NACK_REASONS.UnhandledError : undefined);";
const PATCHED = 'await sendMessageAck(node); /* brainwsp: acuse normal para lo ignorado */';

const source = readFileSync(file, 'utf8');
if (source.includes(PATCHED)) {
  console.log('patch-baileys: ya estaba aplicado');
} else if (source.split(ORIGINAL).length === 2) {
  writeFileSync(file, source.replace(ORIGINAL, PATCHED));
  console.log(`patch-baileys: aplicado en ${file}`);
} else {
  console.error(`patch-baileys: no se encontró la línea esperada en ${file}; revisar la versión de Baileys`);
  process.exit(1);
}
