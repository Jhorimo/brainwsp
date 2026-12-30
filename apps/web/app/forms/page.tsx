'use client';

// Ventana a los formularios del CRM: aquí no se guarda nada. Qué se puede mover, tomar o soltar lo
// dice el CRM en cada respuesta (puede_*), este panel no repite esas reglas.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { DndContext, PointerSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import { ArrowRightLeft, ClipboardList, Download, Eye, Hand, Kanban, Lock, MessageCircle, MoreVertical, Search, Table2, Undo2, X } from 'lucide-react';
import { AppShell } from '@/components/app-shell';
import { useConfirm } from '@/components/confirm-provider';
import { API_URL, clearAuthSession, getStoredUser, getToken } from '@/lib/api';

type Stage = { id: number; nombre: string; area: 'ventas' | 'soporte'; color: string | null; total: number };
type Field = { clave: string; etiqueta: string; tipo: string; paso_id?: number };
type FileValue = { nombre: string; mime: string; bytes: number };
type Value = string | number | boolean | string[] | FileValue | null | undefined;
type Seller = { correo: string; nombre: string };
type Connection = { id: string; nombre: string };
// Cada CRM (Braintech, Onclick) numera lo suyo: un id solo es único junto con su conexión.
type Form = { id: number; nombre: string; conexion: Connection; pasos: { id: number; titulo: string }[]; campos: Field[]; etapas: Stage[]; vendedoras: Seller[] };
type Item = {
  id: number; conexion_id: string; formulario_id: number; version: number; titulo: string; telefono: string | null; datos: Record<string, Value>;
  etapa: { id: number; nombre: string; desde: string } | null; tomada_por: Seller | null;
  puede_mover_a: number[]; puede_tomar: boolean; puede_soltar: boolean; created_at: string;
  sistema: { dominio: string; estado: string } | null;
  secretos?: Record<string, boolean>;
  historial?: { fecha: string; quien: string; texto: string }[];
};
type Line = { id: string; name: string; status: string; provider: string };
type Filter = '' | 'libres' | 'mias';

const STAGE_COLOR = '#6b8afd';

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data?: Item) { super(message); }
}

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch { throw new ApiError('No se pudo conectar con el servidor. Revisa tu conexión a internet e intenta de nuevo.', 0); }
  if (response.status === 401) clearAuthSession();
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(json.message || 'No se pudo completar la acción', response.status, json.data);
  return json as T;
}

const isFile = (value: Value): value is FileValue => !!value && typeof value === 'object' && !Array.isArray(value);
const textOf = (value: Value) => Array.isArray(value) ? value.join(', ') : value == null || isFile(value) || value === '' ? '—' : String(value);
const initialsOf = (name: string) => name.split(' ').filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase();
const pillStyle = (color: string) => ({ color: `color-mix(in srgb, ${color} var(--user-color-weight), var(--text))`, borderColor: `${color}55`, background: `${color}18` });

function ago(iso: string) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return 'Ahora';
  if (minutes < 60) return `Hace ${minutes} min`;
  if (minutes < 1440) return `Hace ${Math.floor(minutes / 60)} h`;
  return `Hace ${Math.floor(minutes / 1440)} d`;
}

// «¿Quién te asesoró?»: si esa persona no tiene acceso, el CRM deja la respuesta libre. El nombre
// que eligió el cliente se ve igual, para que quien la tome sepa con quién habló.
const advisorOf = (item: Item, fields: Field[]) => {
  const field = item.tomada_por ? undefined : fields.find((f) => f.tipo === 'vendedor' && item.datos[f.clave]);
  return field ? `Asesoró: ${textOf(item.datos[field.clave])}` : '';
};

function Owner({ item, me }: { item: Item; me: string }) {
  if (!item.tomada_por) return <span className="kanban-card-assignee-name">Libre</span>;
  return (
    <span className="kanban-card-assignee" title={item.tomada_por.nombre}>
      <span className="kanban-card-avatar">{initialsOf(item.tomada_por.nombre)}</span>
      <span className="kanban-card-assignee-name">{item.tomada_por.correo === me ? 'Tú' : item.tomada_por.nombre}</span>
    </span>
  );
}

