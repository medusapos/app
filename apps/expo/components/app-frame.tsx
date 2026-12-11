// v2's app frame, from TallyUI's NavRail and NavDrawer: the icon rail beside every signed-in area on a wide window, a
// slide-over drawer opened from the header's menu button on a phone. Not TallyUI's AppShell: its menu state is read
// only by TallyUI's RegisterBar (an unexported hook), which would add a second menu button to the register bar.
// Navigation is modelled on the Tally Woo app's rail-routes.ts: the stack stays at most Sale plus one area.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform, Pressable, View, useWindowDimensions } from 'react-native';
import { router, usePathname, type Href } from 'expo-router';
import { Line } from 'react-native-svg';
import { ActivityHeartbeatIcon, CashRegisterIcon, ChartLineIcon, createSvgIcon, DiscountIcon, GiftIcon, IconButton, NavDrawer, NavRail, ReceiptIcon, SettingsIcon, Text, UsersIcon, type ShellNavItem } from '@tallyui/components';
import { version as appVersion } from '../package.json';
import { FrameRailContext } from '../lib/frame-rail';
import type { Session } from '../lib/session';
import { useShortcut, useShortcutKeys } from '../lib/shortcuts';
import { AboutDialog } from './about-dialog';
import { AccountButton } from './account-button';
import { ShortcutsSheet } from './shortcuts-sheet';

// TallyUI's one layout boundary (AppShell's WIDE_MIN_WIDTH / WIDE_MIN_HEIGHT, @tallyui/components 3.18.0
// src/shell/app-shell.tsx l.16-17): at least 768 wide AND 480 tall gets the rail, anything smaller the drawer.
const WIDE_MIN_WIDTH = 768;
const WIDE_MIN_HEIGHT = 480;

// TallyUI draws this from the chosen set's `menu` glyph; it does not export a MenuIcon, so this is the fallback render.
const MenuIcon = createSvgIcon('MenuIcon', () => <><Line x1={4} y1={6} x2={20} y2={6} /><Line x1={4} y1={12} x2={20} y2={12} />
  <Line x1={4} y1={18} x2={20} y2={18} /></>, 'menu');

// v2 names this menu entry "Store health" in versioned_docs/version-2.x/settings/index.mdx.
export const HEALTH_AREA_LABEL = 'Store health';

export const FRAME_AREAS = [
  // v2's menu labels its first entry "POS" (docs/v2-parity/demo-shots/17-menu-demo-phone.jpg).
  // v2 uses its `register` glyph here (_layout.tsx:36).
  { id: 'sale', label: 'POS', href: '/', Icon: CashRegisterIcon },
  { id: 'products', label: 'Products', href: '/products', Icon: GiftIcon },
  { id: 'orders', label: 'Orders', href: '/orders', Icon: ReceiptIcon },
  // v2's percent glyph between Orders and Customers (AUDIT 32): read-only, Medusa Admin makes the codes.
  { id: 'coupons', label: 'Coupons', href: '/coupons', Icon: DiscountIcon },
  { id: 'customers', label: 'Customers', href: '/customers', Icon: UsersIcon },
  { id: 'reports', label: 'Reports', href: '/reports', Icon: ChartLineIcon },
  // v2's heartbeat entry, above Settings in the bottom group (AUDIT 27).
  { id: 'health', label: HEALTH_AREA_LABEL, href: '/health', Icon: ActivityHeartbeatIcon, group: 'bottom' },
  { id: 'settings', label: 'Settings', href: '/settings', Icon: SettingsIcon, group: 'bottom' },
] as const;
export type FrameAreaId = (typeof FRAME_AREAS)[number]['id'];
const hrefOf = (id: FrameAreaId) => FRAME_AREAS.find((area) => area.id === id)!.href;

/** The area a pathname is, or null off the eight areas (/login, /demo). */
export function frameAreaFor(pathname: string): FrameAreaId | null {
  return FRAME_AREAS.find((area) => area.href === pathname)?.id ?? null;
}

/**
 * null when from === to; back to the sale dismisses to it (keeping its sale; with no sale under the area, opened by
 * URL, dismissTo replaces); from the sale an area is pushed over it; an area replaces an area, so Back never cycles.
 */
export function frameStep(from: FrameAreaId, to: FrameAreaId): { method: 'push' | 'replace' | 'dismissTo'; href: string } | null {
  if (from === to) return null;
  if (to === 'sale') return { method: 'dismissTo', href: '/' };
  return { method: from === 'sale' ? 'push' : 'replace', href: hrefOf(to) };
}

