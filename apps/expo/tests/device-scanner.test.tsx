// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BarcodeScanningSettings } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { STANDARD_SPP_SERVICE_CLASS_ID, type HidDeviceLike, type HidInputReportEventLike, type HidLike, type SerialLike, type SerialPortLike } from '@tallyui/pos';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceScannerProvider, useScannerInputSources } from '../components/device-scanner';
import { resetHeldSettingsForTests } from '../lib/held-settings';
import { loadScannerProfiles } from '../lib/scanner-profiles';
import { DEFAULT_SCANNER_SETTINGS, saveScannerSettings } from '../lib/scanner-settings';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { useDeviceScans } from '../lib/use-device-scans';

const baseUrl = 'https://store.test';

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, {
    baseUrl, email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`,
  });
});
afterEach(() => { cleanup(); resetHeldSettingsForTests(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

// One HID-POS scanner: the chooser offers it, and `fire` sends a report laid out [length][ASCII bytes...].
function fakeHid() {
  let listener: ((event: HidInputReportEventLike) => void) | null = null;
  const device: HidDeviceLike = {
    productName: 'Test HID Scanner', vendorId: 0x05e0, productId: 0x1200,
    open: vi.fn(async () => {}), close: vi.fn(async () => {}),
    addEventListener: vi.fn((_type, l) => { listener = l; }), removeEventListener: vi.fn(() => { listener = null; }),
  };
  const hid: HidLike = { requestDevice: vi.fn(async () => [device]), getDevices: vi.fn(async () => []) };
  const fire = (code: string) => act(() => {
    const ascii = Array.from(code, (char) => char.charCodeAt(0));
    listener?.({ data: new DataView(Uint8Array.of(code.length, ...ascii).buffer), reportId: 0 });
  });
  return { hid, device, fire };
}

function fakeSerial(line: string) {
  const port: SerialPortLike = {
    open: vi.fn(async () => {}), close: vi.fn(async () => {}),
    readable: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(line)); } }),
    getInfo: () => ({ bluetoothServiceClassId: STANDARD_SPP_SERVICE_CLASS_ID }),
  };
  const serial: SerialLike = { requestPort: vi.fn(async () => port), getPorts: vi.fn(async () => []) };
  return { serial, port };
}

function Probe({ onScan }: { onScan: (code: string) => void }) {
  useDeviceScans(true, onScan);
  return null;
}

function ScannerSettings() {
  return <BarcodeScanningSettings values={{ threshold: 100, minChars: 3, prefix: '', suffix: '' }} onChange={() => {}} inputSources={useScannerInputSources()} />;
}

async function mount(devices: { hid?: HidLike; serial?: SerialLike }, onScan = vi.fn()) {
  await act(async () => {
    render(<SessionProvider><DeviceScannerProvider {...devices}>
      <ScannerSettings /><Probe onScan={onScan} /><PortalHost />
    </DeviceScannerProvider></SessionProvider>);
  });
  return onScan;
}

// Lets the controller's open-then-save chain finish.
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function press(testID: string) {
  await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  await settle();
}

describe('Direct scanner connection', () => {
  it('shows nothing where neither WebHID nor Web Serial exists', async () => {
    await mount({});
    expect(screen.queryByTestId('barcode-input-sources')).toBeNull();
  });

  it('connects over USB, saves the profile, delivers its scans, and removes it', async () => {
    const { hid, device, fire } = fakeHid();
    const onScan = await mount({ hid });
    expect(screen.getByTestId('scanner-no-setup-needed')).toBeTruthy();
    expect(screen.queryByTestId('hid-connect-button')).toBeNull();
    await press('scanner-advanced-trigger');
    expect(screen.queryByTestId('serial-connect-button')).toBeNull();
    await press('hid-connect-button');
    expect(hid.requestDevice).toHaveBeenCalledWith({ filters: [{ usagePage: 140 }] });
    fireEvent.click(screen.getByTestId('scanner-advanced-content-footer-close'));
    expect(screen.getByText('Test HID Scanner')).toBeTruthy();
    expect(screen.queryByTestId('scanner-no-setup-needed')).toBeNull();
    const profiles = loadScannerProfiles(localStorage);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ connectionType: 'hid-pos', deviceName: 'Test HID Scanner' });
    const row = `scanner-profile-${profiles[0].deviceKey}`;
    expect(screen.getByTestId(`${row}-status`).textContent).toBe('Connected');

    fire('4006381333931');
    expect(onScan).toHaveBeenCalledWith('4006381333931');

    await press(`${row}-menu`);
    await press(`${row}-remove`);
    expect(device.close).toHaveBeenCalled();
    expect(loadScannerProfiles(localStorage)).toEqual([]);
    expect(screen.queryByText('Test HID Scanner')).toBeNull();
    expect(screen.getByTestId('scanner-no-setup-needed')).toBeTruthy();
  });

  it("drops a HID-POS code shorter than the till's minimum characters", async () => {
    saveScannerSettings(localStorage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, minChars: 6 });
    const { hid, fire } = fakeHid();
    const onScan = await mount({ hid });
    await press('scanner-advanced-trigger');
    await press('hid-connect-button');
    fire('ABCDE');
    expect(onScan).not.toHaveBeenCalled();
    fire('ABCDEF');
    expect(onScan).toHaveBeenCalledWith('ABCDEF');
  });

  it("connects over Bluetooth serial and strips the till's prefix from each line", async () => {
    saveScannerSettings(localStorage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, prefix: '#' });
    const { serial, port } = fakeSerial('#ABC123\r');
    const onScan = await mount({ serial });
    await press('scanner-advanced-trigger');
    await press('serial-connect-button');
    expect(port.open).toHaveBeenCalledWith({ baudRate: 9600 });
    expect(onScan).toHaveBeenCalledWith('ABC123');
    expect(onScan).toHaveBeenCalledTimes(1);
  });

  it(`D1 "My scanner isn't in the list" saves a Bluetooth serial profile by service UUID`, async () => {
    await mount({ serial: fakeSerial('').serial });
    await press('scanner-advanced-trigger');
    const serviceUuid = '00001101-0000-1000-8000-00805f9b34fb';
    fireEvent.change(screen.getByLabelText('Bluetooth service-class UUID'), { target: { value: serviceUuid.toUpperCase() } });
    await press('bluetooth-service-class-id-add');
    expect(loadScannerProfiles(localStorage)).toEqual([expect.objectContaining({ connectionType: 'bluetooth-spp', serviceUuid })]);
  });

  it('takes a scanner off the list and puts one on it when the browser refuses to store the list', async () => {
    const rejected = vi.fn();
    process.on('unhandledRejection', rejected);
    try {
      await mount({ hid: fakeHid().hid, serial: fakeSerial('').serial });
      await press('scanner-advanced-trigger');
      await press('hid-connect-button');
      fireEvent.click(screen.getByTestId('scanner-advanced-content-footer-close'));
      const [stored] = loadScannerProfiles(localStorage);
      vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
      await press(`scanner-profile-${stored.deviceKey}-menu`);
      await press(`scanner-profile-${stored.deviceKey}-remove`);
      expect(screen.queryByText('Test HID Scanner')).toBeNull();
      expect(screen.getByTestId('scanner-no-setup-needed')).toBeTruthy();
      await press('scanner-advanced-trigger');
      fireEvent.change(screen.getByLabelText('Bluetooth service-class UUID'), { target: { value: '00001101-0000-1000-8000-00805f9b34fb' } });
      await press('bluetooth-service-class-id-add');
      expect(screen.queryByTestId('scanner-no-setup-needed')).toBeNull();
      expect(screen.getAllByTestId(/^scanner-profile-.+-menu$/)).toHaveLength(1);
      // A connected scanner's own save goes the same way.
      await press('hid-connect-button');
      expect(screen.getAllByTestId(/^scanner-profile-.+-menu$/)).toHaveLength(2);
      expect(loadScannerProfiles(localStorage)).toEqual([stored]);
      expect(rejected).not.toHaveBeenCalled();
    } finally { process.off('unhandledRejection', rejected); }
  });

  it("v2's Scanner setup guide link opens MedusaPOS's barcode scanner page", async () => {
    await mount({ hid: fakeHid().hid });
    expect(screen.getByTestId('scanner-setup-guide-link').textContent).toBe('Scanner setup guide');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await press('scanner-setup-guide-link');
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('https://medusapos.com/docs/barcode-scanners', '_blank', 'noopener,noreferrer');
  });

  it("the Direct connection sheet's service UUID link opens the same page", async () => {
    await mount({ serial: fakeSerial('').serial });
    await press('scanner-advanced-trigger');
    expect(screen.getByTestId('bluetooth-service-class-id-docs-link').textContent).toContain('service UUID');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await press('bluetooth-service-class-id-docs-link');
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('https://medusapos.com/docs/barcode-scanners', '_blank', 'noopener,noreferrer');
  });
});
