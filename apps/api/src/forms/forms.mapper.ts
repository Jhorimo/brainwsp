// Lo que llega del CRM se vuelve a armar campo por campo antes de pasar al navegador: solo sale
// lo que está escrito aquí. Es la segunda barrera del contrato para los datos secretos (la
// primera es que el CRM no los envía).

const VISIBLE_TYPES = new Set(['texto', 'parrafo', 'correo', 'telefono', 'ruc', 'dni', 'enlace', 'numero', 'fecha', 'opcion', 'opciones', 'vendedor', 'archivo']);
const SECRET_TYPE = 'secreto';

export type FormField = { clave: string; etiqueta: string; tipo: string; paso_id?: number };
export type FileValue = { nombre: string; mime: string; bytes: number };
export type FieldValue = string | number | boolean | string[] | FileValue | null;

type Raw = Record<string, unknown>;
const raw = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');
const textOrNull = (value: unknown): string | null => text(value) || null;
const count = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);

const person = (value: unknown) => {
  const item = raw(value);
  return { nombre: text(item.nombre), correo: text(item.correo).toLowerCase() };
};

export function mapFields(value: unknown): FormField[] {
  return list(value)
    .map(raw)
    // Un tipo que este panel todavía no conoce no se muestra: podría ser otro dato reservado.
    .filter((field) => text(field.clave) && (VISIBLE_TYPES.has(text(field.tipo)) || field.tipo === SECRET_TYPE))
    .map((field) => ({
      clave: text(field.clave),
      etiqueta: text(field.etiqueta) || text(field.clave),
      tipo: text(field.tipo),
      ...(field.paso_id != null ? { paso_id: count(field.paso_id) } : {}),
    }));
}

export function mapForm(value: unknown, connection: { id: string; name: string }) {
  const form = raw(value);
  return {
    id: count(form.id),
    nombre: text(form.nombre),
    conexion: { id: connection.id, nombre: connection.name },
    pasos: list(form.pasos).map(raw).map((step) => ({ id: count(step.id), titulo: text(step.titulo) })),
    campos: mapFields(form.campos),
    etapas: list(form.etapas).map(raw).map((stage) => ({
      id: count(stage.id),
      nombre: text(stage.nombre),
      area: stage.area === 'soporte' ? 'soporte' : 'ventas',
      color: /^#[0-9a-f]{6}$/i.test(text(stage.color)) ? text(stage.color) : null,
      total: count(stage.total),
    })),
    vendedoras: list(form.vendedoras).map(person).filter((seller) => seller.correo),
  };
}
export type FormView = ReturnType<typeof mapForm>;

function mapValue(type: string, value: unknown): FieldValue {
  if (value === null || value === undefined) return null;
  if (type === 'archivo') {
    const file = raw(value);
    return text(file.nombre) ? { nombre: text(file.nombre), mime: text(file.mime), bytes: count(file.bytes) } : null;
  }
  if (Array.isArray(value)) return value.map(text).filter(Boolean);
  return ['string', 'number', 'boolean'].includes(typeof value) ? (value as string | number | boolean) : null;
}

export function mapResponse(value: unknown, connectionId: string, fields: FormField[], onLeak: (key: string) => void = () => undefined) {
  const item = raw(value);
  const data = raw(item.datos);
  const stage = raw(item.etapa);
  const system = item.sistema ? raw(item.sistema) : null;
  const visible = fields.filter((field) => field.tipo !== SECRET_TYPE);
  const secret = fields.filter((field) => field.tipo === SECRET_TYPE);
  for (const field of secret) if (field.clave in data) onLeak(field.clave);
  return {
    id: count(item.id),
    conexion_id: connectionId,
    formulario_id: count(item.formulario_id),
    version: count(item.version),
    titulo: text(item.titulo),
    telefono: textOrNull(item.telefono),
    datos: Object.fromEntries(visible.filter((field) => field.clave in data).map((field) => [field.clave, mapValue(field.tipo, data[field.clave])])) as Record<string, FieldValue>,
    etapa: item.etapa ? { id: count(stage.id), nombre: text(stage.nombre), desde: text(stage.desde) } : null,
    tomada_por: item.tomada_por ? person(item.tomada_por) : null,
    puede_mover_a: list(item.puede_mover_a).map(count),
    puede_tomar: item.puede_tomar === true,
    puede_soltar: item.puede_soltar === true,
    sistema: system ? { dominio: text(system.dominio), estado: text(system.estado) } : null,
    created_at: text(item.created_at),
    ...(item.historial !== undefined
      ? {
          // Solo si se recibió o no. Nunca el valor.
          secretos: Object.fromEntries(secret.map((field) => [field.clave, raw(item.secretos)[field.clave] === true])) as Record<string, boolean>,
          historial: list(item.historial).map(raw).map((entry) => ({ fecha: text(entry.fecha), quien: text(entry.quien), texto: text(entry.texto) })),
        }
      : {}),
  };
}
export type ResponseView = ReturnType<typeof mapResponse>;
