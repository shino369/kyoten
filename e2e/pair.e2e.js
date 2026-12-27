import { test, expect } from '@playwright/test';
import { renderUnicodeCompact } from 'uqr';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initSync, syncStatus, pushSync } from '../utils/sync/vault.js';
import { addNote, memoryDir, loadNotes } from '../utils/memory/store.js';
import { startOwner, runPair } from '../utils/sync/pair/cli.js';

test.use({ viewport: { width: 390, height: 844 }, trace: 'off' });
test('phone passkey authorizes the scanned PC with only Git access', async ({
  page,
  context,
  browserName,
}) => {
  test.setTimeout(100000);
  expect(browserName).toBe('chromium');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kyoten-webauthn-'));
  const home = path.join(tmp, 'owner'),
    remote = path.join(tmp, 'client'),
    vault = path.join(tmp, 'vault.git');
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send(
    'WebAuthn.addVirtualAuthenticator',
    {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    }
  );
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = /** @type {import('node:net').AddressInfo} */ (
    listener.address()
  ).port;
  listener.close();
  const origin = 'http://localhost:' + port;
  expect(
    spawnSync('git', ['init', '--bare', '-b', 'main', vault], {
      windowsHide: true,
    }).status
  ).toBe(0);
  const init = initSync(home, {
    vault,
    name: 'Primary',
    mode: 'full',
    bootstrap: true,
  });
  addNote(memoryDir(home), {
    scope: 'user',
    type: 'preference',
    text: 'Short answers.',
  });
  pushSync(home);
  let setupCode = '';
  let terminalQR = '';
  let ownerSuffix = '';
  let releaseOwner = () => {};
  const confirmed = new Promise((resolve) => {
    releaseOwner = () => resolve(true);
  });
  const capture = (/** @type {string} */ screen) =>
    page.screenshot({
      path: test.info().outputPath('phone-' + screen + '.png'),
      fullPage: true,
    });
  const setup = () =>
    startOwner(home, {
      origin,
      setup: true,
      terminal: true,
      out(line) {
        if (line.includes('█')) terminalQR = line;
        if (line.startsWith('Setup code'))
          setupCode = line.split(' ').at(-1) ?? '';
      },
      confirm: async (suffix) => {
        ownerSuffix = suffix;
        await confirmed;
        return true;
      },
    });
  let service = await setup();
  /** @type {Promise<number>|undefined} */
  let result;
  const cancel = new AbortController();
  /** @type {Promise<unknown>[]} */
  const joining = [];
  try {
    const [artwork] = await Promise.all([
      page.waitForResponse(origin + '/window.webp'),
      page.goto(origin),
    ]);
    expect(artwork.ok()).toBe(true);
    // Keep the header lightweight on mobile and catch broken images served as 200.
    const webp = await artwork.body();
    expect(webp.byteLength).toBeLessThanOrEqual(48 * 1024);
    await page.evaluate(async (bytes) => {
      const browser = /** @type {any} */ (globalThis);
      const image = await browser.createImageBitmap(
        new Blob([new Uint8Array(bytes)])
      );
      image.close();
    }, Array.from(webp));
    await expect(page.locator('header')).toHaveCSS(
      'background-image',
      /window\.webp/
    );
    await expect(page.locator('#setup-code')).toBeVisible();
    await capture('manual');
    const setupURL = origin + '/#setup=' + setupCode;
    expect(
      terminalQR === renderUnicodeCompact(setupURL, { border: 4, ecc: 'M' })
    ).toBe(true);
    await page.goto(origin + '/#setup=invalid');
    await expect.poll(() => new URL(page.url()).hash).toBe('');
    await expect(page.locator('#setup-code')).toBeVisible();
    // The fallback must still send exactly what the user typed.
    const manual = page.waitForRequest('**/api/register');
    await page.locator('#setup-code').fill('invalid-manual-code');
    await page.locator('#create').click();
    expect((await manual).postDataJSON()).toEqual({
      code: 'invalid-manual-code',
    });
    await expect(page.locator('#notice')).toContainText('unavailable');
    await expect(page.locator('#notice')).toHaveAttribute('data-kind', 'error');
    await capture('error');
    await page.goto('about:blank');
    await page.goto(setupURL);
    await expect(page.locator('#create')).toBeVisible();
    await expect(page.locator('#setup-code')).toBeHidden();
    expect(page.url() === origin + '/').toBe(true);
    await expect(page.locator('#setup-code')).toHaveValue('');
    expect((await page.locator('body').innerText()).includes(setupCode)).toBe(
      false
    );
    await capture('setup');
    await page.locator('#create').click();
    await expect.poll(() => ownerSuffix.length).toBe(10);
    await expect(page.locator('#suffix')).toHaveText(ownerSuffix);
    await expect(page.locator('#confirm')).toContainText('YES');
    await expect(page.locator('#create')).toBeHidden();
    await capture('confirm');
    releaseOwner();
    await expect(page.locator('#scan')).toBeVisible();
    await expect(page.locator('#notice')).toContainText('Passkey registered');
    await expect(page.locator('#notice')).toHaveAttribute(
      'data-kind',
      'success'
    );
    await expect(page.locator('#vault')).toContainText(init.rootFingerprint);
    await expect(page.locator('#suffix')).toBeEmpty();
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 390);
    await capture('home');
    // The visible four-character groups must copy as one public identifier.
    await page.evaluate(() => {
      const browser = /** @type {any} */ (globalThis);
      browser.navigator.clipboard.writeText = async (
        /** @type {string} */ text
      ) => {
        browser.copied = text;
      };
    });
    await page.getByRole('button', { name: 'Copy vault fingerprint' }).click();
    await expect(page.locator('#notice')).toContainText('copied');
    expect(
      await page.evaluate(() => /** @type {any} */ (globalThis).copied)
    ).toBe(init.rootFingerprint);
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 320);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('summary').click();
    await page.evaluate(() => /** @type {any} */ (globalThis).scrollTo(0, 0));
    await page.locator('#copy').click();
    await expect(page.locator('#copied')).toBeInViewport();
    await page.locator('summary').click();
    await capture('home-small');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'light' });
    const image = path.join(memoryDir(remote), 'sync', 'pair.svg');
    result = runPair(
      [
        '--vault',
        vault,
        '--name',
        'Office',
        '--with-current',
        '--root-fingerprint',
        init.rootFingerprint,
      ],
      { rootDir: remote, out: () => {}, signal: cancel.signal }
    );
    joining.push(result.catch(() => {}));
    await expect.poll(() => fs.existsSync(image)).toBe(true);
    // Scan a rasterized image of the CLI's actual SVG through the phone file input.
    const qr = await context.newPage();
    await qr.setViewportSize({ width: 900, height: 900 });
    await qr.setContent(fs.readFileSync(image, 'utf8'));
    const buffer = await qr.locator('svg').screenshot();
    await qr.close();
    // Exercise the video loop with the real QR, an unready first frame and
    // one transient draw failure. Keep the request for the file path below.
    await page.evaluate(async (data) => {
      // This callback runs in the page, while the E2E project uses Node types.
      const browser = /** @type {any} */ (globalThis);
      const img = await browser.createImageBitmap(
        new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], {
          type: 'image/png',
        })
      );
      const canvas = browser.document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      browser.navigator.mediaDevices.getUserMedia = async () => {
        const stream = canvas.captureStream(5);
        const tick = setInterval(() => {
          if (stream.active) canvas.getContext('2d').drawImage(img, 0, 0);
          else {
            clearInterval(tick);
            img.close();
          }
        }, 100);
        return stream;
      };
      const video = browser.document.querySelector('video');
      let attempts = 0;
      Object.defineProperty(video, 'videoWidth', {
        get: () => {
          attempts++;
          if (attempts === 1) return 0;
          if (attempts === 2)
            throw new DOMException('Frame lost', 'InvalidStateError');
          return canvas.width;
        },
      });
    }, buffer.toString('base64'));
    await page.route(
      '**/api/review',
      (route) => route.fulfill({ status: 400 }),
      { times: 1 }
    );
    const camera = page.waitForRequest('**/api/review', { timeout: 7000 });
    await page.locator('#scan').click();
    await expect(page.locator('#scan')).toHaveAttribute('aria-pressed', 'true');
    expect((await camera).postDataJSON().qr).toMatch(/^KYT1\./);
    await expect(page.locator('#notice')).toContainText('unavailable');
    await expect(page.locator('#video')).toBeHidden();
    await expect(page.locator('#scan')).toHaveAttribute(
      'aria-pressed',
      'false'
    );
    await page.locator('#image').setInputFiles({
      name: 'corrupt.png',
      mimeType: 'image/png',
      buffer: Buffer.from('invalid'),
    });
    await expect(page.locator('#image')).toHaveValue('');
    await expect(page.locator('#choose')).toBeEnabled();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 4000 }),
      page.getByText('Choose QR image').press('Enter'),
    ]);
    await chooser.setFiles({ name: 'qr.png', mimeType: 'image/png', buffer });
    await expect(page.locator('#name')).toHaveText('Office');
    await expect(page.locator('#scope')).toContainText('Current');
    await expect(page.locator('#mode')).toContainText('Receive only');
    await expect(page.locator('#name')).toBeFocused();
    await expect(page.locator('#name')).toHaveAccessibleDescription(
      /Receive only.*Expires/
    );
    await expect(page.locator('#warning')).toBeHidden();
    await expect(page.locator('#root')).toHaveText(init.rootFingerprint);
    await expect(page.locator('#keys')).toHaveText(/^[a-f0-9]{24}$/);
    await expect(page.locator('#deny')).toBeInViewport();
    await capture('review');
    expect(syncStatus(home).devices).toHaveLength(1);
    await page.locator('#approve').click();
    await expect(page.locator('#done')).toBeVisible({ timeout: 30000 });
    await expect(page.locator('#done')).toContainText('Office');
    await capture('approved');
    expect(await result).toBe(0);
    expect(loadNotes(memoryDir(remote)).notes[0].text).toBe('Short answers.');
    expect(syncStatus(remote).config?.mode).toBe('receive');
    expect(fs.existsSync(image)).toBe(false);

    // A second client can use the direct route. Full mode needs an
    // additional confirmation even when the passkey has already been used.
    await page.locator('#back').click();
    const second = path.join(tmp, 'second');
    let code = '';
    const direct = () =>
      runPair(
        [
          '--via',
          origin,
          '--vault',
          vault,
          '--mode',
          'full',
          '--name',
          'Personal',
        ],
        {
          rootDir: second,
          signal: cancel.signal,
          out(line) {
            if (line.startsWith('Enter ')) code = line.split(' ')[1];
          },
        }
      ).then(
        () => '',
        (error) => String(error)
      );
    const denied = direct();
    joining.push(denied);
    await expect.poll(() => code).toMatch(/^[A-F0-9]{8}$/);
    await page.locator('summary').click();
    await capture('direct');
    await page.locator('#code').fill(code);
    await page.locator('#lookup button').click();
    await expect(page.locator('#name')).toHaveText('Personal');
    await expect(page.locator('#mode')).toContainText('Full');
    await expect(page.locator('#warning')).toBeVisible();
    await expect(page.locator('#full')).not.toBeChecked();
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 320);
    await expect(page.locator('#approve')).toBeInViewport({ ratio: 0.99 });
    await expect(page.locator('#deny')).toBeInViewport({ ratio: 0.99 });
    await capture('compact');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await capture('full');
    await page.locator('#approve').click();
    await expect(page.locator('#notice')).toContainText('Confirm full');
    await expect(page.locator('#notice')).toHaveAttribute('data-kind', 'error');
    await expect(page.locator('#deny')).toBeEnabled();
    await page.locator('#deny').click();
    await expect(page.locator('#result')).toHaveText('Request rejected');
    await capture('denied');
    expect(await denied).toContain('denied');
    expect(syncStatus(home).devices).toHaveLength(2);
    expect(syncStatus(second).config?.mode).toBe('off');

    // Drop a response after the real server processes it. The phone must
    // never present a network error as a failed or a successful approval.
    const loseResponse = async (
      /** @type {import('@playwright/test').Route} */ route
    ) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort();
    };
    await page.locator('#back').click();
    code = '';
    const lost = direct();
    joining.push(lost);
    await expect.poll(() => code).toMatch(/^[A-F0-9]{8}$/);
    await page.locator('summary').click();
    await page.locator('#code').fill(code);
    await page.locator('#lookup button').click();
    await page.locator('#full').check();
    await page.route('**/api/decide', loseResponse, { times: 1 });
    await page.locator('#approve').click();
    await expect(page.locator('#done')).toHaveAttribute(
      'data-state',
      'uncertain',
      { timeout: 30000 }
    );
    await expect(page.locator('#detail')).toContainText(
      'Check the device list'
    );
    await capture('uncertain');
    expect(await lost).toBe('');
    expect(syncStatus(second).config?.mode).toBe('full');

    // A phone can reuse the open approval tab when scanning a replacement
    // setup QR. The listener has changed but the origin is the same.
    await page.locator('#back').click();
    await expect(page.locator('#scan')).toBeVisible();
    await service.close();
    await runPair(['reset', '--yes'], { rootDir: home, out: () => {} });
    service = await setup();
    await page.goto(origin + '/#setup=' + setupCode);
    await expect(page.locator('#setup-scanned')).toBeVisible();
    expect(page.url() === origin + '/').toBe(true);
    // A reload loses the scanned code. Manual fallback still works.
    await page.reload();
    await page.locator('#setup-code').fill(setupCode);
    await page.route('**/api/finish', loseResponse, { times: 1 });
    await page.locator('#create').click();
    await expect(page.locator('#done')).toHaveAttribute(
      'data-state',
      'uncertain'
    );
    await expect(page.locator('#result')).toContainText('main PC');
    await expect(page.locator('#suffix')).toBeEmpty();
    await page.locator('#back').click();
    await expect(page.locator('#scan')).toBeVisible();
  } finally {
    releaseOwner();
    cancel.abort();
    await Promise.allSettled(joining);
    await service.close();
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
});
