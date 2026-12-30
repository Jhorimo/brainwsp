import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { UserRole, WhatsAppProvider, type CrmConnection } from '@prisma/client';
import { AgentAccessService } from '../common/services/agent-access.service';
import type { JwtUser } from '../common/types/jwt-user';
import { findExistingContactWaId, normalizePhone } from '../common/utils/contact-identity';
import { PrismaService } from '../prisma/prisma.service';
import { CrmClientService, CrmConflict } from './crm-client.service';
import { mapForm, mapResponse, type FormField, type FormView } from './forms.mapper';

const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const CACHE_MS = 60_000;

// `insensitive` compara con ILIKE: sin esto, «_» o «%» en un correo harían de comodín.
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, '\\$&');

type Page = { data: unknown[]; total: number };

// Ventana hacia los formularios del CRM: nada de esto se guarda en BrainWSP. Quién ve y puede
// hacer qué lo decide el CRM en cada petición, según el correo del usuario.
@Injectable()
export class FormsService {
  private readonly logger = new Logger(FormsService.name);
  // Solo la definición de los campos (no datos de interesados), para saber cuáles son secretos.
  private readonly fields = new Map<string, { at: number; fields: FormField[] }>();
  // Solo para pintar el menú sin preguntar al CRM en cada cambio de página.
  private readonly access = new Map<string, { at: number; hasForms: boolean }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly crm: CrmClientService,
    private readonly agentAccess: AgentAccessService,
  ) {}

  // El correo sale de la base, no de la sesión: tiene que ser de un usuario activo.
  private async emailOf(user: JwtUser): Promise<string> {
    const found = await this.prisma.user.findFirst({
      where: { id: user.sub, companyId: user.companyId, active: true },
      select: { email: true, role: true, company: { select: { active: true, licenseRenewsAt: true } } },
    });
    if (!found) throw new UnauthorizedException('Usuario desactivado');
    if (!found.company.active) throw new ForbiddenException('La empresa está suspendida');
    // Misma regla que ModuleAccessGuard: con la licencia vencida no se entra a ningún módulo.
    if (found.role !== UserRole.SUPERADMIN && found.company.licenseRenewsAt && found.company.licenseRenewsAt < new Date()) throw new ForbiddenException('La licencia de la empresa venció');
    return found.email.toLowerCase();
  }

  // Las conexiones son de la plataforma; cada quien usa solo las de los CRM que habilitaron su
  // cuenta (ver checkUser), esté en la empresa que esté.
  private connections(userId: string) {
    return this.prisma.crmConnection.findMany({ where: { active: true, users: { some: { userId } } }, orderBy: { createdAt: 'asc' } });
  }

  private async context(user: JwtUser, connectionId: string) {
    const [email, connection] = await Promise.all([
      this.emailOf(user),
      this.prisma.crmConnection.findFirst({ where: { id: connectionId, active: true, users: { some: { userId: user.sub } } } }),
    ]);
    if (!connection) throw new NotFoundException('Ya no está disponible');
    return { email, connection };
  }

  private async loadForms(connection: CrmConnection, email: string): Promise<FormView[]> {
    const { data } = await this.crm.json<{ data?: unknown[] }>(connection, email, '/formularios');
    const forms = (Array.isArray(data) ? data : []).map((form) => mapForm(form, connection));
    for (const form of forms) this.fields.set(`${connection.id}:${form.id}`, { at: Date.now(), fields: form.campos });
    return forms;
  }

  private async fieldsOf(connection: CrmConnection, email: string, formId: number): Promise<FormField[]> {
    const cached = this.fields.get(`${connection.id}:${formId}`);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.fields;
    return (await this.loadForms(connection, email)).find((form) => form.id === formId)?.campos ?? [];
  }

  // Los dos CRM se consultan a la vez; si uno no contesta, el otro sigue.
  async list(user: JwtUser) {
    const connections = await this.connections(user.sub);
    const email = await this.emailOf(user);
    const results = await Promise.allSettled(connections.map((connection) => this.loadForms(connection, email)));
    return {
      formularios: results.flatMap((result) => (result.status === 'fulfilled' ? result.value : [])),
      sin_conexion: connections.filter((_, i) => results[i].status === 'rejected').map(({ id, name }) => ({ id, nombre: name })),
    };
  }

  // null = algún CRM no contestó y no se sabe: el menú se queda como estaba.
  async hasForms(user: JwtUser): Promise<{ hasForms: boolean | null }> {
    // Casi nadie está enlazado: esa respuesta no sale de la base y el CRM no se entera de su correo.
    if (!(await this.prisma.crmConnectionUser.count({ where: { userId: user.sub, connection: { active: true } } }))) return { hasForms: false };
    const cached = this.access.get(user.sub);
    if (cached && Date.now() - cached.at < CACHE_MS) return { hasForms: cached.hasForms };
    const result = await this.list(user).catch((error) => {
      if (error instanceof ForbiddenException) return null;
      throw error;
    });
    if (!result) return { hasForms: false };
    const { formularios, sin_conexion } = result;
    if (!formularios.length && sin_conexion.length) return { hasForms: null };
    this.access.set(user.sub, { at: Date.now(), hasForms: formularios.length > 0 });
    return { hasForms: formularios.length > 0 };
  }

  async responses(user: JwtUser, connectionId: string, formId: number, query: { q?: string; tomada?: string }) {
    const { email, connection } = await this.context(user, connectionId);
    const params = new URLSearchParams({ per_page: String(PAGE_SIZE) });
    if (query.q?.trim()) params.set('q', query.q.trim().slice(0, 100));
    if (query.tomada === 'libres' || query.tomada === 'mias') params.set('tomada', query.tomada);
    const page = (n: number) => this.crm.json<Page>(connection, email, `/formularios/${formId}/respuestas?${params}&page=${n}`);

    const [fields, first] = await Promise.all([this.fieldsOf(connection, email, formId), page(1)]);
    const pages = Math.min(MAX_PAGES, Math.ceil(first.total / PAGE_SIZE));
    const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => page(i + 2)));
    // Si algo llega entre una página y otra, una misma respuesta puede venir en dos.
    const byId = new Map([first, ...rest].flatMap((p) => p.data).map((item) => {
      const view = this.view(connection, fields, item);
      return [view.id, view];
    }));
    return { data: [...byId.values()], total: first.total };
  }

  async detail(user: JwtUser, connectionId: string, id: number) {
    const { email, connection } = await this.context(user, connectionId);
    const { data } = await this.crm.json<{ data: { formulario_id: number } }>(connection, email, `/respuestas/${id}`);
    return this.view(connection, await this.fieldsOf(connection, email, Number(data.formulario_id)), data);
  }

  async act(user: JwtUser, connectionId: string, id: number, action: 'tomar' | 'soltar' | 'pasar' | 'etapa', body: object) {
    const { email, connection } = await this.context(user, connectionId);
    const render = async (data: unknown) => this.view(connection, await this.fieldsOf(connection, email, Number((data as { formulario_id?: number })?.formulario_id)), data);
    try {
      const { data } = await this.crm.json<{ data: unknown }>(connection, email, `/respuestas/${id}/${action}`, { method: action === 'etapa' ? 'PUT' : 'POST', body });
      return await render(data);
    } catch (error) {
      if (error instanceof CrmConflict) throw new ConflictException({ message: error.message, motivo: error.reason, data: await render(error.data) });
      throw error;
    }
  }

  async file(user: JwtUser, connectionId: string, id: number, key: string) {
    const { email, connection } = await this.context(user, connectionId);
    return this.crm.fetch(connection, email, `/respuestas/${id}/archivos/${encodeURIComponent(key)}`);
  }

  // Chat más reciente que ya existe con ese número. El teléfono lo da el CRM, no el navegador.
  async chat(user: JwtUser, connectionId: string, id: number): Promise<{ id: string | null; otroDepartamento: boolean }> {
    const none = { id: null, otroDepartamento: false };
    const { telefono } = await this.detail(user, connectionId, id);
    const phone = normalizePhone(telefono ?? '');
    if (!phone) return none;
    const waId = await findExistingContactWaId(this.prisma, user.companyId, phone);
    if (!waId) return none;
    const conversations = await this.prisma.conversation.findMany({
      where: { companyId: user.companyId, contact: { waId }, instance: { active: true, provider: { not: WhatsAppProvider.CLIENERA_CHAT } } },
      select: { id: true, departmentId: true },
      orderBy: { lastMessageAt: 'desc' },
    });
    // Mismo límite que la bandeja: un agente solo ve sus departamentos y lo que no tiene ninguno.
    const departments = user.role === UserRole.AGENT ? (await this.agentAccess.getAgentAccess(user.sub)).departmentIds : null;
    const allowed = conversations.find((c) => !departments || !c.departmentId || departments.includes(c.departmentId));
    return { id: allowed?.id ?? null, otroDepartamento: !allowed && conversations.length > 0 };
  }

  private view(connection: CrmConnection, fields: FormField[], item: unknown) {
    return mapResponse(item, connection.id, fields, (key) => this.logger.error(`CRM ${connection.id} envió el campo secreto «${key}»; se descartó`));
  }

  // El CRM comprueba un correo exacto al enlazar a una vendedora. No dice por qué no sirve, ni su
  // empresa: aquí hay clientes que no son del dueño del CRM. Solo con `habilitar` (al guardar el
  // enlace en el CRM) esa cuenta empieza a poder entrar; mirar la ficha no habilita a nadie.
  async checkUser(connectionId: string, correo: string, habilitar: boolean) {
    // El correo es único, pero la base distingue mayúsculas: si dos cuentas solo difieren en eso,
    // no se elige una.
    const users = await this.prisma.user.findMany({
      where: { email: { equals: escapeLike(correo.trim()), mode: 'insensitive' }, active: true, company: { active: true } },
      select: { id: true, name: true },
      take: 2,
    });
    if (users.length !== 1) return { data: { existe: false, nombre: null, habilitado: false } };
    const link = { connectionId, userId: users[0].id };
    if (habilitar) {
      await this.prisma.crmConnectionUser.createMany({ data: [link], skipDuplicates: true });
      this.access.delete(link.userId);
    }
    const habilitado = habilitar || (await this.prisma.crmConnectionUser.count({ where: link })) > 0;
    return { data: { existe: true, nombre: users[0].name, habilitado } };
  }
}
