'use client';

import { useState, useCallback, useEffect, Fragment } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useAuthStore, getAuthHeaders } from '@/stores/auth';
import { useThemePreset } from '@/hooks/useThemePreset';
import { API_URL } from '@/lib/api';
import { AdminNotificationBell } from '@/components/admin/AdminNotificationBell';
import {
  LayoutDashboard,
  DollarSign,
  BarChart3,
  TrendingUp,
  Package,
  Receipt,
  Plug,
  FileText,
  ChevronDown,
  ChevronRight,
  PanelLeftClose,
  PanelLeft,
  Search,
  Layers,
  Bell,
  UserCircle,
  Users,
  Heart,
  Eye,
  ListChecks,
  Building2,
  Wand2,
  BookOpen,
  LayoutTemplate,
  Mic,
  Settings,
  Sliders,
  Palette,
  ExternalLink,
  ShieldCheck,
  Store,
  ShoppingBag,
  ListTodo,
  ClipboardList,
  BarChart,
  LogOut,
  UserCog,
  Home,
  FolderOpen,
  ShoppingCart,
  Truck,
  CreditCard,
  Download,
  Mail,
  Send,
  Users2,
  Target,
  Workflow,
  LayoutTemplate as TemplateIcon,
  LineChart,
  Truck as ShippingTruck,
  PackageCheck,
  QrCode,
  Zap,
  MailPlus,
  Boxes,
  Plug as PlugIcon,
  PencilRuler,
  Monitor,
  Calculator,
  ReceiptText,
  Inbox,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Archive,
  BarChart2,
  Clock,
  Undo2,
  Music2,
  Radio,
  Hash,
  ListChecks as ListIcon,
  KeyRound,
  MonitorDown,
  Upload,
  FlaskConical,
  Lightbulb,
  Sparkles,
  Ship,
  Bot,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useFinanceUI } from '@/stores/finance-ui';
import { useTranslation } from '@/i18n/useTranslation';
import { LanguageSwitcher } from '@/components/shared/LanguageSwitcher';
import { ThemeToggle } from '@/components/shared/ThemeToggle';
import { useThemeStore } from '@/stores/theme';
import { hasMenuAccess, pathToPermission, type MenuPermissionKey } from '@/lib/permissions';
import dynamic from 'next/dynamic';
import { useCommandBar } from '@/components/shared/CommandBar';
import { BottomNav } from '@/components/shared/BottomNav';

// Lazy-load schwere Komponenten — sie werden nicht direkt nach dem First-
// Paint gebraucht (CommandBar oeffnet sich nur auf Cmd+K, GlobalMessenger
// ist meistens collapsed). Spart deutlich Bundle-JS auf dem Critical Path.
const CommandBar = dynamic(() => import('@/components/shared/CommandBar').then((m) => m.CommandBar), {
  ssr: false,
  loading: () => null,
});
const GlobalMessenger = dynamic(() => import('@/components/shared/GlobalMessenger').then((m) => m.GlobalMessenger), {
  ssr: false,
  loading: () => null,
});
import { OrgPresenceProvider } from '@/components/screen-share/OrgPresenceProvider';
import { wbTrace } from '@/lib/whiteboard-trace';
import { ConfirmProvider } from '@/components/shared/ConfirmDialog';
import { ToastProvider } from '@/components/shared/Toast';
import { GlobalErrorBridge } from '@/components/shared/GlobalErrorBridge';

// ---------------------------------------------------------------------------
// Sidebar navigation definition
// ---------------------------------------------------------------------------

interface NavItem {
  labelKey: string;
  href: string;
  icon: React.ElementType;
  permissionKey?: MenuPermissionKey | null;
  children?: NavItem[];
  /**
   * Tailwind-Klasse für Icon-Farbe im Modul-Akzent. Nur auf Top-Level-Items
   * — Sub-Nav-Einträge erben die Farbe automatisch für Konsistenz.
   */
  accent?: string;
}

