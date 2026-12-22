// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { router, usePathname } from 'expo-router';
import { PortalHost } from '@tallyui/primitives';
import { AppFrame, AreaAccountButton, FrameMenuButton, HEALTH_AREA_LABEL, frameAreaFor, frameStep, sessionAccount, useFrameAccountOpenRequest, useFrameAccountPublisher, useFrameBadge, useFrameHealthWarning } from '../components/app-frame';
import { useFrameRail } from '../lib/frame-rail';
import { CashRegisterIcon, ICON_SETS, IconSetProvider, ShoppingCartIcon, type IconSetId } from '@tallyui/components';
import { readPluginInfoSummary } from '../lib/plugin-contract';
import { resetPluginSummary } from '../lib/plugin-summary';
import { version as appVersion } from '../package.json';
import { setWindowWidth } from './window-width';

vi.mock('expo-router', () => ({
  usePathname: vi.fn(() => '/'),
  router: { push: vi.fn(), replace: vi.fn(), dismissTo: vi.fn() },
}));
vi.mock('../lib/plugin-contract', () => ({ readPluginInfoSummary: vi.fn() }));

function Area({ count = 0 }: { count?: number | string }) {
  useFrameBadge('orders', count);
  return <FrameMenuButton />;
}

function HealthFlag({ warning }: { warning: boolean }) {
  useFrameHealthWarning(warning);
  return null;
}

function mount(pathname: string, { signedIn = true, count = 0 } = {}) {
  vi.mocked(usePathname).mockReturnValue(pathname);
  return render(<AppFrame signedIn={signedIn}><Area count={count} /></AppFrame>);
}

const navIds = (root: ParentNode = document) => Array.from(root.querySelectorAll('[data-testid^="nav-item-"]'))
  .map((node) => node.getAttribute('data-testid')).filter((id) => !id!.endsWith('-badge') && !id!.endsWith('-warning'));

beforeEach(() => setWindowWidth(1440, 900));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete (document.documentElement as { clientWidth?: number }).clientWidth;
  delete (document.documentElement as { clientHeight?: number }).clientHeight;
});

describe('AppFrame icons', () => {
  it('draws the rail\'s POS glyph from the chosen icon set', () => {
    const glyph = (set: IconSetId) => {
      vi.mocked(usePathname).mockReturnValue('/');
      const view = render(<IconSetProvider set={ICON_SETS[set]}><AppFrame signedIn><Area /></AppFrame></IconSetProvider>);
      const html = screen.getByTestId('nav-item-sale').innerHTML;
      view.unmount();
      return html;
    };
    expect(glyph('phosphor')).not.toBe(glyph('tabler'));
  });

  it.each([
    ['rail', 'tabler'], ['rail', 'phosphor'], ['rail', 'hugeicons'], ['drawer', 'tabler'],
  ] as const)('draws the register, not the cart, in the %s POS row with %s', (surface, set) => {
    if (surface === 'drawer') setWindowWidth(390, 844);
    vi.mocked(usePathname).mockReturnValue('/');
    render(
      <IconSetProvider set={ICON_SETS[set]}>
        <AppFrame signedIn><Area /></AppFrame>
        <span data-testid="register-reference"><CashRegisterIcon /></span>
        <span data-testid="cart-reference"><ShoppingCartIcon /></span>
      </IconSetProvider>,
    );
    if (surface === 'drawer') fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const nav = screen.getByTestId(surface === 'drawer' ? 'nav-drawer-panel' : 'nav-rail');
    const glyph = within(nav).getByTestId('nav-item-sale').querySelector('svg')!.innerHTML;
    const register = screen.getByTestId('register-reference').querySelector('svg')!.innerHTML;
    const cart = screen.getByTestId('cart-reference').querySelector('svg')!.innerHTML;
    expect(register).not.toBe(cart);
    expect(glyph).toBe(register);
    expect(glyph).not.toBe(cart);
  });

  it('draws the Reports glyph from the chosen icon set', () => {
    const glyph = (set: IconSetId) => {
      vi.mocked(usePathname).mockReturnValue('/');
      const view = render(<IconSetProvider set={ICON_SETS[set]}><AppFrame signedIn><Area /></AppFrame></IconSetProvider>);
      const html = screen.getByTestId('nav-item-reports').innerHTML;
      view.unmount();
      return html;
    };
    expect(glyph('phosphor')).not.toBe(glyph('tabler'));
  });

  it('draws the phone menu button from the chosen icon set', () => {
    setWindowWidth(390, 844);
    const glyph = (set: IconSetId) => {
      vi.mocked(usePathname).mockReturnValue('/');
      const view = render(<IconSetProvider set={ICON_SETS[set]}><AppFrame signedIn><Area /></AppFrame></IconSetProvider>);
      const html = screen.getByRole('button', { name: 'Menu' }).innerHTML;
      view.unmount();
      return html;
    };
    expect(glyph('phosphor')).not.toBe(glyph('tabler'));
  });
});