type Actions = { open: (item: Item) => void; pass: (item: Item) => void; take: (item: Item) => void; release: (item: Item) => void; chat: (item: Item) => void };

function FieldValue({ field, item }: { field: Field; item: Item }) {
  const value = item.datos[field.clave];
  const style = { fontSize: 12, overflowWrap: 'anywhere' as const };
  if (field.tipo === 'secreto') {
    const ending = /^(clave|contraseña)/i.test(field.etiqueta) ? 'a' : 'o';
    return <span style={{ ...style, display: 'flex', alignItems: 'center', gap: 5 }}><Lock size={12} />{item.secretos?.[field.clave] ? 'Recibid' : 'No enviad'}{ending}</span>;
  }
  if (isFile(value)) {
    const url = `${API_URL}${pathOf(item)}/files/${encodeURIComponent(field.clave)}?token=${encodeURIComponent(getToken())}`;
    return (
      <span style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <img src={url} alt={field.etiqueta} style={{ maxWidth: 120, maxHeight: 80, objectFit: 'contain', borderRadius: 6 }} />
        <a className="button small" href={`${url}&download=1`}><Download size={13} />Descargar</a>
      </span>
    );
  }
  if (field.tipo === 'enlace' && typeof value === 'string' && /^https?:\/\//i.test(value)) {
    return <a style={style} href={value} target="_blank" rel="noopener noreferrer">{value}</a>;
  }
  return <span style={style}>{textOf(value)}</span>;
}

function RowMenu({ item, actions }: { item: Item; actions: Actions }) {
  const root = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState<{ top: number; right: number } | null>(null);
  useEffect(() => {
    if (!position) return;
    const close = () => setPosition(null);
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) close(); };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('scroll', close, true);
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('scroll', close, true); };
  }, [position]);
  return (
    <span ref={root} onPointerDown={(e) => e.stopPropagation()}>
      <button
        className="icon-button ghost small" aria-label="Opciones"
        onClick={(e) => {
          e.stopPropagation();
          const box = e.currentTarget.getBoundingClientRect();
          setPosition(position ? null : { top: box.bottom + 4, right: window.innerWidth - box.right });
        }}
      ><MoreVertical size={15} /></button>
      {position && (
        <div className="chat-quick-menu" onClick={(e) => { e.stopPropagation(); setPosition(null); }} style={{ position: 'fixed', top: position.top, right: position.right, zIndex: 40 }}>
          <button onClick={() => actions.open(item)}><Eye size={14} />Ver</button>
          {item.telefono && <button onClick={() => actions.chat(item)}><MessageCircle size={14} />Abrir chat</button>}
          {item.puede_tomar && <button onClick={() => actions.take(item)}><Hand size={14} />Tomar</button>}
          {item.puede_soltar && <button onClick={() => actions.pass(item)}><ArrowRightLeft size={14} />Pasar</button>}
          {item.puede_soltar && <button onClick={() => actions.release(item)}><Undo2 size={14} />Soltar</button>}
        </div>
      )}
    </span>
  );
}

function Card({ item, me, actions, listFields, advisor }: { item: Item; me: string; actions: Actions; listFields: Field[]; advisor: string }) {
  const blocked = !item.puede_mover_a.length;
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: item.id, disabled: blocked });
  return (
    <div
      ref={setNodeRef} {...listeners} {...attributes} className="kanban-card" onClick={() => actions.open(item)}
      style={{ transform: CSS.Translate.toString(transform), opacity: isDragging ? 0.35 : 1, cursor: blocked ? 'pointer' : undefined }}
    >
      <div className="kanban-card-title-row"><strong>{item.titulo}</strong><RowMenu item={item} actions={actions} /></div>
      {listFields.map((f) => item.datos[f.clave] && <span className="kanban-card-meta" key={f.clave}>{textOf(item.datos[f.clave])}</span>)}
      {advisor && <span className="kanban-card-meta">{advisor}</span>}
      <div className="kanban-card-footer">
        {item.puede_tomar
          ? <button className="button small" style={{ height: 26, fontSize: 10 }} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); actions.take(item); }}>Tomar</button>
          : <Owner item={item} me={me} />}
        <span className="kanban-card-probability">{ago(item.etapa?.desde || item.created_at)}</span>
      </div>
    </div>
  );
}