const NAV_ITEMS: NavItem[] = [
  {
    labelKey: 'nav.home',
    href: '/home',
    icon: Home,
    accent: 'text-primary-500',
  },
  {
    labelKey: 'nav.financeHub',
    href: '/finance',
    icon: DollarSign,
    permissionKey: 'finance',
    accent: 'text-accent-finance',
    children: [
      { labelKey: 'nav.overview', href: '/finance', icon: BarChart3 },
      { labelKey: 'nav.products', href: '/finance/products', icon: Package },
      { labelKey: 'nav.creativeAnalysis', href: '/finance/creative-analysis', icon: Palette },
      { labelKey: 'nav.profitability', href: '/finance/profitability', icon: Calculator },
      { labelKey: 'nav.reports', href: '/finance/reports', icon: FileText },
      // Channels zusammengeführt unter Finanzen (Shopify + Amazon sind Umsatz-Quellen)
      { labelKey: 'nav.channelsOverview', href: '/channels', icon: Store },
      { labelKey: 'nav.shopify', href: '/channels/shopify', icon: ShoppingBag },
      { labelKey: 'nav.amazon', href: '/channels/amazon', icon: ShoppingBag },
    ],
  },
  {
    labelKey: 'nav.creatorHub',
    href: '/creators',
    icon: Users,
    permissionKey: 'creators',
    accent: 'text-accent-creator',
    children: [
      { labelKey: 'nav.overview', href: '/creators', icon: BarChart3 },
      { labelKey: 'nav.creators', href: '/creators/list', icon: UserCircle },
      { labelKey: 'nav.projects', href: '/creators/projects', icon: ListChecks },
      { labelKey: 'nav.briefings', href: '/creators/briefings', icon: FileText },
      { labelKey: 'nav.uploads', href: '/creators/uploads', icon: Layers },
      { labelKey: 'nav.creatorPortal', href: '/creator-portal', icon: ExternalLink },
    ],
  },
  {
    labelKey: 'nav.influencerHub',
    href: '/influencers',
    icon: Heart,
    permissionKey: 'influencers',
    accent: 'text-accent-influencer',
    children: [
      { labelKey: 'nav.overview', href: '/influencers', icon: BarChart3 },
      { labelKey: 'nav.discovery', href: '/influencers/discovery', icon: Search },
      { labelKey: 'nav.brands', href: '/influencers/brands', icon: Building2 },
      { labelKey: 'nav.watchlists', href: '/influencers/watchlists', icon: Eye },
      { labelKey: 'nav.performanceTracking', href: '/influencers/performance-tracking', icon: TrendingUp },
    ],
  },
  {
    labelKey: 'nav.contentHub',
    href: '/content',
    icon: Wand2,
    permissionKey: 'content',
    accent: 'text-accent-content',
    children: [
      { labelKey: 'nav.overview', href: '/content', icon: BarChart3 },
      { labelKey: 'nav.library', href: '/content/library', icon: BookOpen },
      { labelKey: 'nav.templates', href: '/content/templates', icon: LayoutTemplate },
      { labelKey: 'nav.brandVoice', href: '/content/brand-voice', icon: Mic },
    ],
  },
  {
    labelKey: 'nav.metaAds',
    href: '/meta-ads',
    icon: Target,
    permissionKey: 'meta-ads',
    accent: 'text-accent-meta',
    children: [
      { labelKey: 'nav.overview', href: '/meta-ads', icon: BarChart3 },
      { labelKey: 'nav.ads', href: '/meta-ads/ads', icon: ListIcon },
      { labelKey: 'nav.creativeLab', href: '/meta-ads/creative-lab', icon: FlaskConical },
      { labelKey: 'nav.ideasProduction', href: '/meta-ads/ideas', icon: Lightbulb },
      { labelKey: 'nav.generate', href: '/meta-ads/generate', icon: Wand2 },
      { labelKey: 'nav.metaImport', href: '/meta-ads/import', icon: Upload },
    ],
  },
  {
    labelKey: 'nav.workManagement',
    href: '/work-management',
    icon: ListTodo,
    permissionKey: 'work-management',
    accent: 'text-accent-work',
    children: [
      { labelKey: 'nav.wmProjects', href: '/work-management', icon: ListTodo },
      { labelKey: 'nav.wmMyTasks', href: '/work-management/my-tasks', icon: ClipboardList },
      { labelKey: 'nav.wmWorkload', href: '/work-management/workload', icon: BarChart },
    ],
  },
  {
    // Whiteboard — kollaboratives Canvas (Miro-aehnlich, tldraw + Liveblocks)
    // Eigene Permission damit man Whiteboard separat von Work-Management
    // freigeben kann (z.B. fuer Workshops mit externen Mitwirkenden).
    labelKey: 'nav.whiteboard',
    href: '/whiteboard',
    icon: PencilRuler,
    permissionKey: 'whiteboard',
    accent: 'text-accent-work',
  },
  {
    labelKey: 'nav.purchases',
    href: '/purchases',
    icon: ShoppingCart,
    permissionKey: 'purchases',
    accent: 'text-accent-purchase',
    children: [
      { labelKey: 'nav.purchasesOverview', href: '/purchases', icon: BarChart3 },
      { labelKey: 'nav.purchaseOrders', href: '/purchases/orders', icon: ClipboardList },
      { labelKey: 'nav.suppliers', href: '/purchases/suppliers', icon: Truck },
      { labelKey: 'nav.purchaseExport', href: '/purchases/export', icon: Download },
    ],
  },
  {
    labelKey: 'nav.emailMarketing',
    href: '/email-marketing',
    icon: Mail,
    permissionKey: 'email-marketing',
    accent: 'text-accent-email',
    children: [
      { labelKey: 'nav.emOverview', href: '/email-marketing', icon: BarChart3 },
      { labelKey: 'nav.emContacts', href: '/email-marketing/contacts', icon: Users2 },
      { labelKey: 'nav.emSegments', href: '/email-marketing/segments', icon: Target },
      { labelKey: 'nav.emCampaigns', href: '/email-marketing/campaigns', icon: Send },
      { labelKey: 'nav.emFlows', href: '/email-marketing/flows', icon: Workflow },
      { labelKey: 'nav.emTemplates', href: '/email-marketing/templates', icon: TemplateIcon },
      { labelKey: 'nav.emAnalytics', href: '/email-marketing/analytics', icon: LineChart },
      { labelKey: 'nav.emSettings', href: '/email-marketing/settings', icon: Settings },
    ],
  },
  {
    labelKey: 'nav.shipping',
    href: '/shipping',
    icon: ShippingTruck,
    permissionKey: 'shipping',
    accent: 'text-accent-shipping',
    children: [
      { labelKey: 'nav.shipOverview', href: '/shipping', icon: BarChart3 },
      { labelKey: 'nav.shipOrders', href: '/shipping/orders', icon: ClipboardList },
      { labelKey: 'nav.shipLabels', href: '/shipping/labels', icon: QrCode },
      { labelKey: 'nav.shipShipments', href: '/shipping/shipments', icon: PackageCheck },
      { labelKey: 'nav.shipRules', href: '/shipping/rules', icon: Zap },
      { labelKey: 'nav.shipProducts', href: '/shipping/products', icon: Boxes },
      { labelKey: 'nav.shipIntegrations', href: '/shipping/integrations', icon: PlugIcon },
      { labelKey: 'nav.shipEmails', href: '/shipping/emails', icon: MailPlus },
    ],
  },
  {
    labelKey: 'nav.sales',
    href: '/sales',
    icon: Receipt,
    permissionKey: 'sales',
    accent: 'text-accent-sales',
    children: [
      { labelKey: 'nav.salesDashboard', href: '/sales/dashboard', icon: BarChart3 },
      { labelKey: 'nav.salesOrders', href: '/sales/orders', icon: ClipboardList },
      { labelKey: 'nav.salesCustomers', href: '/sales/customers', icon: Building2 },
      { labelKey: 'nav.salesImport', href: '/sales/import', icon: FileText },
      { labelKey: 'nav.salesExport', href: '/sales/export', icon: Download },
    ],
  },
  {
    labelKey: 'nav.dropshipping',
    href: '/dropshipping',
    icon: Ship,
    permissionKey: 'dropshipping',
    accent: 'text-accent-sales',
    children: [
      { labelKey: 'nav.dsOverview', href: '/dropshipping', icon: BarChart3 },
      { labelKey: 'nav.dsOrders', href: '/dropshipping/orders', icon: ClipboardList },
      { labelKey: 'nav.dsProducts', href: '/dropshipping/products', icon: Boxes },
      { labelKey: 'nav.dsAccess', href: '/dropshipping/access', icon: Users },
    ],
  },
  {
    labelKey: 'nav.nfc',
    href: '/nfc',
    icon: Radio,
    permissionKey: 'nfc',
    accent: 'text-accent-work',
    children: [
      { labelKey: 'nav.nfcOverview', href: '/nfc', icon: BarChart3 },
      { labelKey: 'nav.nfcGenerate', href: '/nfc/generate', icon: Hash },
      { labelKey: 'nav.nfcBands', href: '/nfc/bands', icon: ListIcon },
      { labelKey: 'nav.nfcPreActivate', href: '/nfc/pre-activate', icon: Send },
      { labelKey: 'nav.nfcCustomerData', href: '/nfc/customer-data', icon: Users },
    ],
  },
  {
    labelKey: 'nav.returns',
    href: '/returns',
    icon: Undo2,
    permissionKey: 'returns',
    accent: 'text-accent-sales',
    children: [
      { labelKey: 'nav.returnsAll', href: '/returns', icon: Inbox },
      { labelKey: 'nav.returnsTiktok', href: '/returns?platform=tiktok', icon: Music2 },
      { labelKey: 'nav.returnsShopify', href: '/returns?platform=shopify', icon: ShoppingBag },
      { labelKey: 'nav.returnsToReview', href: '/returns?tab=in_review', icon: AlertCircle },
    ],
  },
  {
    labelKey: 'nav.invoices',
    href: '/invoices',
    icon: ReceiptText,
    permissionKey: 'invoices',
    accent: 'text-accent-purchase',
    children: [
      { labelKey: 'nav.invoicesAll', href: '/invoices', icon: Inbox },
      { labelKey: 'nav.invoicesOpen', href: '/invoices?tab=open', icon: Clock },
      { labelKey: 'nav.invoicesDueSoon', href: '/invoices?tab=due_soon', icon: AlertCircle },
      { labelKey: 'nav.invoicesOverdue', href: '/invoices?tab=overdue', icon: AlertTriangle },
      { labelKey: 'nav.invoicesPaid', href: '/invoices?tab=paid', icon: CheckCircle2 },
      { labelKey: 'nav.invoicesSuppliers', href: '/invoices/suppliers', icon: Building2 },
      { labelKey: 'nav.invoicesArchive', href: '/invoices/archive', icon: Archive },
      { labelKey: 'nav.invoicesStats', href: '/invoices/stats', icon: BarChart2 },
      { labelKey: 'nav.invoicesSettings', href: '/invoices/settings', icon: Settings },
    ],
  },
  {
    labelKey: 'nav.documents',
    href: '/documents',
    icon: FolderOpen,
  },
  {
    labelKey: 'nav.settings',
    href: '/settings',
    icon: Settings,
    children: [
      { labelKey: 'nav.general', href: '/settings/general', icon: Sliders },
      { labelKey: 'nav.profile', href: '/settings/profile', icon: UserCog },
      { labelKey: 'nav.team', href: '/settings/team', icon: Users },
      { labelKey: 'nav.approvals', href: '/settings/approvals', icon: ShieldCheck },
      { labelKey: 'nav.integrations', href: '/finance/integrations', icon: Plug },
      { labelKey: 'nav.manual', href: '/settings/manual', icon: BookOpen },
      { labelKey: 'nav.appDownload', href: '/settings/app', icon: MonitorDown },
    ],
  },
  {
    // Bildschirm teilen — direkt unter Einstellungen wie gewuenscht
    labelKey: 'nav.screenShare',
    href: '/screen-share',
    icon: Monitor,
    permissionKey: 'screen-share',
    accent: 'text-accent-work',
  },
  {
    // Filapen Send — Datei-Sharing zwischen Team-Mitgliedern (LocalSend-Style)
    labelKey: 'nav.filapenSend',
    href: '/send',
    icon: Send,
    permissionKey: 'send',
    accent: 'text-accent-work',
  },
  {
    // Passwort-Management — AES-256-GCM verschluesselte Zugangsdaten fuer Team
    labelKey: 'nav.passwords',
    href: '/passwords',
    icon: KeyRound,
    permissionKey: 'passwords',
    accent: 'text-accent-work',
  },
  {
    // Gewinnanalyse — internes Controlling / Profitability-Modul (Phase 1: Skelett + Settings)
    labelKey: 'nav.profitAnalysis',
    href: '/profit-analysis',
    icon: TrendingUp,
    permissionKey: 'profit-analysis',
    accent: 'text-amber-500',
    children: [
      { labelKey: 'nav.paOverview',     href: '/profit-analysis',                icon: BarChart3 },
      { labelKey: 'nav.paMonth',        href: '/profit-analysis/monat',          icon: Calculator },
      { labelKey: 'nav.paProductCosts', href: '/profit-analysis/produktkosten',  icon: Package },
      { labelKey: 'nav.paWholesale',    href: '/profit-analysis/grosshandel',    icon: Boxes },
      { labelKey: 'nav.paOverhead',     href: '/profit-analysis/gemeinkosten',   icon: Receipt },
      { labelKey: 'nav.paCompare',      href: '/profit-analysis/vergleiche',     icon: BarChart2 },
      { labelKey: 'nav.paImport',       href: '/profit-analysis/import',         icon: Download },
      { labelKey: 'nav.paSettings',     href: '/profit-analysis/einstellungen',  icon: Sliders },
      { labelKey: 'nav.paAudit',        href: '/profit-analysis/audit',          icon: FileText },
    ],
  },
  {
    // Knowledge Center — zentrale Unternehmenswissensdatenbank (Markdown-basiert)
    labelKey: 'nav.knowledgeCenter',
    href: '/knowledge-center',
    icon: BookOpen,
    permissionKey: 'knowledge-center',
    accent: 'text-accent-work',
    children: [
      { labelKey: 'nav.kcOverview', href: '/knowledge-center', icon: BarChart3 },
      { labelKey: 'nav.kcArticles', href: '/knowledge-center/articles', icon: FileText },
      { labelKey: 'nav.kcProducts', href: '/knowledge-center/products', icon: Boxes },
      { labelKey: 'nav.kcSuggestions', href: '/knowledge-center/suggestions', icon: Lightbulb },
      { labelKey: 'nav.kcExport', href: '/knowledge-center/export', icon: Download },
      { labelKey: 'nav.kcBots', href: '/knowledge-center/bots', icon: Bot },
      { labelKey: 'nav.kcAudit', href: '/knowledge-center/audit', icon: Clock },
    ],
  },
  {
    // KI-Kundenservice-Leitstelle (Lea + Grokbot) — Phase 1B UI
    labelKey: 'nav.customerService',
    href: '/customer-service',
    icon: Inbox,
    permissionKey: 'customer-service',
    accent: 'text-accent-work',
    children: [
      { labelKey: 'nav.csDashboard', href: '/customer-service', icon: BarChart3 },
      { labelKey: 'nav.csTickets', href: '/customer-service/tickets', icon: ClipboardList },
      { labelKey: 'nav.csApprovals', href: '/customer-service/approvals', icon: CheckCircle2 },
      { labelKey: 'nav.csStaff', href: '/customer-service/staff-requests', icon: Users2 },
      { labelKey: 'nav.csFollowups', href: '/customer-service/followups', icon: Bell },
      { labelKey: 'nav.csBotActivities', href: '/customer-service/bot-activities', icon: Bot },
      { labelKey: 'nav.csOrchestration', href: '/customer-service/orchestration', icon: Workflow },
      { labelKey: 'nav.csReports', href: '/customer-service/reports', icon: FileText },
      { labelKey: 'nav.csIntegrations', href: '/customer-service/integrations', icon: Plug },
      { labelKey: 'nav.csSettings', href: '/customer-service/settings', icon: Settings },
    ],
  },
];