describe('AppFrame on a wide window', () => {
  it('tells its children the rail is drawn only on a window at least 768 wide and 480 tall', () => {
    const RailProbe = () => <span data-testid="rail-probe">{String(useFrameRail())}</span>;
    const rail = (width: number, height: number) => {
      setWindowWidth(width, height);
      vi.mocked(usePathname).mockReturnValue('/');
      const view = render(<AppFrame signedIn><RailProbe /></AppFrame>);
      const text = screen.getByTestId('rail-probe').textContent;
      view.unmount();
      return text;
    };
    expect(rail(1440, 900)).toBe('true');
    expect(rail(700, 900)).toBe('false');
    expect(rail(1024, 400)).toBe('false');
  });

  it('shows the package version through the rail\'s own footer, under its bottom items', () => {
    mount('/');
    const version = screen.getByTestId('frame-version');
    expect(version.textContent).toBe(`v ${appVersion}`);
    expect(screen.getByTestId('nav-rail-footer').contains(version)).toBe(true);
    expect(screen.getByTestId('nav-rail').contains(version)).toBe(true);
    expect(screen.getByTestId('frame-rail').contains(screen.getByTestId('nav-rail'))).toBe(true);
    expect(screen.getByTestId('nav-item-settings').compareDocumentPosition(version) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows no version on /login or when signed out', () => {
    for (const [pathname, signedIn] of [['/login', true], ['/', false]] as const) {
      mount(pathname, { signedIn });
      expect(screen.queryByTestId('frame-version')).toBeNull();
      cleanup();
    }
  });

  it('draws the rail with POS, Products, Orders, Coupons, Customers, Reports, Store health and Settings in that order, and no menu button', () => {
    mount('/');
    expect(screen.getByTestId('app-frame')).toBeTruthy();
    expect(screen.getByTestId('nav-rail')).toBeTruthy();
    expect(navIds()).toEqual(['nav-item-sale', 'nav-item-products', 'nav-item-orders', 'nav-item-coupons', 'nav-item-customers', 'nav-item-reports', 'nav-item-health', 'nav-item-settings']);
    expect(['POS', 'Products', 'Orders', 'Coupons', 'Customers', 'Reports', 'Store health', 'Settings'].map((name) => screen.getByRole('button', { name }).getAttribute('data-testid')))
      .toEqual(navIds());
    expect(screen.queryByTestId('frame-menu')).toBeNull();
  });

  it('the first entry reads POS, as v2\'s menu does, on the rail and in the drawer', () => {
    mount('/');
    const rail = screen.getByTestId('nav-rail');
    expect(navIds(rail)[0]).toBe('nav-item-sale');
    expect(within(rail).getByRole('button', { name: 'POS' }).getAttribute('data-testid')).toBe('nav-item-sale');
    expect(within(rail).queryByRole('button', { name: 'Sale' })).toBeNull();
    cleanup();
    setWindowWidth(390, 844);
    mount('/');
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const panel = screen.getByTestId('nav-drawer-panel');
    expect(navIds(panel)[0]).toBe('nav-item-sale');
    expect(within(panel).getByRole('button', { name: 'POS' }).getAttribute('data-testid')).toBe('nav-item-sale');
    expect(within(panel).queryByRole('button', { name: 'Sale' })).toBeNull();
  });

  it('uses the Store health label on the rail and in the drawer', () => {
    expect(HEALTH_AREA_LABEL).toBe('Store health');
    mount('/');
    const rail = within(screen.getByTestId('nav-rail'));
    expect(rail.getByRole('button', { name: HEALTH_AREA_LABEL })).toBe(rail.getByTestId('nav-item-health'));
    act(() => setWindowWidth(390, 844));
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const drawer = within(screen.getByTestId('nav-drawer-panel'));
    expect(drawer.getByRole('button', { name: HEALTH_AREA_LABEL })).toBe(drawer.getByTestId('nav-item-health'));
  });

  it('draws the Store health entry\'s amber dot while the health flag is set, labelled Needs a look, and drops it when cleared', () => {
    const frame = (warning: boolean) => <AppFrame signedIn><HealthFlag warning={warning} /></AppFrame>;
    vi.mocked(usePathname).mockReturnValue('/');
    const view = render(frame(true));
    const health = screen.getByTestId('nav-item-health');
    expect(within(health).getByTestId('nav-item-health-badge').textContent).toBe('');
    expect(health.getAttribute('aria-label')).toBe('Store health, Needs a look');
    view.rerender(frame(false));
    expect(screen.queryByTestId('nav-item-health-badge')).toBeNull();
    expect(health.getAttribute('aria-label')).toBe('Store health');
    view.rerender(frame(true));
    expect(screen.getByTestId('nav-item-health-badge')).toBeTruthy();
    view.rerender(<AppFrame signedIn>{null}</AppFrame>);
    expect(screen.queryByTestId('nav-item-health-badge')).toBeNull();
  });

  it('shows the health count instead of the warning dot and its label', () => {
    function HealthCount() {
      useFrameBadge('health', 3);
      return null;
    }
    vi.mocked(usePathname).mockReturnValue('/');
    render(<AppFrame signedIn><HealthFlag warning /><HealthCount /></AppFrame>);
    const health = screen.getByTestId('nav-item-health');
    expect(within(health).getByTestId('nav-item-health-badge').textContent).toBe('3');
    expect(health.getAttribute('aria-label')).toBe('Store health');
  });

  it('shows the attention count on Orders and hides it at 0', () => {
    const view = mount('/', { count: 3 });
    expect(screen.getByTestId('nav-item-orders-badge').textContent).toBe('3');
    view.rerender(<AppFrame signedIn><Area count={0} /></AppFrame>);
    expect(screen.queryByTestId('nav-item-orders-badge')).toBeNull();
  });

  it('a string badge (99+) is drawn as given', () => {
    vi.mocked(usePathname).mockReturnValue('/');
    render(<AppFrame signedIn><Area count="99+" /></AppFrame>);
    expect(screen.getByTestId('nav-item-orders-badge').textContent).toBe('99+');
  });

  it('pushes an area over the sale, replaces between areas, dismisses back to / and ignores the current area', () => {
    mount('/');
    fireEvent.click(screen.getByTestId('nav-item-sale'));
    fireEvent.click(screen.getByTestId('nav-item-orders'));
    expect(router.push).toHaveBeenCalledExactlyOnceWith('/orders');
    cleanup();
    mount('/orders');
    fireEvent.click(screen.getByTestId('nav-item-orders'));
    fireEvent.click(screen.getByTestId('nav-item-reports'));
    expect(router.replace).toHaveBeenCalledExactlyOnceWith('/reports');
    fireEvent.click(screen.getByTestId('nav-item-sale'));
    expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    expect(router.push).toHaveBeenCalledTimes(1);
  });

  it('marks the current route active', () => {
    mount('/settings');
    expect(screen.getByTestId('nav-item-settings').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('nav-item-sale').getAttribute('aria-current')).toBeNull();
  });

  it('draws no frame on /login, /demo or when signed out', () => {
    for (const [path, signedIn] of [['/login', true], ['/demo', true], ['/', false]] as const) {
      mount(path, { signedIn });
      expect(screen.queryByTestId('app-frame')).toBeNull();
      expect(screen.queryByTestId('nav-rail')).toBeNull();
      cleanup();
    }
  });
});

describe('frameStep', () => {
  it('is null to the same area, dismisses to /, pushes from the sale and replaces between areas', () => {
    expect(frameAreaFor('/health')).toBe('health');
    expect(frameAreaFor('/coupons')).toBe('coupons');
    expect(frameStep('sale', 'health')).toEqual({ method: 'push', href: '/health' });
    expect(frameStep('health', 'settings')).toEqual({ method: 'replace', href: '/settings' });
    expect(frameStep('health', 'sale')).toEqual({ method: 'dismissTo', href: '/' });
    expect(frameStep('orders', 'orders')).toBeNull();
    expect(frameStep('settings', 'sale')).toEqual({ method: 'dismissTo', href: '/' });
    expect(frameStep('sale', 'reports')).toEqual({ method: 'push', href: '/reports' });
    expect(frameStep('orders', 'settings')).toEqual({ method: 'replace', href: '/settings' });
  });
});

describe('AppFrame on a phone', () => {
  it('shows the package version at the drawer\'s foot through its footer, and none with the drawer closed', () => {
    setWindowWidth(390, 844);
    mount('/');
    expect(screen.queryByTestId('frame-version')).toBeNull();
    expect(screen.queryByTestId('frame-drawer-version')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const version = screen.getByTestId('frame-drawer-version');
    expect(version.textContent).toBe(`Version ${appVersion}`);
    expect(screen.getByTestId('nav-drawer-footer').contains(version)).toBe(true);
    expect(screen.getByTestId('nav-drawer-panel').contains(version)).toBe(true);
    expect(screen.getByTestId('nav-item-settings').compareDocumentPosition(version) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('frame-version')).toBeNull();
  });

  it('starts the drawer on its POS row, with no block above it', () => {
    setWindowWidth(390, 844);
    mount('/');
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const panel = screen.getByTestId('nav-drawer-panel');
    expect(panel.textContent).toMatch(/^POS/);
    expect(panel.querySelector('[data-testid^="nav-item-"]')?.getAttribute('data-testid')).toBe('nav-item-sale');
  });

  it('has no rail; the 44 px menu button opens the drawer, which navigates and closes', async () => {
    setWindowWidth(390, 844);
    mount('/', { count: 2 });
    expect(screen.queryByTestId('nav-rail')).toBeNull();
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(screen.getByTestId('nav-drawer')).toBeTruthy();
    expect(screen.getByTestId('nav-item-orders-badge').textContent).toBe('2');
    fireEvent.click(screen.getByTestId('nav-item-orders'));
    expect(router.push).toHaveBeenCalledExactlyOnceWith('/orders');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
  });

  it('lists POS, Products, Orders, Coupons, Customers, Reports, Store health and Settings in the drawer in v2\'s order', () => {
    setWindowWidth(390, 844);
    mount('/');
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const panel = screen.getByTestId('nav-drawer-panel');
    expect(navIds(panel)).toEqual(['nav-item-sale', 'nav-item-products', 'nav-item-orders', 'nav-item-coupons', 'nav-item-customers', 'nav-item-reports', 'nav-item-health', 'nav-item-settings']);
    expect(['POS', 'Products', 'Orders', 'Coupons', 'Customers', 'Reports', 'Store health', 'Settings'].map((name) => within(panel).getByRole('button', { name }).getAttribute('data-testid')))
      .toEqual(navIds(panel));
  });

  it('the drawer\'s Store health row carries the amber dot while the flag is set, and none once cleared', () => {
    setWindowWidth(390, 844);
    vi.mocked(usePathname).mockReturnValue('/');
    const frame = (warning: boolean) => <AppFrame signedIn><HealthFlag warning={warning} /><FrameMenuButton /></AppFrame>;
    const view = render(frame(true));
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const panel = screen.getByTestId('nav-drawer-panel');
    const health = within(panel).getByRole('button', { name: 'Store health, Needs a look' });
    expect(health.getAttribute('data-testid')).toBe('nav-item-health');
    expect(within(health).getByTestId('nav-item-health-badge').textContent).toBe('');
    view.rerender(frame(false));
    expect(within(panel).queryByTestId('nav-item-health-badge')).toBeNull();
    expect(health.getAttribute('aria-label')).toBe('Store health');
  });

  it('a phone on its side (844 x 390) is a phone', () => {
    setWindowWidth(844, 390);
    mount('/orders');
    expect(screen.queryByTestId('nav-rail')).toBeNull();
    expect(screen.getByTestId('frame-menu')).toBeTruthy();
  });

  it('keeps the tablet rail when the keyboard shrinks the visual viewport', () => {
    const { clientWidth, clientHeight } = document.documentElement;
    setWindowWidth(960, 640);
    try {
      mount('/orders');
      expect(screen.getByTestId('nav-rail')).toBeTruthy();
      Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 300 });
      fireEvent.resize(window);
      expect(window.innerHeight).toBe(640);
      expect(screen.getByTestId('nav-rail')).toBeTruthy();
      expect(screen.queryByTestId('frame-menu')).toBeNull();
    } finally {
      act(() => setWindowWidth(clientWidth, clientHeight));
    }
  });
});

