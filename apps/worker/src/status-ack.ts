import type { BinaryNode } from '@whiskeysockets/baileys';

// Estados (historias) como stanza propia (2026-12-04). WhatsApp entrega a muchas cuentas los
// estados de los contactos como `<status>` suelto, ya no como `<message from="status@broadcast">`.
// Baileys (hasta 7.0.1) no tiene manejador para `<status>` y nunca lo confirma: a los 50 minutos
// exactos WhatsApp corta la conexión ("Stream Errored (ack)", con `<ack class="status">` dentro)
// y al reconectar vuelve a mandar el mismo estado, así que la línea se cae cada 50 minutos para
// siempre (179 cortes en 4 h, 72 líneas). `shouldIgnoreJid` no influye: nunca llega a ese código.
// La solución es confirmar el estado con un acuse normal, sin error (un rechazo lo deja pendiente).
// Referencia: WhiskeySockets/Baileys#2858 y el mismo arreglo en whatsmeow.
// Si una versión futura de Baileys ya trae el manejador, esto se puede quitar.
export function buildStatusAck(node: BinaryNode): BinaryNode | null {
  const { id, from, participant, recipient, type } = node.attrs;
  if (!id || !from) return null;
  return {
    tag: 'ack',
    attrs: {
      id,
      to: from,
      class: 'status',
      ...(participant ? { participant } : {}),
      ...(recipient ? { recipient } : {}),
      ...(type ? { type } : {}),
    },
  };
}
