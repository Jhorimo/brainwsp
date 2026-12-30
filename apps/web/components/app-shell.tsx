'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { BrandIcon } from './brand-mark';
import { ThemeToggle } from './theme-toggle';
import { AppointmentsBell } from './appointments-bell';
import { usePathname, useRouter } from 'next/navigation';
import {
  AlertTriangle,
  Bot,
  Building2,
  CalendarDays,
  Check,
  ChevronDown,
  ClipboardList,
  Copy,
  CreditCard,
  Eye,
  EyeOff,
  Handshake,
  Kanban,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  LayoutTemplate,
  Lightbulb,
  Lock,
  LogOut,
  Menu,
  MessageSquareText,
  Minus,
  Settings,
  ShieldCheck,
  User,
  UserPlus,
  Monitor,
  Users,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { IncomingCallProvider } from './incoming-call-provider';
import { WhatsAppCallToast } from './whatsapp-call-toast';
import { Protected } from './protected';
import { WhatsAppStatusToast } from './whatsapp-status-toast';
import { API_URL, apiFetch, clearAuthSession, getStoredCompany, getStoredUser, isImpersonating, stopImpersonation, updateStoredCompany, updateStoredUser } from '@/lib/api';
import { ALL_MODULE_KEYS, MODULE_TREE } from '@/lib/modules';
import { APP_VERSION } from '@/lib/version';

type MasterCredential = {
  id: string;
  name: string;
  appKey: string;
  hasAuthKey: boolean;
  authKey?: string;
};

const GATEWAY_BASE_URL = API_URL.replace(/\/api\/?$/, '');

function personInitialsOf(name: string) {
  return name.split(' ').filter(Boolean).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || 'U';
}

const roleLabels: Record<string, string> = {
  SUPERADMIN: 'Super administrador',
  OWNER: 'Propietario',
  ADMIN: 'Administrador',
  SUPERVISOR: 'Supervisor',
  AGENT: 'Agente',
};

const navigation = [
  { href: '/dashboard', label: 'Dashboard', icon: LayoutDashboard, module: 'dashboard' },
  // Conversaciones va justo después del Dashboard (no dentro del grupo "CRM" de abajo) porque
  // es la página que un agente abre todo el día — el chat en vivo, el corazón del producto —
  // no algo de uso ocasional como el resto de items de esta lista.
  { href: '/conversations', label: 'Conversaciones', icon: MessageSquareText, module: 'conversations' },
  { href: '/forms', label: 'Formularios', icon: ClipboardList, module: 'forms' },
  { href: '/instances', label: 'WhatsApp', icon: Wifi, module: 'instances' },
  { href: '/automations', label: 'Automatizaciones', icon: Zap, module: 'automations-flows' },
  { href: '/automations/templates', label: 'Galería de Plantillas', icon: LayoutTemplate, module: 'automations-templates' },
  { href: '/team', label: 'Equipo y agentes', icon: Users, module: 'team' },
  { href: '/incidents', label: 'Incidencias', icon: AlertTriangle, module: 'incidents' },
  { href: '/api-settings', label: 'API e integraciones', icon: KeyRound, module: 'api-settings' },
  { href: '/feedback', label: 'Sugerencias y reportes', icon: Lightbulb, module: 'feedback' },
];

const crmNavigation = [
  { href: '/calendar', label: 'Calendario', icon: CalendarDays, module: 'calendar' },
  { href: '/crm/leads', label: 'Prospectos', icon: UserPlus, module: 'crm-leads' },
  { href: '/crm/deals', label: 'Tratos', icon: Handshake, module: 'crm-deals' },
  { href: '/crm/pipelines', label: 'Pipelines', icon: Kanban, module: 'crm-pipelines' },
];

// Secciones del modal "Mi perfil y configuración" (menú lateral). managerOnly = solo
// propietario/administrador; un agente solo ve "Mi cuenta".
type ProfileSectionKey = 'perfil' | 'seguridad' | 'empresa' | 'mensajes' | 'modulos' | 'integracion';
const PROFILE_SECTIONS: { key: ProfileSectionKey; label: string; desc: string; icon: typeof User; group: 'cuenta' | 'empresa'; managerOnly?: boolean }[] = [
  { key: 'perfil', label: 'Perfil', desc: 'Tu nombre y datos de acceso a BrainWSP.', icon: User, group: 'cuenta' },
  { key: 'seguridad', label: 'Seguridad', desc: 'Cambia la contraseña de tu cuenta.', icon: ShieldCheck, group: 'cuenta' },
  { key: 'empresa', label: 'Empresa', desc: 'Nombre y teléfono de contacto de tu empresa.', icon: Building2, group: 'empresa', managerOnly: true },
  { key: 'mensajes', label: 'Mensajes', desc: 'Cómo salen los mensajes que envía tu equipo.', icon: MessageSquareText, group: 'empresa', managerOnly: true },
  { key: 'modulos', label: 'Plan y módulos', desc: 'Lo que incluye tu plan actual. Lo bloqueado se activa subiendo de plan desde "Mi Plan".', icon: LayoutGrid, group: 'empresa', managerOnly: true },
  { key: 'integracion', label: 'Integración BrainPOS', desc: 'Credencial maestra para conectar BrainPOS.', icon: KeyRound, group: 'empresa', managerOnly: true },
];

export function AppShell({ title, subtitle, children, actions }: { title: string; subtitle?: string; children: React.ReactNode; actions?: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [identity, setIdentity] = useState({ company: 'Empresa', role: 'Usuario', initials: 'BW', personInitials: 'U', name: '', email: '' });
  const [profileModal, setProfileModal] = useState(false);
  const [profileTab, setProfileTab] = useState<ProfileSectionKey>('perfil');
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [passwordForm, setPasswordForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [nameSaving, setNameSaving] = useState(false);
  const [nameSaved, setNameSaved] = useState(false);
  const [nameError, setNameError] = useState('');
  const [companyDraft, setCompanyDraft] = useState('');
  const [companySaving, setCompanySaving] = useState(false);
  const [companySaved, setCompanySaved] = useState(false);
  const [companyError, setCompanyError] = useState('');
  const [phoneDraft, setPhoneDraft] = useState('');
  const [phoneOriginal, setPhoneOriginal] = useState('');
  const [phoneSaving, setPhoneSaving] = useState(false);
  const [phoneSaved, setPhoneSaved] = useState(false);
  const [phoneError, setPhoneError] = useState('');
  const [signAgentName, setSignAgentName] = useState(false);
  const [signSaving, setSignSaving] = useState(false);
  const [signError, setSignError] = useState('');
  const [masterCredential, setMasterCredential] = useState<MasterCredential | null>(null);
  const [masterAuthKey, setMasterAuthKey] = useState('');
  const [masterAuthVisible, setMasterAuthVisible] = useState(false);
  const [masterLoading, setMasterLoading] = useState(false);
  const [masterError, setMasterError] = useState('');
  // Módulos visibles para este usuario ahora mismo: el plan de la empresa es el techo (aplica
  // a todos los roles), y para un Agente restringido se filtra además por su allowedModules
  // propio. Arranca en ALL_MODULE_KEYS (ver todo) hasta que /auth/me resuelve.
  const [effectiveModules, setEffectiveModules] = useState<string[]>(ALL_MODULE_KEYS);
  const [collapsed, setCollapsed] = useState(false);
  // «Formularios» depende del acceso que da el CRM a cada persona, no del plan ni del rol.
  // null = todavía no se sabe.
  const [hasForms, setHasForms] = useState<boolean | null>(null);
  const [impersonating, setImpersonating] = useState(false);
  // Below 640px the sidebar becomes a hidden off-canvas drawer instead of an icon rail
  // (see the ≤640px block in globals.css) — this tracks whether it's pulled open. The
  // same hamburger button drives both `collapsed` and this; each is only visually
  // meaningful at its own breakpoint; toggling the other is harmless.
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem('brainwsp_sidebar_collapsed') === '1');
      setImpersonating(isImpersonating());
    } catch {}
  }, []);

  const returnToAdmin = () => {
    stopImpersonation();
    router.replace('/admin/clients');
  };

  // Close the mobile drawer on route change, and don't let the page scroll behind it while open.
  useEffect(() => { setMobileNavOpen(false); }, [pathname]);
  useEffect(() => {
    document.body.style.overflow = mobileNavOpen ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [mobileNavOpen]);

  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      try { localStorage.setItem('brainwsp_sidebar_collapsed', next ? '1' : '0'); } catch {}
      return next;
    });
    setMobileNavOpen((current) => !current);
  };

  useEffect(() => {
    try {
      const user = getStoredUser<{ role?: string; name?: string; email?: string }>();
      const company = getStoredCompany<{ name?: string }>();
      const name = String(company.name || 'Empresa');
      setIdentity({
        company: name,
        role: String(user.role || 'Usuario'),
        initials: name.split(' ').slice(0, 2).map((part: string) => part[0]).join('').toUpperCase() || 'BW',
        personInitials: personInitialsOf(String(user.name || '')),
        name: String(user.name || ''),
        email: String(user.email || ''),
      });
    } catch {}
  }, []);

  const openProfile = () => {
    setProfileTab('perfil');
    setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
    setPasswordError('');
    setPasswordSuccess(false);
    setShowCurrentPassword(false);
    setShowNewPassword(false);
    setShowConfirmPassword(false);
    setNameDraft(identity.name);
    setNameError('');
    setNameSaved(false);
    setCompanyDraft(identity.company);
    setCompanyError('');
    setCompanySaved(false);
    setPhoneDraft('');
    setPhoneOriginal('');
    setPhoneError('');
    setPhoneSaved(false);
    setMasterCredential(null);
    setMasterAuthKey('');
    setMasterAuthVisible(false);
    setMasterError('');
    setProfileModal(true);
    if (identity.role === 'OWNER' || identity.role === 'ADMIN') {
      void loadMasterCredential();
      void loadCompanyPhone();
    }
  };

  // El teléfono no viaja en el token ni en el company guardado en localStorage (solo
  // id/name/slug desde el login) — hay que pedirlo aparte, igual que el AUTH KEY maestro.
  const loadCompanyPhone = async () => {
    try {
      const company = await apiFetch<{ phone?: string | null; signAgentName?: boolean }>('/team/company');
      setPhoneDraft(company.phone || '');
      setPhoneOriginal(company.phone || '');
      setSignAgentName(!!company.signAgentName);
    } catch {}
  };

  const loadMasterCredential = async () => {
    setMasterLoading(true);
    setMasterError('');
    try {
      const credential = await apiFetch<MasterCredential>('/api-credentials/master', { method: 'POST' });
      setMasterCredential(credential);
      if (credential.authKey) setMasterAuthKey(credential.authKey);
    } catch (err) {
      setMasterError(err instanceof Error ? err.message : 'No se pudo obtener el AUTH KEY maestro');
    } finally {
      setMasterLoading(false);
    }
  };

  const toggleMasterAuthKey = async () => {
    if (masterAuthVisible) {
      setMasterAuthVisible(false);
      return;
    }
    if (masterAuthKey) {
      setMasterAuthVisible(true);
      return;
    }
    if (!masterCredential) return;
    setMasterLoading(true);
    setMasterError('');
    try {
      const data = await apiFetch<{ authKey: string }>(`/api-credentials/${masterCredential.id}/reveal`);
      setMasterAuthKey(data.authKey);
      setMasterAuthVisible(true);
    } catch (err) {
      setMasterError(err instanceof Error ? err.message : 'No se pudo mostrar el AUTH KEY maestro');
    } finally {
      setMasterLoading(false);
    }
  };

  const copyMasterAuthKey = async () => {
    if (!masterAuthKey) return;
    await navigator.clipboard.writeText(masterAuthKey);
  };

  const saveName = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === identity.name) return;
    setNameSaving(true);
    setNameError('');
    setNameSaved(false);
    try {
      const updated = await apiFetch<{ name: string }>('/auth/me', { method: 'PATCH', body: JSON.stringify({ name: trimmed }) });
      updateStoredUser({ name: updated.name });
      setIdentity((current) => ({ ...current, name: updated.name, personInitials: personInitialsOf(updated.name) }));
      setNameSaved(true);
    } catch (err) {
      setNameError(err instanceof Error ? err.message : 'No se pudo actualizar el nombre');
    } finally {
      setNameSaving(false);
    }
  };

  const saveCompany = async () => {
    const trimmed = companyDraft.trim();
    if (!trimmed || trimmed === identity.company) return;
    setCompanySaving(true);
    setCompanyError('');
    setCompanySaved(false);
    try {
      const updated = await apiFetch<{ name: string }>('/team/company', { method: 'PATCH', body: JSON.stringify({ name: trimmed }) });
      updateStoredCompany({ name: updated.name });
      setIdentity((current) => ({
        ...current,
        company: updated.name,
        initials: updated.name.split(' ').slice(0, 2).map((part: string) => part[0]).join('').toUpperCase() || 'BW',
      }));
      setCompanySaved(true);
    } catch (err) {
      setCompanyError(err instanceof Error ? err.message : 'No se pudo actualizar la empresa');
    } finally {
      setCompanySaving(false);
    }
  };

  const savePhone = async () => {
    const trimmed = phoneDraft.trim();
    if (trimmed === phoneOriginal) return;
    setPhoneSaving(true);
    setPhoneError('');
    setPhoneSaved(false);
    try {
      const updated = await apiFetch<{ phone?: string | null }>('/team/company', { method: 'PATCH', body: JSON.stringify({ phone: trimmed }) });
      setPhoneOriginal(updated.phone || '');
      setPhoneDraft(updated.phone || '');
      setPhoneSaved(true);
    } catch (err) {
      setPhoneError(err instanceof Error ? err.message : 'No se pudo actualizar el teléfono');
    } finally {
      setPhoneSaving(false);
    }
  };

  const toggleSignAgentName = async () => {
    const next = !signAgentName;
    setSignAgentName(next);
    setSignSaving(true);
    setSignError('');
    try {
      const updated = await apiFetch<{ signAgentName?: boolean }>('/team/company', { method: 'PATCH', body: JSON.stringify({ signAgentName: next }) });
      setSignAgentName(!!updated.signAgentName);
    } catch (err) {
      setSignAgentName(!next);
      setSignError(err instanceof Error ? err.message : 'No se pudo guardar la firma');
    } finally {
      setSignSaving(false);
    }
  };

  const changePassword = async () => {
    setPasswordError('');
    setPasswordSuccess(false);
    if (passwordForm.newPassword.length < 10) { setPasswordError('La nueva contraseña debe tener al menos 10 caracteres'); return; }
    if (passwordForm.newPassword !== passwordForm.confirmPassword) { setPasswordError('Las contraseñas no coinciden'); return; }
    setPasswordSaving(true);
    try {
      await apiFetch('/auth/password', { method: 'PATCH', body: JSON.stringify({ currentPassword: passwordForm.currentPassword, newPassword: passwordForm.newPassword }) });
      setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
      setPasswordSuccess(true);
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : 'No se pudo cambiar la contraseña');
    } finally {
      setPasswordSaving(false);
    }
  };

  // Resuelto en cada carga (no cacheado en el token) para que un cambio de plan o de permisos
  // hecho por un admin se refleje sin que el usuario tenga que volver a iniciar sesión.
  useEffect(() => {
    apiFetch<{ role: string; allowedModules?: string[]; planModules?: string[]; licenseExpired?: boolean }>('/auth/me')
      .then((me) => {
        // Licencia vencida corta todo el menú (salvo "Mi Plan", que nunca está gateado por
        // módulo) hasta que la empresa renueve — no aplica a SUPERADMIN, que no depende del
        // estado de facturación de la empresa de su propia cuenta.
        if (me.licenseExpired && me.role !== 'SUPERADMIN') { setEffectiveModules([]); return; }
        const planModules = me.planModules?.length ? me.planModules : ALL_MODULE_KEYS;
        const modules = me.role === 'AGENT' && me.allowedModules?.length
          ? planModules.filter((key) => me.allowedModules!.includes(key))
          : planModules;
        setEffectiveModules(modules);
      })
      .catch(() => setEffectiveModules(ALL_MODULE_KEYS));
  }, []);

  // Se pregunta aparte de /auth/me para que un CRM lento no demore el resto del menú. Si no
  // contesta (null) o falla, el menú se queda como estaba la última vez.
  useEffect(() => {
    const key = `brainwsp_forms_${getStoredUser<{ sub?: string }>().sub || ''}`;
    try { if (localStorage.getItem(key) === '1') setHasForms(true); } catch {}
    apiFetch<{ hasForms: boolean | null }>('/forms/access')
      .then((access) => {
        if (access.hasForms === null) return;
        setHasForms(access.hasForms);
        try { if (access.hasForms) localStorage.setItem(key, '1'); else localStorage.removeItem(key); } catch {}
      })
      .catch(() => undefined);
  }, []);

  // Un módulo que el plan no incluye se oculta del menú directamente — mostrarlo atenuado con
  // candado (probado antes) se veía saturado en cuanto había 3-4 módulos bloqueados a la vez.
  // El costo es que el cliente ya no descubre esos módulos desde el sidebar; sigue pudiendo
  // verlos y subir de plan desde "Mi Plan" (ver la sección "Módulos" del perfil).
  const isLocked = (moduleKey: string) => moduleKey === 'forms' ? !hasForms : !effectiveModules.includes(moduleKey);
  const lockedHref = (moduleKey: string) => `/my-plan?locked=${moduleKey}`;
  const visibleNavigation = navigation.filter((item) => !isLocked(item.module));
  const visibleCrmNavigation = crmNavigation.filter((item) => !isLocked(item.module));

  // Si el usuario navega directo (URL escrita a mano, o un link viejo guardado) a una ruta que
  // su plan/permisos ya no incluyen, lo saca de ahí hacia "Mi Plan" en vez de dejarlo viendo
  // una página que el backend igual le va a rechazar.
  useEffect(() => {
    const current = [...navigation, ...crmNavigation].find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));
    if (current?.module === 'forms') { if (hasForms === false) router.replace('/dashboard'); return; }
    if (current && isLocked(current.module)) {
      router.replace(lockedHref(current.module));
    }
  }, [effectiveModules, hasForms, pathname, router]);

  const isAccountManager = identity.role === 'OWNER' || identity.role === 'ADMIN';
  const profileSections = PROFILE_SECTIONS.filter((section) => isAccountManager || !section.managerOnly);
  const currentProfileSection = profileSections.find((section) => section.key === profileTab) || profileSections[0];

  // Con el modal abierto la página de fondo no debe desplazarse (antes la rueda movía el
  // fondo), y Escape lo cierra.
  useEffect(() => {
    if (!profileModal) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setProfileModal(false); };
    window.addEventListener('keydown', onKey);
    return () => { document.body.style.overflow = previous; window.removeEventListener('keydown', onKey); };
  }, [profileModal]);

  const logout = () => {
    clearAuthSession();
    router.replace('/login');
  };

  return (
    <Protected>
      {impersonating && (
        <div className="impersonation-banner">
          <Eye size={14} />
          <span>Estás viendo la cuenta de <strong>{identity.name || identity.company}</strong> como soporte.</span>
          <button type="button" onClick={returnToAdmin}>Volver a admin</button>
        </div>
      )}
      <div className={`app-frame ${collapsed ? 'collapsed' : ''} ${mobileNavOpen ? 'mobile-nav-open' : ''} ${impersonating ? 'with-impersonation-banner' : ''}`}>
        <div className="mobile-nav-backdrop" onClick={() => setMobileNavOpen(false)} />
        <aside className="sidebar">
          <div className="brand">
            <div className="brand-mark"><BrandIcon /></div>
            <div>
              <strong>BrainWSP</strong>
              <span>Business Hub</span>
            </div>
          </div>

          <nav className="nav-list">
            {visibleNavigation.length > 0 && <div className="nav-caption">OPERACIÓN</div>}
            {visibleNavigation.map((item) => {
              const Icon = item.icon;
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
              return (
                <Link className={`nav-item ${active ? 'active' : ''}`} href={item.href} key={item.href}>
                  <Icon size={19} />
                  <span>{item.label}</span>
                  {item.href === '/conversations' && <span className="nav-badge">Live</span>}
                </Link>
              );
            })}
            {visibleCrmNavigation.length > 0 && <div className="nav-caption nav-gap">CRM</div>}
            {visibleCrmNavigation.map((item) => {
              const Icon = item.icon;
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
              return (
                <Link className={`nav-item ${active ? 'active' : ''}`} href={item.href} key={item.href}>
                  <Icon size={19} />
                  <span>{item.label}</span>
                </Link>
              );
            })}
            {identity.role === 'OWNER' && (
              <>
                <div className="nav-caption nav-gap">CUENTA</div>
                <Link className={`nav-item ${pathname.startsWith('/my-plan') ? 'active' : ''}`} href="/my-plan">
                  <CreditCard size={19} />
                  <span>Mi Plan</span>
                </Link>
              </>
            )}
            <div className="nav-caption nav-gap">PRÓXIMAMENTE</div>
            <div className="nav-item muted"><Bot size={19} /><span>Agentes IA</span></div>
          </nav>

          <div className="sidebar-footer">
            <button className="account-button" type="button" onClick={openProfile}>
              <div className="avatar">{identity.initials}</div>
              <div className="account-copy"><strong>{identity.company}</strong><span>{identity.role}</span></div>
              <ChevronDown size={16} />
            </button>
            <button className="logout-button" onClick={logout} type="button"><LogOut size={17} /><span>Cerrar sesión</span></button>
            <div className="sidebar-version" title="Commit desplegado actualmente">v{APP_VERSION}</div>
          </div>
        </aside>

        <main className="main-area">
          <header className="topbar">
            <div className="topbar-left">
              <button className="sidebar-toggle" type="button" onClick={toggleCollapsed} title={collapsed ? 'Expandir menú' : 'Reducir menú'} aria-label={collapsed ? 'Expandir menú' : 'Reducir menú'}>
                <Menu size={18} />
              </button>
              <div>
                <h1>{title}</h1>
                {subtitle && <p>{subtitle}</p>}
              </div>
            </div>
            <div className="topbar-actions">
              {/* Tablero para el televisor de la oficina: datos de toda la empresa, por eso no se
                  ofrece a los agentes. Se abre como ventana aparte (sin pestañas ni barra de
                  direcciones), no como pestaña: así se puede arrastrar al televisor o compartir
                  solo esa ventana. El nombre fijo evita abrir una segunda si ya hay una. */}
              {['OWNER', 'ADMIN', 'SUPERVISOR'].includes(identity.role) && (
                <button className="icon-button" type="button" aria-label="Proyectar en un televisor" title="Proyectar en un televisor" onClick={() => { window.open('/tv', 'brainwsp-tv', 'popup,width=1280,height=720')?.focus(); }}><Monitor size={19} /></button>
              )}
              <ThemeToggle />
              <AppointmentsBell />
              {actions}
              <button className="icon-button" type="button" aria-label="Configuración" title="Mi perfil y configuración" onClick={openProfile}><Settings size={19} /></button>
            </div>
          </header>
          <div className="page-content">{children}</div>
          <WhatsAppStatusToast />
          <IncomingCallProvider />
          <WhatsAppCallToast />
        </main>
      </div>

      {profileModal && (
        <div className="modal-backdrop" onClick={() => setProfileModal(false)}>
          <div className="modal settings-modal" role="dialog" aria-modal="true" aria-label="Mi perfil y configuración" onClick={(e) => e.stopPropagation()}>
            <aside className="settings-nav">
              <div className="settings-me">
                <div className="settings-avatar">{identity.personInitials}</div>
                <div className="settings-me-text"><strong>{identity.name || identity.email}</strong><span>{roleLabels[identity.role] || identity.role}</span></div>
              </div>
              {(['cuenta', 'empresa'] as const).map((group) => {
                const items = profileSections.filter((section) => section.group === group);
                if (!items.length) return null;
                return (
                  <div key={group} className="settings-group">
                    <div className="settings-group-label">{group === 'cuenta' ? 'Mi cuenta' : identity.company}</div>
                    {items.map((section) => (
                      <button key={section.key} type="button" className={`settings-nav-item${profileTab === section.key ? ' active' : ''}`} aria-current={profileTab === section.key ? 'page' : undefined} onClick={() => setProfileTab(section.key)}>
                        <section.icon size={15} />{section.label}
                        {section.key === 'mensajes' && signAgentName && <span className="settings-badge">Firma activa</span>}
                      </button>
                    ))}
                  </div>
                );
              })}
              <button type="button" className="settings-nav-item settings-logout" onClick={logout}><LogOut size={15} />Cerrar sesión</button>
            </aside>

            <section className="settings-main">
              <header className="settings-head">
                <div><h2>{currentProfileSection.label}</h2><p>{currentProfileSection.desc}</p></div>
                <button className="modal-close settings-close" type="button" onClick={() => setProfileModal(false)} aria-label="Cerrar"><X size={16} /></button>
              </header>

              <div className="settings-body">
                {profileTab === 'perfil' && (
                  <>
                    {nameError && <div className="error-box">{nameError}</div>}
                    <div className="form-grid plan-form-grid">
                      <div className="field">
                        <label>Nombre</label>
                        <div className="field-with-action">
                          <input value={nameDraft} onChange={(e) => { setNameDraft(e.target.value); setNameSaved(false); }} onKeyDown={(e) => { if (e.key === 'Enter') void saveName(); }} />
                          {nameDraft.trim() && nameDraft.trim() !== identity.name && (
                            <button className={`button small notes-save-button ${nameSaved ? 'saved' : ''}`} disabled={nameSaving} onMouseDown={(e) => e.preventDefault()} onClick={() => void saveName()} title="Guardar nombre">
                              {nameSaving ? '...' : <Check size={13} />}
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="field"><label>Correo</label><input value={identity.email} disabled title="El correo no se puede cambiar desde aquí" /></div>
                      <div className="field"><label>Rol</label><input value={roleLabels[identity.role] || identity.role} disabled title="El rol lo asigna un administrador desde Equipo y agentes" /></div>
                    </div>
                    {!isAccountManager && (
                      <div className="form-grid plan-form-grid" style={{ marginTop: 9 }}>
                        <div className="field field-full"><label>Empresa</label><input value={identity.company} disabled title="Solo el propietario o un administrador puede cambiar el nombre de la empresa" /></div>
                      </div>
                    )}
                    <span className="row-sub">El correo no se puede cambiar. El rol lo asigna un administrador desde Equipo y agentes.</span>
                  </>
                )}

                {profileTab === 'seguridad' && (
                  <>
                  {passwordError && <div className="error-box">{passwordError}</div>}
                  {passwordSuccess && <div className="success-box">Contraseña actualizada correctamente.</div>}
                  <div className="form-grid plan-form-grid">
                    <div className="field field-full">
                      <label>Contraseña actual</label>
                      <div className="password-input">
                        <input type={showCurrentPassword ? 'text' : 'password'} value={passwordForm.currentPassword} onChange={(e) => setPasswordForm({ ...passwordForm, currentPassword: e.target.value })} autoComplete="current-password" />
                        <button type="button" className="password-toggle" onClick={() => setShowCurrentPassword((v) => !v)} aria-label={showCurrentPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}>{showCurrentPassword ? <EyeOff size={16} /> : <Eye size={16} />}</button>
                      </div>
                    </div>
                    <div className="field">
                      <label>Nueva contraseña</label>
                      <div className="password-input">
                        <input type={showNewPassword ? 'text' : 'password'} value={passwordForm.newPassword} onChange={(e) => setPasswordForm({ ...passwordForm, newPassword: e.target.value })} placeholder="Mínimo 10 caracteres" autoComplete="new-password" />
                        <button type="button" className="password-toggle" onClick={() => setShowNewPassword((v) => !v)} aria-label={showNewPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}>{showNewPassword ? <EyeOff size={16} /> : <Eye size={16} />}</button>
                      </div>
                    </div>
                    <div className="field">
                      <label>Confirmar nueva contraseña</label>
                      <div className="password-input">
                        <input type={showConfirmPassword ? 'text' : 'password'} value={passwordForm.confirmPassword} onChange={(e) => setPasswordForm({ ...passwordForm, confirmPassword: e.target.value })} autoComplete="new-password" />
                        <button type="button" className="password-toggle" onClick={() => setShowConfirmPassword((v) => !v)} aria-label={showConfirmPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}>{showConfirmPassword ? <EyeOff size={16} /> : <Eye size={16} />}</button>
                      </div>
                    </div>
                  </div>
                  </>
                )}

                {isAccountManager && profileTab === 'empresa' && (
                  <>
                    {companyError && <div className="error-box">{companyError}</div>}
                    <div className="form-grid plan-form-grid">
                      <div className="field">
                        <label>Nombre de la empresa</label>
                        {isAccountManager ? (
                          <div className="field-with-action">
                            <input value={companyDraft} onChange={(e) => { setCompanyDraft(e.target.value); setCompanySaved(false); }} onKeyDown={(e) => { if (e.key === 'Enter') void saveCompany(); }} />
                            {companyDraft.trim() && companyDraft.trim() !== identity.company && (
                              <button className={`button small notes-save-button ${companySaved ? 'saved' : ''}`} disabled={companySaving} onMouseDown={(e) => e.preventDefault()} onClick={() => void saveCompany()} title="Guardar empresa">
                                {companySaving ? '...' : <Check size={13} />}
                              </button>
                            )}
                          </div>
                        ) : (
                          <input value={identity.company} disabled title="Solo el propietario o un administrador puede cambiar el nombre de la empresa" />
                        )}
                      </div>
                      {isAccountManager && (
                        <div className="field">
                          <label>Teléfono de contacto</label>
                          <div className="field-with-action">
                            <input value={phoneDraft} onChange={(e) => { setPhoneDraft(e.target.value); setPhoneSaved(false); }} onKeyDown={(e) => { if (e.key === 'Enter') void savePhone(); }} placeholder="+51 999 888 777" />
                            {phoneDraft.trim() !== phoneOriginal && (
                              <button className={`button small notes-save-button ${phoneSaved ? 'saved' : ''}`} disabled={phoneSaving} onMouseDown={(e) => e.preventDefault()} onClick={() => void savePhone()} title="Guardar teléfono">
                                {phoneSaving ? '...' : <Check size={13} />}
                              </button>
                            )}
                          </div>
                          {phoneError && <span className="row-sub" style={{ color: 'var(--danger-text)' }}>{phoneError}</span>}
                        </div>
                      )}
                    </div>
                    {isAccountManager && <span className="row-sub">Así nuestro equipo puede contactarte para coordinar tu plan o soporte.</span>}
                  </>
                )}

                {isAccountManager && profileTab === 'mensajes' && (
                  <>
                    <div className="sign-agent-row">
                      <div>
                        <strong>Firmar mensajes con el nombre del agente</strong>
                        <span className="row-sub">Cada mensaje que envíe alguien de tu equipo desde el panel llegará con su nombre completo en negrita arriba. Útil si varias personas atienden el mismo número.</span>
                      </div>
                      <button type="button" role="switch" aria-checked={signAgentName} aria-label="Firmar mensajes con el nombre del agente" className={`sign-agent-switch${signAgentName ? ' on' : ''}`} disabled={signSaving} onClick={() => void toggleSignAgentName()} />
                    </div>
                    {signError && <div className="error-box" style={{ marginTop: 10 }}>{signError}</div>}
                    <div className="sign-agent-wa" aria-label="Vista previa en WhatsApp">
                      <div className="sign-agent-wa-in">Hola, ¿tienen el plan Pro?<span>10:41</span></div>
                      <div className="sign-agent-wa-out">{signAgentName && <><b>{identity.name || 'Juan Pablo'}:</b><br /></>}Sí 👋 cuesta S/ 89 al mes, ¿te paso el detalle?<span>10:42 ✓✓</span></div>
                    </div>
                    <span className="row-sub">No se firman: respuestas del bot, automatizaciones, audios, stickers ni lo que se escribe desde el teléfono.</span>
                  </>
                )}

                {isAccountManager && profileTab === 'modulos' && (
                  <>
                      <div className="module-tree" style={{ maxHeight: 'none' }}>
                        {MODULE_TREE.map((node) => {
                          const keys = (node.children ?? [node]).map((child) => child.key);
                          const activeCount = keys.filter((key) => effectiveModules.includes(key)).length;
                          const StatusIcon = activeCount === keys.length ? Check : activeCount === 0 ? Lock : Minus;
                          const statusColor = activeCount === keys.length ? 'var(--text-success-5)' : activeCount === 0 ? 'var(--text-neutral-13)' : 'var(--text-warning-5)';
                          return (
                            <div key={node.key} className="module-group">
                              <div className="module-row">
                                <div className="member-option" style={{ border: 0, padding: '4px 0', cursor: 'default' }}>
                                  <StatusIcon size={14} color={statusColor} />
                                  <div><strong>{node.label}</strong></div>
                                </div>
                              </div>
                              {node.children && (
                                <div className="module-children">
                                  {node.children.map((child) => {
                                    const active = effectiveModules.includes(child.key);
                                    return (
                                      <div className="member-option" key={child.key} style={{ border: 0, padding: '4px 0', cursor: 'default' }}>
                                        {active ? <Check size={13} color="var(--text-success-5)" /> : <Lock size={12} color="var(--text-neutral-13)" />}
                                        <div><strong style={{ opacity: active ? 1 : .55 }}>{child.label}</strong></div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                  </>
                )}

                {isAccountManager && profileTab === 'integracion' && (
                  <>
                      <p className="row-sub" style={{ marginTop: 0, marginBottom: 12 }}>Este AUTH KEY maestro permite que cada instalación de BrainPOS cree su propia instancia y reciba automáticamente su APP KEY.</p>
                      {masterError && <div className="error-box">{masterError}</div>}
                      {masterLoading && !masterCredential ? <div className="row-sub">Preparando credencial maestra...</div> : masterCredential && (
                        <div className="form-grid plan-form-grid">
                          <div className="field"><label>URL del Gateway</label><div className="secret-box">{GATEWAY_BASE_URL}</div></div>
                          <div className="field"><label>AUTH KEY maestro</label><div className="field-with-action"><div className="secret-box" style={{ flex: 1, overflowWrap: 'anywhere' }}>{masterAuthVisible ? masterAuthKey : '••••••••••••••••••••••••'}</div><button className="icon-button" type="button" disabled={masterLoading || !masterCredential.hasAuthKey} onClick={() => void toggleMasterAuthKey()} title={masterAuthVisible ? 'Ocultar AUTH KEY' : 'Ver AUTH KEY'}>{masterAuthVisible ? <EyeOff size={15} /> : <Eye size={15} />}</button><button className="icon-button" type="button" disabled={!masterAuthKey} onClick={() => void copyMasterAuthKey()} title="Copiar AUTH KEY"><Copy size={15} /></button></div></div>
                        </div>
                      )}
                      <div className="warning-box"><KeyRound size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />Trátalo como una contraseña: con este token se pueden crear y controlar las instancias vinculadas a tu empresa.</div>
                  </>
                )}
              </div>

              {profileTab === 'seguridad' && (
                <div className="modal-actions">
                <button className="button primary" disabled={passwordSaving || !passwordForm.currentPassword || !passwordForm.newPassword} onClick={() => void changePassword()}>{passwordSaving ? 'Guardando...' : 'Cambiar contraseña'}</button>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

    </Protected>
  );
}