describe('the account channel (row 14a)', () => {
  const fallbackAccount = { displayName: 'Dana Cole', initials: 'DC' };

  it("with no Sale under the area, the frame draws the signed-in user's avatar, which goes to the Sale", () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    render(<AppFrame signedIn fallbackAccount={fallbackAccount}><AreaAccountButton /></AppFrame>);
    const button = screen.getByRole('button', { name: 'Account: Dana Cole' });
    expect(within(button).getByTestId('area-user-menu-avatar').textContent).toBe('DC');
    fireEvent.click(button);
    expect(router.dismissTo).toHaveBeenCalledOnce();
    expect(router.dismissTo).toHaveBeenCalledWith('/');
  });

  it('after the fallback avatar is pressed, the Sale opens its user sheet once', () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    const openSheet = vi.fn();
    function Sale() {
      useFrameAccountOpenRequest(openSheet);
      return null;
    }
    const frame = (showSale: boolean) => <AppFrame signedIn fallbackAccount={fallbackAccount}>
      {showSale ? <Sale /> : <AreaAccountButton />}
    </AppFrame>;
    const { rerender } = render(frame(true));
    expect(openSheet).not.toHaveBeenCalled();
    rerender(frame(false));
    fireEvent.click(screen.getByRole('button', { name: 'Account: Dana Cole' }));
    rerender(frame(true));
    expect(openSheet).toHaveBeenCalledOnce();
    rerender(frame(false));
    rerender(frame(true));
    expect(openSheet).toHaveBeenCalledOnce();
  });

  it('a published account wins over the fallback', () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    const open = vi.fn();
    render(<AppFrame signedIn fallbackAccount={{ displayName: 'Ana', initials: 'A' }}><Publisher open={open} /><AreaAccountButton /></AppFrame>);
    fireEvent.click(screen.getByRole('button', { name: 'Account: Dana Cole' }));
    expect(open).toHaveBeenCalledOnce();
    expect(router.dismissTo).not.toHaveBeenCalled();
  });

  it('signed out, the fallback draws nothing', () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    render(<AppFrame signedIn={false} fallbackAccount={fallbackAccount}><AreaAccountButton /></AppFrame>);
    expect(screen.queryByTestId('area-user-menu')).toBeNull();
  });

  it("sessionAccount keeps the Sale's name and initials rule", () => {
    expect(sessionAccount({ name: 'Dana Cole', email: 'd@x.test' })).toEqual(fallbackAccount);
    expect(sessionAccount({ name: '', email: 'ana@store.test' })).toEqual({ displayName: 'ana@store.test', initials: 'A' });
  });

  function Publisher({ open }: { open: () => void }) {
    useFrameAccountPublisher({ displayName: 'Dana Cole', initials: 'DC', open });
    return null;
  }

  it('a published account draws the area avatar, named for the user, which calls open once', () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    const open = vi.fn();
    render(<AppFrame signedIn><Publisher open={open} /><AreaAccountButton /></AppFrame>);
    const button = screen.getByRole('button', { name: 'Account: Dana Cole' });
    expect(button.getAttribute('data-testid')).toBe('area-user-menu');
    expect(within(button).getByTestId('area-user-menu-avatar').textContent).toBe('DC');
    fireEvent.click(button);
    expect(open).toHaveBeenCalledOnce();
  });

  it('draws nothing with no publisher, or once the publisher unmounts', () => {
    vi.mocked(usePathname).mockReturnValue('/orders');
    const { rerender } = render(<AppFrame signedIn><AreaAccountButton /></AppFrame>);
    expect(screen.queryByTestId('area-user-menu')).toBeNull();
    rerender(<AppFrame signedIn><Publisher open={vi.fn()} /><AreaAccountButton /></AppFrame>);
    expect(screen.getByTestId('area-user-menu')).toBeTruthy();
    rerender(<AppFrame signedIn><AreaAccountButton /></AppFrame>);
    expect(screen.queryByTestId('area-user-menu')).toBeNull();
  });

  it('outside the frame the publisher does not throw and the area avatar draws nothing', () => {
    expect(() => render(<><Publisher open={vi.fn()} /><AreaAccountButton /></>)).not.toThrow();
    expect(screen.queryByTestId('area-user-menu')).toBeNull();
  });
});