// ---------------------------------------------------------------------------
// Menü-Gruppierung (Design-System 2.0) — reine Darstellung/Reihenfolge.
// NAV_ITEMS bleibt unverändert; wir ordnen die (rechte-gefilterte) Liste beim
// Rendern stabil nach Abschnitt und zeigen Abschnitts-Überschriften. Kein
// Menüpunkt, Link oder Recht wird verändert.
// ---------------------------------------------------------------------------
const NAV_SECTION_ORDER = ['overview', 'finance', 'commerce', 'marketing', 'creative', 'operations', 'system'] as const;
type NavSection = (typeof NAV_SECTION_ORDER)[number];
const NAV_SECTION_LABELS: Record<NavSection, string> = {
  overview: 'Überblick',
  finance: 'Finanzen',
  commerce: 'Handel',
  marketing: 'Marketing',
  creative: 'Kreativ',
  operations: 'Betrieb',
  system: 'System',
};
const NAV_ITEM_SECTION: Record<string, NavSection> = {
  'nav.home': 'overview',
  'nav.financeHub': 'finance',
  'nav.profitAnalysis': 'finance',
  'nav.invoices': 'finance',
  'nav.sales': 'commerce',
  'nav.purchases': 'commerce',
  'nav.shipping': 'commerce',
  'nav.returns': 'commerce',
  'nav.dropshipping': 'commerce',
  'nav.nfc': 'commerce',
  'nav.creatorHub': 'marketing',
  'nav.influencerHub': 'marketing',
  'nav.metaAds': 'marketing',
  'nav.emailMarketing': 'marketing',
  'nav.contentHub': 'creative',
  'nav.whiteboard': 'creative',
  'nav.documents': 'creative',
  'nav.workManagement': 'operations',
  'nav.screenShare': 'operations',
  'nav.filapenSend': 'operations',
  'nav.passwords': 'operations',
  'nav.knowledgeCenter': 'operations',
  'nav.customerService': 'operations',
  'nav.settings': 'system',
};
function navSectionIndex(labelKey: string): number {
  const sec = NAV_ITEM_SECTION[labelKey];
  const i = sec ? NAV_SECTION_ORDER.indexOf(sec) : -1;
  return i === -1 ? NAV_SECTION_ORDER.length : i;
}