function Column({ stage, items, dragging, children }: { stage: Stage; items: number; dragging: Item | null; children: React.ReactNode }) {
  const allowed = !dragging || dragging.etapa?.id === stage.id || dragging.puede_mover_a.includes(stage.id);
  const { setNodeRef, isOver } = useDroppable({ id: stage.id, disabled: !allowed });
  return (
    <div className={`kanban-column ${isOver && allowed ? 'over' : ''}`} style={{ flex: '1 0 230px', opacity: allowed ? 1 : 0.45 }}>
      <div className="kanban-column-header" style={{ borderColor: stage.color || STAGE_COLOR }}>
        <span>{stage.nombre}{stage.area === 'soporte' && <span className="row-sub" style={{ display: 'inline', marginLeft: 6, fontWeight: 600 }}>Soporte</span>}</span>
        <span className="kanban-count">{items}</span>
      </div>
      <div ref={setNodeRef} className="kanban-column-body">{children}</div>
    </div>
  );
}

const keyOf = (form: Form) => `${form.conexion.id}:${form.id}`;
const pathOf = (item: Item) => `/forms/${item.conexion_id}/responses/${item.id}`;

export default function FormsPage() {
  const confirm = useConfirm();
  const router = useRouter();
  const [me, setMe] = useState('');
  const [forms, setForms] = useState<Form[] | null>(null);
  const [formKey, setFormKey] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [total, setTotal] = useState(0);
  const [view, setView] = useState<'tablero' | 'tabla'>('tablero');
  const [filter, setFilter] = useState<Filter>('');
  const [q, setQ] = useState('');
  const [error, setError] = useState('');
  const [offline, setOffline] = useState<Connection[]>([]);
  const [detail, setDetail] = useState<Item | null>(null);
  const [dragging, setDragging] = useState<Item | null>(null);
  const [passing, setPassing] = useState<{ item: Item; correo: string } | null>(null);
  const [linePick, setLinePick] = useState<{ item: Item; lines: Line[] } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const form = forms?.find((f) => keyOf(f) === formKey) ?? null;
  const manyCrms = new Set(forms?.map((f) => f.conexion.id)).size > 1;
  const formLabel = (f: Form) => manyCrms ? `${f.conexion.nombre} · ${f.nombre}` : f.nombre;
  // En la tarjeta y la tabla, la primera opción del formulario (en el inicial, el plan).
  const listFields = useMemo(() => form?.campos.filter((f) => f.tipo === 'opcion').slice(0, 1) ?? [], [form]);

  const groups = useMemo(() => {
    if (!form) return [];
    const steps = form.pasos.map((step) => ({ ...step, campos: form.campos.filter((f) => f.paso_id === step.id) }));
    const known = new Set(form.pasos.map((step) => step.id));
    const loose = form.campos.filter((f) => f.paso_id === undefined || !known.has(f.paso_id));
    return [...steps, ...(loose.length ? [{ id: 0, titulo: '', campos: loose }] : [])].filter((step) => step.campos.length);
  }, [form]);

  useEffect(() => { setMe(String(getStoredUser<{ email?: string }>().email || '').toLowerCase()); }, []);
  useEffect(() => { try { if (localStorage.getItem('brainwsp_forms_view') === 'tabla') setView('tabla'); } catch {} }, []);
  const changeView = (next: 'tablero' | 'tabla') => { setView(next); try { localStorage.setItem('brainwsp_forms_view', next); } catch {} };

  const formsRef = useRef<Form[] | null>(null);
  // Si se busca o se cambia de formulario con una lectura en curso, solo vale la última.
  const turnRef = useRef(0);
  const load = useCallback(async () => {
    const turn = ++turnRef.current;
    try {
      const { formularios, sin_conexion } = await call<{ formularios: Form[]; sin_conexion: Connection[] }>('/forms');
      if (turn !== turnRef.current) return;
      const down = new Set(sin_conexion.map((c) => c.id));
      // Un CRM caído no quita de la pantalla lo que ya se veía ni afecta al otro.
      const list = [...formularios, ...(formsRef.current ?? []).filter((f) => down.has(f.conexion.id))];
      const current = list.find((f) => keyOf(f) === formKey) ?? list[0] ?? null;
      formsRef.current = list;
      setForms(list);
      setOffline(sin_conexion);
      if (!current) { setItems([]); return; }
      if (keyOf(current) !== formKey) { setFormKey(keyOf(current)); return; }
      if (down.has(current.conexion.id)) return;
      const params = new URLSearchParams();
      if (q.trim()) params.set('q', q.trim());
      if (filter) params.set('tomada', filter);
      const page = await call<{ data: Item[]; total: number }>(`/forms/${current.conexion.id}/${current.id}/responses?${params}`);
      if (turn !== turnRef.current) return;
      setItems(page.data);
      setTotal(page.total);
    } catch (err) {
      if (turn !== turnRef.current) return;
      if (err instanceof ApiError && err.status === 401) { router.replace('/login'); return; }
      setError(err instanceof Error ? err.message : 'No se pudieron cargar los formularios');
    }
  }, [formKey, q, filter, router]);
  useEffect(() => { const t = setTimeout(() => void load(), 250); return () => clearTimeout(t); }, [load]);

  // Se relee cada minuto y al volver a la pestaña.
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; });
  const detailPath = detail ? pathOf(detail) : '';
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      void loadRef.current();
      if (detailPath) call<Item>(detailPath).then(setDetail).catch((err) => { if (err.status === 404) setDetail(null); });
    };
    document.addEventListener('visibilitychange', refresh);
    const timer = setInterval(refresh, 60_000);
    return () => { document.removeEventListener('visibilitychange', refresh); clearInterval(timer); };
  }, [detailPath]);

  useEffect(() => { if (!error) return; const t = setTimeout(() => setError(''), 6000); return () => clearTimeout(t); }, [error]);

  const run = async (path: string, method: string, body: unknown) => {
    setError('');
    // La respuesta trae cómo quedó, también cuando otra persona se adelantó (409).
    const apply = (next: Item) => {
      setItems((current) => current.map((i) => i.id === next.id ? next : i));
      if (detailPath === pathOf(next)) setDetail(next);
    };
    try {
      apply(await call<Item>(path, method, body));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo completar la acción');
      if (err instanceof ApiError && err.data) apply(err.data);
      if (err instanceof ApiError && err.status === 404) setDetail(null);
    }
    await load();
  };

  const move = async (item: Item, stageId: number) => {
    const stage = form?.etapas.find((s) => s.id === stageId);
    if (!stage || stage.id === item.etapa?.id) return;
    if (stage.area === 'soporte' && !(await confirm(`${item.titulo} pasa a soporte para crear su sistema.`, { title: 'Entregar a soporte', confirmText: 'Entregar', danger: false }))) return;
    setItems((current) => current.map((i) => i.id === item.id ? { ...i, etapa: { id: stage.id, nombre: stage.nombre, desde: new Date().toISOString() } } : i));
    await run(`${pathOf(item)}/stage`, 'PUT', { etapa_id: stageId, version: item.version });
  };

  const openChat = async (item: Item, lineId?: string) => {
    try {
      if (!lineId) {
        const found = await call<{ id: string | null; otroDepartamento: boolean }>(`${pathOf(item)}/chat`);
        if (found.id) { router.push(`/conversations?id=${found.id}`); return; }
        if (found.otroDepartamento) { setError('Ese chat lo atiende otro departamento'); return; }
        const lines = (await call<Line[]>('/conversations/lines')).filter((l) => l.status === 'CONNECTED' && l.provider !== 'CLIENERA_CHAT');
        if (!lines.length) { setError('No hay una línea de WhatsApp conectada'); return; }
        if (lines.length > 1) { setLinePick({ item, lines }); return; }
        lineId = lines[0].id;
      }
      const chat = await call<{ id: string }>('/conversations/open', 'POST', { instanceId: lineId, phone: item.telefono, name: item.titulo });
      router.push(`/conversations?id=${chat.id}`);
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo abrir el chat'); }
  };

  const actions: Actions = {
    open: (item) => { call<Item>(pathOf(item)).then(setDetail).catch((err) => setError(err.message)); },
    pass: (item) => setPassing({ item, correo: '' }),
    take: (item) => void run(`${pathOf(item)}/take`, 'POST', { version: item.version }),
    release: (item) => void run(`${pathOf(item)}/release`, 'POST', { version: item.version }),
    chat: (item) => void openChat(item),
  };

  const onDragEnd = (event: DragEndEvent) => {
    setDragging(null);
    const item = items.find((i) => i.id === event.active.id);
    if (item && event.over) void move(item, Number(event.over.id));
  };

  const stageSelect = (item: Item) => {
    const stage = form?.etapas.find((s) => s.id === item.etapa?.id);
    const options = form?.etapas.filter((s) => s.id === item.etapa?.id || item.puede_mover_a.includes(s.id)) ?? [];
    return (
      <select className="status-select" aria-label="Etapa" disabled={!item.puede_mover_a.length} style={pillStyle(stage?.color || STAGE_COLOR)} value={item.etapa?.id ?? ''} onChange={(e) => void move(item, Number(e.target.value))}>
        {!item.etapa && <option value="">Sin etapa</option>}
        {options.map((s) => <option value={s.id} key={s.id}>{s.nombre}</option>)}
      </select>
    );
  };

  return (
    <AppShell title="Formularios">
      {offline.map((c) => <div className="error-box" key={c.id}>Sin conexión con {c.nombre}. Se reintenta solo.</div>)}
      {error && <div className="error-box">{error}</div>}

      {forms && !forms.length && !offline.length && (
        <section className="table-card"><div className="empty-state"><div><ClipboardList size={22} /><strong>Sin formularios</strong></div></div></section>
      )}

      {form && (
        <>
          <div className="searchbox-row" style={{ marginBottom: 16, flexWrap: 'wrap' }}>
            {forms!.length > 1
              ? <select className="status-select" aria-label="Formulario" style={{ height: 40 }} value={formKey} onChange={(e) => { setItems([]); setFormKey(e.target.value); }}>{forms!.map((f) => <option value={keyOf(f)} key={keyOf(f)}>{formLabel(f)}</option>)}</select>
              : <strong style={{ fontSize: 13 }}>{form.nombre}</strong>}
            <div className="searchbox"><Search size={16} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar" /></div>
            {([['', 'Todos'], ['libres', 'Libres'], ['mias', 'Míos']] as [Filter, string][]).map(([key, label]) => (
              <button key={key} className={`chat-quick-tab ${filter === key ? 'active' : ''}`} onClick={() => setFilter(key)}>{label}</button>
            ))}
            <button className={`chat-quick-tab chat-quick-tab-icon ${view === 'tablero' ? 'active' : ''}`} title="Tablero" aria-label="Tablero" onClick={() => changeView('tablero')}><Kanban size={14} /></button>
            <button className={`chat-quick-tab chat-quick-tab-icon ${view === 'tabla' ? 'active' : ''}`} title="Tabla" aria-label="Tabla" onClick={() => changeView('tabla')}><Table2 size={14} /></button>
          </div>

          {total > items.length && <p className="row-sub" style={{ marginBottom: 12 }}>Se muestran los {items.length} más recientes de {total}. Usa el buscador para ver otros.</p>}

          {view === 'tablero' ? (
            <DndContext sensors={sensors} onDragStart={(e) => setDragging(items.find((i) => i.id === e.active.id) ?? null)} onDragCancel={() => setDragging(null)} onDragEnd={onDragEnd}>
              <div className="kanban-board">
                {form.etapas.map((stage) => {
                  const own = items.filter((i) => i.etapa?.id === stage.id);
                  return (
                    <Column key={stage.id} stage={stage} items={own.length} dragging={dragging}>
                      {own.map((item) => <Card key={item.id} item={item} me={me} actions={actions} listFields={listFields} advisor={advisorOf(item, form.campos)} />)}
                    </Column>
                  );
                })}
              </div>
            </DndContext>
          ) : (
            <section className="table-card">
              <table>
                <thead><tr><th>Interesado</th>{listFields.map((f) => <th key={f.clave}>{f.etiqueta}</th>)}<th>Etapa</th><th>Vendedora</th><th>Llegó</th><th></th></tr></thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id} style={{ cursor: 'pointer' }} onClick={() => actions.open(item)}>
                      <td><span className="row-main">{item.titulo}</span>{item.telefono && <span className="row-sub">{item.telefono}</span>}</td>
                      {listFields.map((f) => <td key={f.clave}>{textOf(item.datos[f.clave])}</td>)}
                      <td onClick={(e) => e.stopPropagation()}>{stageSelect(item)}</td>
                      <td>{item.puede_tomar ? <button className="button small" onClick={(e) => { e.stopPropagation(); actions.take(item); }}>Tomar</button> : <Owner item={item} me={me} />}{advisorOf(item, form.campos) && <span className="row-sub">{advisorOf(item, form.campos)}</span>}</td>
                      <td>{ago(item.created_at)}</td>
                      <td style={{ textAlign: 'right' }}><RowMenu item={item} actions={actions} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!items.length && <div className="empty-state"><div><ClipboardList size={22} /><strong>Sin respuestas</strong></div></div>}
            </section>
          )}
        </>
      )}

      {detail && (
        <div className="modal-backdrop" onClick={() => setDetail(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close" aria-label="Cerrar" onClick={() => setDetail(null)}><X size={15} /></button>
            <div className="modal-header"><h2>{detail.titulo}</h2><p>{ago(detail.created_at)}</p></div>
            <div className="modal-body">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>{stageSelect(detail)}<Owner item={detail} me={me} /></div>
              {detail.sistema && <div className="field" style={{ marginBottom: 16 }}><label>Sistema</label><span style={{ fontSize: 12 }}>{detail.sistema.dominio}</span></div>}
              {groups.map((group) => (
                <div key={group.id} style={{ marginBottom: 18 }}>
                  {group.titulo && <strong style={{ display: 'block', fontSize: 12, marginBottom: 10 }}>{group.titulo}</strong>}
                  <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 14 }}>
                    {group.campos.map((f) => <div className="field" key={f.clave}><label>{f.etiqueta}</label><FieldValue field={f} item={detail} /></div>)}
                  </div>
                </div>
              ))}
              <div className="field" style={{ marginTop: 18 }}><label>Historial</label></div>
              {detail.historial?.map((h, i) => <div key={i} style={{ fontSize: 11, padding: '5px 0' }}><strong>{h.quien}</strong> {h.texto}<span className="row-sub" style={{ display: 'inline', marginLeft: 8 }}>{ago(h.fecha)}</span></div>)}
            </div>
            <div className="modal-actions">
              {detail.puede_soltar && <button className="button" onClick={() => actions.release(detail)}>Soltar</button>}
              {detail.puede_soltar && <button className="button" onClick={() => actions.pass(detail)}>Pasar</button>}
              {detail.telefono && <button className="button" onClick={() => actions.chat(detail)}><MessageCircle size={15} />Abrir chat</button>}
              {detail.puede_tomar && <button className="button primary" onClick={() => actions.take(detail)}>Tomar</button>}
            </div>
          </div>
        </div>
      )}

      {passing && (
        <div className="modal-backdrop" onClick={() => setPassing(null)}>
          <div className="modal confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header"><h2>Pasar {passing.item.titulo}</h2></div>
            <div className="modal-body">
              <div className="field"><label htmlFor="pasar-a">Vendedora</label>
                <select id="pasar-a" value={passing.correo} onChange={(e) => setPassing({ ...passing, correo: e.target.value })}>
                  <option value="">Elige</option>
                  {form?.vendedoras.filter((v) => v.correo !== me).map((v) => <option value={v.correo} key={v.correo}>{v.nombre}</option>)}
                </select>
              </div>
            </div>
            <div className="modal-actions">
              <button className="button" onClick={() => setPassing(null)}>Cancelar</button>
              <button className="button primary" disabled={!passing.correo} onClick={() => { const { item, correo } = passing; setPassing(null); void run(`${pathOf(item)}/pass`, 'POST', { correo, version: item.version }); }}>Pasar</button>
            </div>
          </div>
        </div>
      )}

      {linePick && (
        <div className="modal-backdrop" onClick={() => setLinePick(null)}>
          <div className="modal confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header"><h2>Línea de WhatsApp</h2></div>
            <div className="modal-body" style={{ display: 'grid', gap: 8 }}>
              {linePick.lines.map((l) => <button className="button" key={l.id} onClick={() => void openChat(linePick.item, l.id)}>{l.name}</button>)}
            </div>
            <div className="modal-actions"><button className="button" onClick={() => setLinePick(null)}>Cancelar</button></div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
