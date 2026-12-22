import { expect, type Page } from '@playwright/test';
import { cameraStub } from './capture/rows';
import { cartLineQuantity, openArea, openRegisterPanel, signIn, test } from './helpers';

// v2's camera scan (AUDIT 25, DEMO 15f.5), web only: Settings › Barcode Scanning › Use camera (on by default) draws
// TU's camera button beside the Sale's search; its inline scanner's decodes go through useCameraScan's continuous
// session to the scan hub, which the Sale already hears, so a decode adds like any scan. A canvas stands in for the
// camera with either a stubbed browser detector or the real WASM reader. Each test has its own browser context and
// never sells: E2E product 2 (barcode 2000000000022, seed-e2e.ts) only goes into an open cart.
test.use({ viewport: { width: 1280, height: 800 } });

const E2E2_BARCODE = '2000000000022';
const button = (page: Page) => page.getByTestId('camera-scan-button');
const panel = (page: Page) => page.getByTestId('camera-scanner-panel');
const e2e2Lines = (page: Page) => page.getByRole('button', { name: 'Edit quantity of E2E product 2', exact: true });

async function shot(page: Page, state: string) {
  await test.info().attach(`${state}.png`, { body: await page.screenshot(), contentType: 'image/png' });
}

async function expectCameraOn(page: Page) {
  await openArea(page, 'Settings');
  await page.getByTestId('settings-nav-scanner').click();
  const camera = page.getByRole('switch', { name: 'Use camera to scan barcodes' });
  await expect(camera).toHaveAttribute('aria-checked', 'true');
}

test('the camera scan button shows by default', async ({ page }) => {
  const scannerRequests: string[] = [];
  page.on('request', request => { if (request.url().includes('/scanner/')) scannerRequests.push(request.url()); });
  await page.addInitScript(cameraStub, { code: E2E2_BARCODE, denied: false });
  await signIn(page);
  await expect(button(page)).toBeVisible();
  await button(page).click();
  await page.evaluate(() => { (window as unknown as { __cameraCode: boolean }).__cameraCode = true; });
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
  expect(scannerRequests).toEqual([]);
});

test('a first camera scan explains access before asking for the camera', async ({ page }) => {
  await page.addInitScript(cameraStub, { code: E2E2_BARCODE, denied: false, prompt: true });
  await signIn(page);
  await button(page).click();
  await expect(page.getByTestId('camera-permission-request')).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as CameraWindow).__cameraStream === undefined)).toBe(true);
  await page.getByRole('button', { name: 'Allow camera' }).click();
  await expect(panel(page)).toBeVisible();
});

test('turning Use camera off hides the camera scan button on the Sale', async ({ page }) => {
  await page.addInitScript(cameraStub, { code: E2E2_BARCODE, denied: false });
  await signIn(page);
  await expectCameraOn(page);
  const camera = page.getByRole('switch', { name: 'Use camera to scan barcodes' });
  await camera.click();
  await expect(camera).toHaveAttribute('aria-checked', 'false');
  await openArea(page, 'POS');
  await expect(page.getByRole('searchbox')).toBeVisible();
  await expect(button(page)).toHaveCount(0);
});

test('Use camera shows the camera button; one decode resting in view adds one line, with the scan toast', async ({ page }) => {
  await page.addInitScript(cameraStub, { code: E2E2_BARCODE, denied: false });
  await signIn(page);
  await expectCameraOn(page);
  await shot(page, 'scanner-camera-setting');

  await openArea(page, 'POS');
  await expect(button(page)).toBeVisible();
  await button(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId('cart-empty')).toBeVisible();
  await shot(page, 'camera-scanner-open');

  // The detector keeps seeing the code (every 200 ms) until the flag clears: the session's cooldown holds it to one add.
  await page.evaluate(() => { (window as unknown as { __cameraCode: boolean }).__cameraCode = true; });
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
  await page.waitForTimeout(1_000);
  await expect(e2e2Lines(page)).toHaveCount(1);
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
  await expect(page.getByTestId('scan-toast')).toContainText('Added to cart');
  await expect(page.getByTestId('scan-toast')).toContainText('E2E product 2');
  await page.evaluate(() => { (window as unknown as { __cameraCode: boolean }).__cameraCode = false; });

  await page.getByTestId('camera-scanner-close').click();
  await expect(panel(page)).toHaveCount(0);
  await expect(button(page)).toBeVisible();
  await expect(e2e2Lines(page)).toHaveCount(1);
});

test('a denied camera shows TU\'s message in the scanner and adds nothing', async ({ page }) => {
  await page.addInitScript(cameraStub, { code: E2E2_BARCODE, denied: true });
  await signIn(page);
  await expectCameraOn(page);
  await openArea(page, 'POS');
  await button(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId('camera-scanner-status'))
    .toHaveText('Camera access was denied — allow it in the browser settings and reopen the scanner.');
  await page.evaluate(() => { (window as unknown as { __cameraCode: boolean }).__cameraCode = true; });
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId('cart-empty')).toBeVisible();
  await expect(e2e2Lines(page)).toHaveCount(0);
});

test('the page\'s Permissions-Policy lets this origin use the camera', async ({ page }) => {
  const response = await page.goto('/');
  expect(response?.headers()['permissions-policy']).toContain('camera=(self)');
  expect(response?.headers()['permissions-policy']).toContain('microphone=()');
});

type CameraWindow = { __cameraStream?: MediaStream; __firstStream?: MediaStream };
const trackState = (page: Page) => page.evaluate(() =>
  (window as unknown as CameraWindow).__cameraStream?.getVideoTracks()[0]?.readyState ?? 'none');