/** The Sale's account: the avatar's name and initials, and how to open the Sale's user sheet from an area. */
export type FrameAccount = { displayName: string; initials: string; open: () => void };
export function sessionAccount(session: { name?: string | null; email: string }) {
  const initials = (session.name ? session.name.trim().split(/\s+/).slice(0, 2).map((word) => word[0]).join('') : session.email[0]).toUpperCase();
  return { displayName: session.name || session.email, initials };
}
type FrameState = {
  openRequest?: { current: boolean };
  openMenu?: () => void; setBadge: (id: FrameAreaId, badge: number | string) => void;
  account: FrameAccount | null; setAccount: (account: FrameAccount | null) => void;
  setHealthWarning: (warning: boolean) => void;
};
const FrameContext = createContext<FrameState>({ setBadge: () => {}, account: null, setAccount: () => {}, setHealthWarning: () => {} });

/** Opens the phone's drawer; undefined on a wide window and off the frame. */
export function useFrameMenu(): (() => void) | undefined {
  return useContext(FrameContext).openMenu;
}

/** Publishes an area's badge count to the frame (cleared on unmount). */
export function useFrameBadge(id: FrameAreaId, badge: number | string) {
  const { setBadge } = useContext(FrameContext);
  useEffect(() => setBadge(id, badge), [setBadge, id, badge]);
  useEffect(() => () => setBadge(id, 0), [setBadge, id]);
}

/** Publishes whether the Health entry shows its amber dot (cleared on unmount). */
export function useFrameHealthWarning(warning: boolean) {
  const { setHealthWarning } = useContext(FrameContext);
  useEffect(() => setHealthWarning(warning), [setHealthWarning, warning]);
  useEffect(() => () => setHealthWarning(false), [setHealthWarning]);
}

/** The Sale publishes its account to the frame (cleared on unmount); `open` is read through a ref, so it may change. */
export function useFrameAccountPublisher(account: FrameAccount | null) {
  const { setAccount } = useContext(FrameContext);
  const openRef = useRef(account?.open);
  openRef.current = account?.open;
  const open = useCallback(() => openRef.current?.(), []);
  const { displayName, initials } = account ?? {};
  const published = !!account;
  useEffect(() => setAccount(published ? { displayName: displayName!, initials: initials!, open } : null),
    [setAccount, published, displayName, initials, open]);
  useEffect(() => () => setAccount(null), [setAccount]);
}

export function useFrameAccountOpenRequest(onRequest: () => void) {
  const { openRequest } = useContext(FrameContext);
  useEffect(() => { if (openRequest?.current) { openRequest.current = false; onRequest(); } }, [openRequest, onRequest]);
}
/** The published Sale account or the session fallback; null off the frame or signed out. */
export function useFrameAccount(): FrameAccount | null {
  return useContext(FrameContext).account;
}

/** An area's account avatar, opening the Sale's user sheet when an account is available. */
export function AreaAccountButton() {
  const account = useFrameAccount();
  if (!account) return null;
  return <AccountButton testID="area-user-menu" displayName={account.displayName} initials={account.initials} onPress={account.open} />;
}

/** An area header's headerLeft: the drawer's 44 px menu button on a phone, nothing on a wide window. */
export function FrameMenuButton() {
  const openMenu = useFrameMenu();
  if (!openMenu) return null;
  return <IconButton testID="frame-menu" accessibilityLabel="Menu" onPress={openMenu} className="ml-1 h-11 w-11">
    <View className="text-foreground"><MenuIcon size={24} /></View>
  </IconButton>;
}

// v2's version line at the foot of the rail and the drawer. Sidebar ink, not muted: muted-foreground on the rail's
// tint is 4.3:1, under AA. A press opens About MedusaPOS, as v2's line opens About WCPOS (DEMO 01.1).
// The drawer spells out “Version”, as v2's drawer does.
function VersionLine({ testID, className, onPress, label = 'v' }: { testID: string; className: string; onPress: () => void; label?: 'v' | 'Version' }) {
  return <Pressable testID={`${testID}-button`} accessibilityRole="button" accessibilityLabel="About MedusaPOS"
    onPress={onPress} className="hover:opacity-80">
    <Text testID={testID} className={`text-xs text-sidebar-foreground ${className}`} numberOfLines={1}>
      {`${label} ${appVersion}`}
    </Text>
  </Pressable>;
}