describe('About MedusaPOS (DEMO 01.1)', () => {
  const store = { baseUrl: 'https://store.test', token: 't' };
  const frame = (props: { store?: typeof store } = {}) => {
    vi.mocked(usePathname).mockReturnValue('/');
    return render(<><AppFrame signedIn {...props}><FrameMenuButton /></AppFrame><PortalHost /></>);
  };
  beforeEach(() => { vi.mocked(readPluginInfoSummary).mockResolvedValue({ contract: 14, version: '1.4.0', medusaVersion: null }); });
  afterEach(() => { resetPluginSummary(); document.body.innerHTML = ''; });

  it('on a wide window the version line, named About MedusaPOS, opens the dialog; Close closes it', () => {
    frame();
    expect(screen.queryByTestId('about-dialog')).toBeNull();
    const line = screen.getByRole('button', { name: 'About MedusaPOS' });
    expect(line.getAttribute('data-testid')).toBe('frame-version-button');
    fireEvent.click(line);
    expect(screen.getByTestId('about-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('about-close'));
    expect(screen.queryByTestId('about-dialog')).toBeNull();
  });

  it('on a phone the drawer\'s version line closes the drawer, then opens the dialog', async () => {
    setWindowWidth(390, 844);
    frame();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByTestId('frame-drawer-version-button'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
    expect(screen.getByTestId('about-dialog')).toBeTruthy();
  });

  it('with a store, the open dialog shows the plugin version read from /info', async () => {
    frame({ store });
    fireEvent.click(screen.getByTestId('frame-version-button'));
    await act(async () => {});
    expect(screen.getByTestId('about-plugin-version').textContent).toBe('1.4.0');
    expect(readPluginInfoSummary).toHaveBeenCalledExactlyOnceWith(store);
  });
});