// The Sale stays mounted under the areas; the scanner is drawn only while the Sale's cart is in front, so its stream stops.
test('leaving the Sale stops the camera; back on the Sale the scanner reopens on a new live stream', async ({ page }) => {
  await page.addInitScript(cameraStub, { code: E2E2_BARCODE, denied: false });
  await signIn(page);
  await expectCameraOn(page);
  await openArea(page, 'POS');
  await button(page).click();
  await expect(panel(page)).toBeVisible();
  await expect.poll(() => trackState(page)).toBe('live');
  await page.evaluate(() => { const w = window as unknown as CameraWindow; w.__firstStream = w.__cameraStream; });

  await openArea(page, 'Settings');
  await expect.poll(() => trackState(page)).toBe('ended');

  await openArea(page, 'POS');
  await expect(panel(page)).toBeVisible();
  await expect.poll(() => trackState(page)).toBe('live');
  expect(await page.evaluate(() => { const w = window as unknown as CameraWindow; return w.__cameraStream !== w.__firstStream; }))
    .toBe(true);
});

// A count makes the catalogue inert, so the scanner goes with it; Back to selling (TU, the session stays open) brings it back.
test('a register count stops the camera and hides its button; Back to selling shows the button again', async ({ page }) => {
  await page.addInitScript(cameraStub, { code: E2E2_BARCODE, denied: false });
  await signIn(page);
  await expectCameraOn(page);
  await openArea(page, 'POS');
  await button(page).click();
  await expect.poll(() => trackState(page)).toBe('live');
  await openRegisterPanel(page);
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  await expect(page.getByTestId('register-count')).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await expect(button(page)).toHaveCount(0);
  await expect.poll(() => trackState(page)).toBe('ended');
  await page.getByTestId('register-count').getByTestId('count-back').click();
  await expect(page.getByTestId('register-count')).toHaveCount(0);
  await expect(button(page)).toBeVisible();
});

test('a browser without BarcodeDetector scans EAN-13 with the local reader and shows Use camera', async ({ page }) => {
  const wasmRequests: string[] = [];
  page.on('request', request => {
    const url = request.url();
    if (url.endsWith('.wasm') && !url.includes('/sqlite/')) wasmRequests.push(url);
  });
  await page.addInitScript(code => {
    for (let o: object | null = window; o; o = Object.getPrototypeOf(o)) Reflect.deleteProperty(o, 'BarcodeDetector');
    // The camera is already allowed: this test is about reading the code.
    navigator.permissions.query = async () => Object.assign(new EventTarget(), { name: 'camera', state: 'granted' as const, onchange: null });
    navigator.mediaDevices.getUserMedia = async () => {
      const left = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
      const right = left.map(bits => bits.replace(/[01]/g, bit => bit === '0' ? '1' : '0'));
      const parity = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'][Number(code[0])];
      const bars = '101' + Array.from(code.slice(1, 7), (digit, i) => parity[i] === 'L'
        ? left[Number(digit)] : right[Number(digit)].split('').reverse().join('')).join('')
        + '01010' + Array.from(code.slice(7), digit => right[Number(digit)]).join('') + '101';
      const canvas = Object.assign(document.createElement('canvas'), { width: 480, height: 240 });
      const ctx = canvas.getContext('2d')!;
      function draw() {
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = 'black';
        for (let i = 0; i < bars.length; i++) if (bars[i] === '1') ctx.fillRect(50 + i * 4, 40, 4, 160);
      }
      draw();
      setInterval(draw, 100);
      return canvas.captureStream(10);
    };
  }, E2E2_BARCODE);
  await signIn(page);
  await page.evaluate(() => {
    const { baseUrl } = JSON.parse(localStorage.getItem('medusapos.session')!) as { baseUrl: string };
    localStorage.setItem(`medusapos.scanner.${baseUrl}`, JSON.stringify({ camera: true }));
  });
  await page.reload();
  expect(await page.evaluate(() => typeof (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector)).toBe('undefined');
  await expect(page.getByRole('searchbox')).toBeVisible();
  await button(page).click();
  await expect(e2e2Lines(page)).toHaveCount(1);
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
  await expect(page.getByTestId('scan-toast')).toContainText('Added to cart');

  await openArea(page, 'Settings');
  await page.getByTestId('settings-nav-scanner').click();
  await expect(page.getByTestId('barcode-sound-enabled')).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Use camera to scan barcodes' })).toBeVisible();
  expect(wasmRequests).toEqual([new URL('/scanner/zxing_reader.wasm', page.url()).href]);
});

test('the scanner\'s dragged height is kept', async ({ page }) => {
  await page.addInitScript(cameraStub, { code: E2E2_BARCODE, denied: false });
  await signIn(page);
  await expectCameraOn(page);
  await openArea(page, 'POS');
  await button(page).click();
  const height = async () => (await panel(page).boundingBox())?.height ?? 0;
  await expect.poll(async () => Math.abs(await height() - 176)).toBeLessThanOrEqual(2);
  const handle = (await page.getByTestId('camera-scanner-resize-handle').boundingBox())!;
  const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 64, { steps: 8 });
  await page.mouse.up();
  expect(Math.abs(await height() - 240)).toBeLessThanOrEqual(2);
  const saved = () => page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('medusapos.camera-height.'));
    return key ? JSON.parse(localStorage.getItem(key)!) as number : null;
  });
  await expect.poll(async () => Math.abs((await saved() ?? 0) - 240)).toBeLessThanOrEqual(2);
  const sharedHeights = await page.evaluate(() => Object.keys(localStorage)
    .filter((key) => key.startsWith('medusapos.scanner.')).map((key) => JSON.parse(localStorage.getItem(key)!).cameraHeight));
  expect(sharedHeights).not.toContain(await saved());
  await page.reload();
  await button(page).click();
  await expect.poll(async () => Math.abs(await height() - 240)).toBeLessThanOrEqual(2);
});