export function AppFrame({ signedIn, fallbackAccount, store = null, children }: { signedIn: boolean;
  fallbackAccount?: ReturnType<typeof sessionAccount> | null; store?: Pick<Session, 'baseUrl' | 'token'> | null; children: ReactNode }) {
  const pathname = usePathname();
  const { width, height } = useWindowDimensions();
  const wide = width >= WIDE_MIN_WIDTH && height >= WIDE_MIN_HEIGHT;
  const active = signedIn ? frameAreaFor(pathname) : null;
  const [menuOpen, setMenuOpen] = useState(false);
  // Widening past the boundary swaps the drawer for the rail; it must not reopen on the next shrink (as AppShell).
  if ((wide || !active) && menuOpen) setMenuOpen(false);
  const [badges, setBadges] = useState<Partial<Record<FrameAreaId, number | string>>>({});
  const setBadge = useCallback((id: FrameAreaId, badge: number | string) =>
    setBadges((prev) => (prev[id] ?? 0) === badge ? prev : { ...prev, [id]: badge }), []);
  const [healthWarning, setHealthWarning] = useState(false);
  const openMenu = useCallback(() => setMenuOpen(true), []);
  const [account, setAccount] = useState<FrameAccount | null>(null);
  const openRequest = useRef(false);
  const state = useMemo(() => ({ setBadge, openMenu: active && !wide ? openMenu : undefined,
    account: signedIn ? account ?? (fallbackAccount ? { ...fallbackAccount, open: () => { openRequest.current = true; router.dismissTo('/'); } } : null) : null,
    setAccount, openRequest, setHealthWarning }), [setBadge, openMenu, active, wide, signedIn, account, fallbackAccount]);
  // The red count takes the icon's shoulder; Health's amber "Needs a look" dot appears only without a count.
  const healthDot = <View testID="nav-item-health-warning" role="img" accessibilityLabel="Needs a look"
    className="absolute -right-1 -top-0.5 h-2.5 w-2.5 rounded-full bg-warning" />;
  const items: ShellNavItem[] = FRAME_AREAS.map(({ id, label, Icon, ...area }) => ({
    id, label, icon: <><Icon size={24} />{id === 'health' && healthWarning && !badges.health ? healthDot : null}</>,
    badge: badges[id] || undefined, group: 'group' in area ? area.group : 'top',
  }));
  const navigate = (to: string) => {
    const step = active && frameStep(active, to as FrameAreaId);
    if (step) router[step.method](step.href as Href);
  };
  // v2's hotkeys (web only): the frame offers Orders and the help sheet in every signed-in area.
  const shortcuts = active !== null && Platform.OS === 'web';
  const [helpOpen, setHelpOpen] = useState(false);
  if (!shortcuts && helpOpen) setHelpOpen(false);
  const openHelp = useCallback(() => setHelpOpen(true), []);
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  useShortcut('orders.open', shortcuts && active !== 'orders' ? () => navigate('orders') : null);
  useShortcut('help.open', shortcuts ? openHelp : null);
  useShortcutKeys(shortcuts, openHelp, helpOpen, closeHelp);
  const [aboutOpen, setAboutOpen] = useState(false);
  if (!active && aboutOpen) setAboutOpen(false);
  const openAbout = () => setAboutOpen(true);
  // The drawer closes first, so two modals never stack.
  const openAboutFromDrawer = () => { setMenuOpen(false); setAboutOpen(true); };
  // One tree whether or not the frame shows, so signing in or out never remounts the Stack under it.
  return <FrameContext.Provider value={state}><FrameRailContext.Provider value={active !== null && wide}>
    <View testID={active ? 'app-frame' : undefined} className="flex-1 flex-row bg-background">
      {active && wide ? (
        <View testID="frame-rail" className="z-10">
          <NavRail items={items} activeId={active} onNavigate={navigate} className="flex-1"
            footer={<VersionLine testID="frame-version" className="pb-2 text-center" onPress={openAbout} />} />
        </View>
      ) : null}
      <View className="min-w-0 flex-1">{children}</View>
      {/* v2's phone drawer starts on its POS row; the phone header names the store and register (DEMO-PARITY row 17b). */}
      {active && !wide ? <NavDrawer open={menuOpen} onOpenChange={setMenuOpen} items={items} activeId={active}
        onNavigate={navigate} footer={<VersionLine testID="frame-drawer-version" label="Version" className="px-5 pb-4" onPress={openAboutFromDrawer} />} /> : null}
      {shortcuts ? <ShortcutsSheet open={helpOpen} onOpenChange={setHelpOpen} /> : null}
      {active ? <AboutDialog open={aboutOpen} onOpenChange={setAboutOpen} store={store} /> : null}
    </View>
  </FrameRailContext.Provider></FrameContext.Provider>;
}