// ---------------------------------------------------------------------------
// Sidebar component
// ---------------------------------------------------------------------------

function Sidebar({ collapsed, user, pendingApprovalCount, toggleSidebar }: { collapsed: boolean; user: { name: string | null; email: string; firstName?: string | null; avatarUrl?: string | null; role?: string; menuPermissions?: string[] } | null; pendingApprovalCount: number; toggleSidebar?: () => void }) {
  const pathname = usePathname();
  const { t } = useTranslation();

  // Filter nav based on user's menu permissions
  const visibleNavItems = NAV_ITEMS.filter((item) =>
    hasMenuAccess(user?.role, user?.menuPermissions, item.permissionKey ?? null),
  );
  // Stabil nach Abschnitt gruppiert — Reihenfolge innerhalb eines Abschnitts
  // bleibt wie in NAV_ITEMS. Reine Darstellung: nichts wird entfernt/gefiltert.
  const orderedNavItems = visibleNavItems
    .map((item, i) => ({ item, i }))
    .sort((a, b) => navSectionIndex(a.item.labelKey) - navSectionIndex(b.item.labelKey) || a.i - b.i)
    .map((x) => x.item);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    if (pathname.startsWith('/finance') && !pathname.startsWith('/finance/integrations')) {
      initial.add('nav.financeHub');
    }
    if (pathname.startsWith('/channels')) {
      // Channels ist jetzt Unterpunkt von Finanzen
      initial.add('nav.financeHub');
    }
    if (pathname.startsWith('/creators')) {
      initial.add('nav.creatorHub');
    }
    if (pathname.startsWith('/influencers')) {
      initial.add('nav.influencerHub');
    }
    if (pathname.startsWith('/content')) {
      initial.add('nav.contentHub');
    }
    if (pathname.startsWith('/work-management')) {
      initial.add('nav.workManagement');
    }
    if (pathname.startsWith('/purchases')) {
      initial.add('nav.purchases');
    }
    if (pathname.startsWith('/email-marketing')) {
      initial.add('nav.emailMarketing');
    }
    if (pathname.startsWith('/shipping')) {
      initial.add('nav.shipping');
    }
    if (pathname.startsWith('/invoices')) {
      initial.add('nav.invoices');
    }
    if (pathname.startsWith('/returns')) {
      initial.add('nav.returns');
    }
    if (pathname.startsWith('/nfc')) {
      initial.add('nav.nfc');
    }
    if (pathname.startsWith('/knowledge-center')) {
      initial.add('nav.knowledgeCenter');
    }
    if (pathname.startsWith('/customer-service')) {
      initial.add('nav.customerService');
    }
    if (pathname.startsWith('/settings') || pathname.startsWith('/finance/integrations')) {
      initial.add('nav.settings');
    }
    return initial;
  });

  const toggleGroup = useCallback((labelKey: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(labelKey)) {
        next.delete(labelKey);
      } else {
        next.add(labelKey);
      }
      return next;
    });
  }, []);

  function isActive(href: string): boolean {
    if (href === '/finance') return pathname === '/finance';
    if (href === '/work-management') return pathname === '/work-management';
    // Creative Lab ist der Arbeitsplatz; Components & AI-Recommendations sind seine Tabs.
    if (href === '/meta-ads/creative-lab') {
      return pathname.startsWith('/meta-ads/creative-lab') || pathname.startsWith('/meta-ads/components') || pathname.startsWith('/meta-ads/ai-insights');
    }
    return pathname === href || (href !== '/' && pathname.startsWith(href + '/'));
  }

  return (
    <>
    {/* Mobile backdrop */}
    {!collapsed && (
      <div className="fixed inset-0 bg-black/40 z-[35] md:hidden" onClick={() => toggleSidebar?.()} />
    )}
    <nav
      className={cn(
        'flex flex-col h-full border-r border-border transition-all duration-300 ease-in-out',
        'bg-gradient-to-b from-white via-white to-gray-50/80',
        'dark:from-[#0f1117] dark:via-[#0f1117] dark:to-[#1a1d2e]/80 dark:border-white/8',
        // Desktop: normal sidebar behavior
        'md:relative md:translate-x-0',
        collapsed ? 'md:w-16' : 'md:w-64',
        // Mobile: overlay sidebar, hidden by default — caps at 90vw for 320px devices
        'fixed inset-y-0 left-0 z-40 w-[min(16rem,90vw)]',
        // Safe-area padding for notched devices (iPhone in landscape)
        'pl-[env(safe-area-inset-left)]',
        collapsed ? '-translate-x-full md:translate-x-0' : 'translate-x-0',
      )}
    >
      {/* Logo */}
      <Link
        href="/home"
        className="flex items-center h-14 px-4 border-b border-transparent hover:bg-gray-50/50 dark:hover:bg-white/[0.03] transition-colors"
        style={{ borderImage: 'linear-gradient(to right, transparent, #e5e7eb, transparent) 1' }}
      >
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-xl bg-gradient-to-br from-primary-500 to-primary-700 flex items-center justify-center shadow-sm">
            <span className="text-xs font-bold text-white tracking-tight">F</span>
          </div>
          {!collapsed && (
            <div className="flex flex-col">
              <span className="text-sm font-bold text-gray-900 dark:text-white tracking-tight">Filapen</span>
              <span className="text-[10px] font-medium text-gray-400 dark:text-gray-500 -mt-0.5 tracking-wide uppercase">Business Hub</span>
            </div>
          )}
        </div>
      </Link>

      {/* Navigation */}
      <div className="flex-1 overflow-y-auto py-3 px-2 scrollbar-thin">
        {orderedNavItems.map((item, navIdx) => {
          const Icon = item.icon;
          const label = t(item.labelKey);
          const active = isActive(item.href);
          const hasChildren = item.children && item.children.length > 0;
          const expanded = expandedGroups.has(item.labelKey);
          const isHubActive = hasChildren && pathname.startsWith(item.href);
          const sectionKey = NAV_ITEM_SECTION[item.labelKey];
          const prevSectionKey = navIdx > 0 ? NAV_ITEM_SECTION[orderedNavItems[navIdx - 1].labelKey] : undefined;
          const showSection = !collapsed && !!sectionKey && sectionKey !== prevSectionKey;

          return (
            <Fragment key={item.labelKey}>
              {showSection && (
                <div className="px-2.5 pt-4 pb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-gray-400 dark:text-gray-500 first:pt-1">
                  {NAV_SECTION_LABELS[sectionKey]}
                </div>
              )}
            <div className="mb-0.5">
              {/* Parent item */}
              {hasChildren ? (
                <button
                  onClick={() => toggleGroup(item.labelKey)}
                  className={cn(
                    'flex items-center w-full rounded-lg px-2.5 py-2 text-sm transition-all duration-200',
                    collapsed ? 'justify-center' : 'gap-2.5',
                    isHubActive
                      ? 'bg-primary-50/80 dark:bg-primary-900/30 text-primary-700 dark:text-primary-300 font-medium border-l-[3px] border-primary-500 pl-2'
                      : 'text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-white/5 hover:text-gray-900 dark:hover:text-gray-200 hover:scale-[1.01] border-l-[3px] border-transparent pl-2',
                  )}
                  title={collapsed ? label : undefined}
                >
                  <Icon className={cn(
                    'h-4.5 w-4.5 flex-shrink-0 transition-colors duration-200',
                    // Modul-Akzentfarbe immer sichtbar — auch wenn nicht aktiv.
                    // Sorgt für den bunten Look ohne Overkill (nur Haupt-
                    // Modul-Icons sind farbig, Sub-Nav bleibt neutral).
                    item.accent ?? 'text-gray-400 dark:text-gray-500',
                    isHubActive && 'drop-shadow-[0_0_8px_currentColor]',
                  )} />
                  {!collapsed && (
                    <>
                      <span className="flex-1 text-left">{label}</span>
                      <ChevronDown className={cn(
                        'h-3.5 w-3.5 text-gray-400 transition-transform duration-200',
                        expanded ? 'rotate-0' : '-rotate-90',
                      )} />
                    </>
                  )}
                </button>
              ) : (
                <Link
                  href={item.href}
                  className={cn(
                    'flex items-center rounded-lg px-2.5 py-2 text-sm transition-all duration-200',
                    collapsed ? 'justify-center' : 'gap-2.5',
                    active
                      ? 'bg-primary-50/80 dark:bg-primary-900/30 text-primary-700 dark:text-primary-300 font-medium border-l-[3px] border-primary-500 pl-2'
                      : 'text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-white/5 hover:text-gray-900 dark:hover:text-gray-200 hover:scale-[1.01] border-l-[3px] border-transparent pl-2',
                  )}
                  title={collapsed ? label : undefined}
                >
                  <Icon className={cn(
                    'h-4.5 w-4.5 flex-shrink-0 transition-colors duration-200',
                    item.accent ?? 'text-gray-400 dark:text-gray-500',
                    active && 'drop-shadow-[0_0_8px_currentColor]',
                  )} />
                  {!collapsed && <span>{label}</span>}
                </Link>
              )}

              {/* Children (accordion) */}
              {hasChildren && !collapsed && (
                <div
                  className={cn(
                    'ml-4 mt-0.5 space-y-0.5 pl-2.5 overflow-hidden transition-all duration-200 ease-in-out',
                    'border-l-[1.5px] border-gray-200/80 dark:border-white/10',
                    expanded
                      ? 'max-h-[60vh] sm:max-h-[500px] opacity-100 overflow-y-auto scrollbar-thin'
                      : 'max-h-0 opacity-0',
                  )}
                >
                  {item.children!.map((child) => {
                    const ChildIcon = child.icon;
                    const childLabel = t(child.labelKey);
                    const childActive = isActive(child.href);
                    const showBadge = child.labelKey === 'nav.approvals' && pendingApprovalCount > 0;

                    return (
                      <Link
                        key={child.href}
                        href={child.href}
                        className={cn(
                          'flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-all duration-150',
                          childActive
                            ? 'bg-primary-50/80 dark:bg-primary-900/30 text-primary-700 dark:text-primary-300 font-medium'
                            : 'text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-white/5 hover:text-gray-700 dark:hover:text-gray-300',
                        )}
                      >
                        <ChildIcon className={cn(
                          'h-3.5 w-3.5 flex-shrink-0',
                          childActive ? 'text-primary-500 dark:text-primary-400' : 'text-gray-400 dark:text-gray-500',
                        )} />
                        <span className="flex-1">{childLabel}</span>
                        {showBadge && (
                          <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-red-500 text-[10px] font-bold text-white">
                            {pendingApprovalCount}
                          </span>
                        )}
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
            </Fragment>
          );
        })}
      </div>

      {/* Bottom section - User */}
      <div className="border-t border-gray-100 dark:border-white/8 px-2 py-2 space-y-0.5">
        <Link
          href="/settings/profile"
          className={cn(
            'flex items-center rounded-lg px-2.5 py-2 hover:bg-gray-50 dark:hover:bg-white/5 transition-colors',
            collapsed ? 'justify-center' : 'gap-2.5',
          )}
        >
          {user?.avatarUrl ? (
            <img
              src={user.avatarUrl}
              alt={user.name || user.email}
              className="h-7 w-7 rounded-full object-cover flex-shrink-0"
            />
          ) : (
            <div className="h-7 w-7 rounded-full bg-gradient-to-br from-primary-400 to-primary-600 flex items-center justify-center flex-shrink-0">
              <span className="text-[10px] font-bold text-white">
                {user?.firstName ? user.firstName.charAt(0).toUpperCase() : user?.name ? user.name.charAt(0).toUpperCase() : 'U'}
              </span>
            </div>
          )}
          {!collapsed && (
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-medium text-gray-900 dark:text-gray-100 truncate">
                {user?.name || 'User'}
              </span>
              <span className="text-[10px] text-gray-400 dark:text-gray-500 truncate">
                {user?.email || 'user@filapen.com'}
              </span>
            </div>
          )}
        </Link>
      </div>
    </nav>
    </>
  );
}

// ---------------------------------------------------------------------------
// Top Bar
// ---------------------------------------------------------------------------

function TopBar({ onToggleSidebar, sidebarCollapsed, user, onLogout, onOpenCommand }: { onToggleSidebar: () => void; sidebarCollapsed: boolean; user: { name: string | null; email: string; firstName?: string | null; avatarUrl?: string | null } | null; onLogout: () => void; onOpenCommand?: () => void }) {
  const pathname = usePathname();
  const router = useRouter();
  const { t } = useTranslation();

  // Compute initial letter for avatar fallback
  const initial = user?.firstName
    ? user.firstName.charAt(0).toUpperCase()
    : user?.name
      ? user.name.charAt(0).toUpperCase()
      : user?.email
        ? user.email.charAt(0).toUpperCase()
        : 'U';

  // Build breadcrumbs from pathname
  const segments = pathname.split('/').filter(Boolean);
  const breadcrumbs = segments.map((seg, i) => ({
    label: seg.charAt(0).toUpperCase() + seg.slice(1),
    href: '/' + segments.slice(0, i + 1).join('/'),
    isLast: i === segments.length - 1,
  }));

  return (
    <header className="flex items-center h-14 px-4 bg-white/80 dark:bg-[#0f1117]/80 backdrop-blur-xl border-b border-gray-200/60 dark:border-white/8 gap-4 sticky top-0 z-10 shadow-[0_1px_2px_rgba(0,0,0,0.02)] dark:shadow-none">
      {/* Sidebar toggle */}
      <button
        onClick={onToggleSidebar}
        className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10 hover:text-gray-600 dark:hover:text-gray-300 transition-all duration-150 active:scale-95"
      >
        {sidebarCollapsed ? (
          <PanelLeft className="h-4.5 w-4.5" />
        ) : (
          <PanelLeftClose className="h-4.5 w-4.5" />
        )}
      </button>

      {/* Breadcrumbs — auf Mobile nur das letzte Element zeigen */}
      <nav className="flex items-center gap-1.5 text-sm min-w-0 flex-shrink overflow-hidden">
        {breadcrumbs.map((crumb, i) => {
          const isLast = crumb.isLast;
          const isHidden = !isLast && breadcrumbs.length > 2;
          return (
            <span
              key={crumb.href}
              className={cn(
                'flex items-center gap-1.5 min-w-0',
                isHidden && 'hidden sm:flex',
              )}
            >
              {i > 0 && <ChevronRight className="h-3 w-3 text-gray-300 flex-shrink-0" />}
              {isLast ? (
                <span className="font-medium text-gray-900 dark:text-white truncate">{crumb.label}</span>
              ) : (
                <Link
                  href={crumb.href}
                  className="text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors duration-150 truncate"
                >
                  {crumb.label}
                </Link>
              )}
            </span>
          );
        })}
      </nav>

      {/* Spacer */}
      <div className="flex-1" />

      {/* Ask Filapen (Cmd+K) */}
      <button
        onClick={onOpenCommand}
        className="hidden md:flex items-center gap-2 rounded-xl border border-gray-200/80 dark:border-white/10 bg-gray-50/80 dark:bg-white/5 px-3 py-1.5 text-sm text-gray-400 w-64 shadow-inner dark:shadow-none transition-all duration-200 hover:border-primary-300 dark:hover:border-primary-500/40 hover:bg-white dark:hover:bg-white/10 cursor-pointer"
      >
        <Search className="h-3.5 w-3.5 text-gray-400" />
        <span>Ask Filapen...</span>
        <span className="ml-auto text-xxs border border-gray-200 dark:border-white/10 rounded-md px-1.5 py-0.5 bg-white dark:bg-white/5 text-gray-400 font-mono">
          ⌘K
        </span>
      </button>

      {/* Theme Toggle */}
      <ThemeToggle />

      {/* Language Switcher */}
      <LanguageSwitcher />

      {/* Notifications */}
      <AdminNotificationBell />

      {/* User name (optional) */}
      {user?.name && (
        <span className="hidden lg:inline text-xs font-medium text-gray-600 dark:text-gray-400">
          {user.name}
        </span>
      )}

      {/* Profile avatar — click opens persönliche Einstellungen */}
      <button
        onClick={() => router.push('/settings/profile')}
        title="Persönliche Einstellungen"
        className="rounded-full transition-all duration-150 hover:ring-2 hover:ring-primary-200 dark:hover:ring-primary-400/40 active:scale-95 overflow-hidden"
      >
        {user?.avatarUrl ? (
          <img
            src={user.avatarUrl}
            alt={user.name || user.email}
            className="h-8 w-8 rounded-full object-cover"
          />
        ) : (
          <div className="h-8 w-8 rounded-full bg-gradient-to-br from-primary-400 to-primary-600 flex items-center justify-center">
            <span className="text-xs font-bold text-white">{initial}</span>
          </div>
        )}
      </button>

      {/* Logout — separate button */}
      <button
        onClick={onLogout}
        title="Abmelden"
        className="rounded-lg p-1.5 text-gray-400 hover:bg-red-50 dark:hover:bg-red-900/20 hover:text-red-600 dark:hover:text-red-400 transition-all duration-150 active:scale-95"
      >
        <LogOut className="h-4 w-4" />
      </button>
    </header>
  );
}

// ---------------------------------------------------------------------------
// Dashboard Layout
// ---------------------------------------------------------------------------

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { sidebarCollapsed, toggleSidebar } = useFinanceUI();
  const { theme, setTheme } = useThemeStore();
  const { logout, setAuth } = useAuthStore();
  const [commandBarOpen, toggleCommandBar] = useCommandBar();
  // Apply User-Theme-Preset als data-theme am <html> (läuft automatisch
  // wenn User sich ändert oder das Theme in Settings gewechselt wird)
  useThemePreset();

  // Read localStorage directly — no Zustand hydration timing needed
  const [authChecked, setAuthChecked] = useState(false);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [currentToken, setCurrentToken] = useState<string | null>(null);
  const [pendingApprovalCount, setPendingApprovalCount] = useState(0);

  useEffect(() => {
    try {
      const stored = localStorage.getItem('filapen-auth');
      if (stored) {
        const parsed = JSON.parse(stored);
        const state = parsed?.state;
        if (state?.token && state?.user) {
          if (state.user.status !== 'active') {
            router.replace('/login');
            return;
          }
          // Force password change if flagged
          if (state.user.mustChangePassword) {
            router.replace('/change-password');
            return;
          }
          setCurrentToken(state.token);
          setCurrentUser(state.user);
          setAuthChecked(true);
          return;
        }
      }
    } catch {
      // corrupted storage — fall through to redirect
    }
    // No valid auth — redirect to login
    router.replace('/login');
  }, [router]);

  // Enforce route-level permission check — redirect to /home if current is forbidden.
  // /home is always accessible so it's the safe fallback.
  useEffect(() => {
    if (!currentUser) return;
    const requiredKey = pathToPermission(pathname);
    if (!hasMenuAccess(currentUser.role, currentUser.menuPermissions, requiredKey)) {
      wbTrace('LAYOUT_REDIRECT_HOME', { key: String(requiredKey) });
      router.replace('/home');
    }
  }, [currentUser, pathname, router]);

  // Auto-collapse sidebar on mobile screens on first load
  useEffect(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 768 && !sidebarCollapsed) {
      toggleSidebar();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Refresh user data from backend on mount — ensures avatar/profile updates
  // made from another session or directly in the DB are reflected here.
  useEffect(() => {
    if (!currentToken) return;
    wbTrace('LAYOUT_AUTH_ME_START');
    fetch(`${API_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${currentToken}` },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((me) => {
        // NUR Booleans — keine Userdaten, keine E-Mail, keine Response.
        // Relevant ist einzig, ob sich etwas geaendert hat, das einen
        // Render-Zweig im Baum anders auswerten koennte.
        const alt = useAuthStore.getState().user as any;
        wbTrace('LAYOUT_AUTH_ME_END', {
          ok: !!(me && me.id),
          userIdentityChanged: !!alt && alt.id !== me?.id,
          roleChanged: !!alt && alt.role !== me?.role,
          orgIdChanged: !!alt && alt.orgId !== me?.orgId,
          orgIdVorhanden: !!me?.orgId,
          themeChanged: !!alt && alt.themePreset !== me?.themePreset,
          themePresetVorhanden: me?.themePreset !== undefined,
          permissionsChanged: !!alt
            && JSON.stringify(alt.menuPermissions ?? []) !== JSON.stringify(me?.menuPermissions ?? []),
        });
        if (me && me.id) {
          // Diese beiden Setter rendern den GESAMTEN Dashboard-Teilbaum neu.
          // Ein Re-Render allein unmountet nichts — entscheidend ist, ob
          // dadurch ein Zweig (OrgPresenceProvider: user?.orgId) kippt.
          wbTrace('AUTH_BEFORE_UPDATE', { orgIdVorher: !!alt?.orgId });
          setAuth(currentToken, me);
          setCurrentUser(me);
          wbTrace('AUTH_AFTER_UPDATE', { orgIdNachher: !!me?.orgId });
        }
      })
      .catch(() => {
        // Silent fail — keep existing cached user
      });
  }, [currentToken, setAuth]);

  // Presence heartbeat — keep the user's online status fresh every 60s while
  // the dashboard is open. Only fires when a valid auth token is present.
  useEffect(() => {
    if (!currentToken) return;
    const ping = () =>
      fetch(`${API_URL}/api/home/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${currentToken}` },
      }).catch(() => {
        // Silent — presence is best-effort
      });
    ping();
    const id = setInterval(ping, 60_000);
    return () => clearInterval(id);
  }, [currentToken]);

  // Fetch pending approval count for admin badge
  useEffect(() => {
    if (!currentToken || !currentUser) return;
    if (currentUser.role !== 'owner' && currentUser.role !== 'admin') return;

    fetch(`${API_URL}/api/admin/pending-users/count`, {
      headers: { Authorization: `Bearer ${currentToken}` },
    })
      .then((res) => res.json())
      .then((data) => {
        if (typeof data.count === 'number') {
          setPendingApprovalCount(data.count);
        }
      })
      .catch(() => {
        // Silently fail — badge just won't show
      });
  }, [currentToken, currentUser]);

  // Listen for system preference changes (only relevant when theme='system').
  // Theme is already applied by the inline <script> in layout.tsx + Zustand's
  // onRehydrateStorage. Do NOT call setTheme(theme) on mount — that would
  // flash to 'light' before Zustand hydrates the persisted value.
  useEffect(() => {
    if (theme === 'system') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const handler = () => setTheme('system');
      mq.addEventListener('change', handler);
      return () => mq.removeEventListener('change', handler);
    }
  }, [theme, setTheme]);

  const handleLogout = useCallback(() => {
    logout();
    router.replace('/login');
  }, [logout, router]);

  // Don't render dashboard content until auth is confirmed
  if (!authChecked) {
    return (
      <div className="flex h-screen items-center justify-center bg-surface-secondary dark:bg-[#0f1117]">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-theme-2 border-t-transparent" />
      </div>
    );
  }

  return (
    <OrgPresenceProvider>
    <ToastProvider>
    <GlobalErrorBridge />
    <ConfirmProvider>
    <div className="flex h-[100dvh] md:h-screen overflow-hidden bg-surface-secondary dark:bg-[#0f1117]">
      {/* Sidebar */}
      <Sidebar collapsed={sidebarCollapsed} user={currentUser} pendingApprovalCount={pendingApprovalCount} toggleSidebar={toggleSidebar} />

      {/* Main area */}
      <div className="flex flex-1 flex-col overflow-hidden">
        <TopBar
          onToggleSidebar={toggleSidebar}
          sidebarCollapsed={sidebarCollapsed}
          user={currentUser}
          onLogout={handleLogout}
          onOpenCommand={toggleCommandBar}
        />

        {/* Content — respects safe-area on notched mobile devices */}
        <main
          className="flex-1 overflow-auto p-3 sm:p-4 md:p-6"
          style={{
            // Bottom: BottomNav height (64px) + safe-area + breathing room on mobile
            paddingBottom: 'calc(5rem + env(safe-area-inset-bottom))',
            paddingLeft: 'max(0.75rem, env(safe-area-inset-left))',
            paddingRight: 'max(0.75rem, env(safe-area-inset-right))',
          }}
        >
          {children}
        </main>
      </div>

      {/* Global Cmd+K command bar */}
      <CommandBar open={commandBarOpen} onClose={toggleCommandBar} />

      {/* Global messenger — always visible */}
      <GlobalMessenger />

      {/* Mobile bottom navigation */}
      <BottomNav />
    </div>
    </ConfirmProvider>
    </ToastProvider>
    </OrgPresenceProvider>
  );
}
