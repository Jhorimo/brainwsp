// Mensajes "pendientes" (2026-12-04). Lo que WhatsApp tenía guardado para la línea mientras
// estuvo desconectada o sin responder lo entrega marcado como pendiente, y Baileys lo emite en
// `messages.upsert` con tipo `append` en vez de `notify`. Antes se descartaba todo `append`:
// cualquier mensaje que llegara durante una reconexión se perdía sin rastro, y una línea cuya
// cola de pendientes no terminaba de vaciarse (línea "Wendy", 17 h sin recibir nada estando
// CONNECTED) no recibía NINGÚN mensaje. Ahora se guardan.
//
// Con `append` también llega el eco de lo que envía el propio panel por este socket; ese no se
// procesa (ya lo guarda el outbound-worker). Baileys genera sus ids con el prefijo 3EB0; los
// mensajes escritos desde el teléfono u otro dispositivo usan otros prefijos.

type PendingCandidate = {
  key?: { remoteJid?: string | null; id?: string | null; fromMe?: boolean | null } | null;
  message?: unknown;
};

export function isPendingDelivery(message: PendingCandidate): boolean {
  const jid = message.key?.remoteJid;
  const id = message.key?.id;
  if (!message.message || !jid || !id) return false;
  if (jid === 'status@broadcast' || jid.endsWith('@newsletter')) return false;
  if (message.key?.fromMe && id.startsWith('3EB0')) return false;
  return true;
}

// Un pendiente que llega con más de este retraso se guarda con su hora real (para que quede en
// su sitio dentro del chat) y no dispara bot ni automatizaciones: contestarle a alguien horas
// después con un mensaje automático confunde más de lo que ayuda.
export const LATE_MS = 5 * 60_000;

export function isLate(sentAtMs: number, nowMs: number): boolean {
  return sentAtMs > 0 && nowMs - sentAtMs > LATE_MS;
}
