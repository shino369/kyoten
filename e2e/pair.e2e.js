import { test, expect } from '@playwright/test';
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
  const service = await startOwner(home, {
    origin,
    setup: true,
    out(line) {
      if (line.startsWith('Setup code'))
        setupCode = line.split(' ').at(-1) ?? '';
    },
    confirm: async () => true,
  });
  /** @type {Promise<number>|undefined} */
  let result;
  try {
    await page.goto(origin);
    await page.locator('#setup-code').fill(setupCode);
    await page.locator('#create').click();
    await expect(page.locator('#scan')).toBeVisible();
    await expect(page.locator('#vault')).toContainText(init.rootFingerprint);
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 390);
    await page.screenshot({
      path: test.info().outputPath('phone-home.png'),
      fullPage: true,
    });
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
      { rootDir: remote, out: () => {} }
    );
    await expect.poll(() => fs.existsSync(image)).toBe(true);
    // Scan a rasterized image of the CLI's actual SVG through the phone file input.
    const qr = await context.newPage();
    await qr.setViewportSize({ width: 900, height: 900 });
    await qr.setContent(fs.readFileSync(image, 'utf8'));
    const buffer = await qr.locator('svg').screenshot();
    await qr.close();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 4000 }),
      page.getByText('Choose QR image').press('Enter'),
    ]);
    await chooser.setFiles({ name: 'qr.png', mimeType: 'image/png', buffer });
    await expect(page.locator('#name')).toHaveText('Office');
    await expect(page.locator('#scope')).toContainText('Current');
    await page.screenshot({
      path: test.info().outputPath('phone-review.png'),
      fullPage: true,
    });
    expect(syncStatus(home).devices).toHaveLength(1);
    await page.locator('#approve').click();
    await expect(page.locator('#done')).toBeVisible({ timeout: 30000 });
    expect(await result).toBe(0);
    expect(loadNotes(memoryDir(remote)).notes[0].text).toBe('Short answers.');
    expect(syncStatus(remote).config?.mode).toBe('receive');
    expect(fs.existsSync(image)).toBe(false);

    // A second client can use the direct route. Full mode needs an
    // additional confirmation even when the passkey has already been used.
    await page.locator('#back').click();
    const second = path.join(tmp, 'second');
    let code = '';
    const denied = runPair(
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
        out(line) {
          if (line.startsWith('Enter ')) code = line.split(' ')[1];
        },
      }
    ).then(
      () => '',
      (error) => String(error)
    );
    await expect.poll(() => code).toMatch(/^[A-F0-9]{8}$/);
    await page.locator('summary').click();
    await page.locator('#code').fill(code);
    await page.locator('#lookup button').click();
    await expect(page.locator('#name')).toHaveText('Personal');
    await page.locator('#approve').click();
    await expect(page.locator('#notice')).toContainText('Confirm full');
    await page.locator('#deny').click();
    await expect(page.locator('#result')).toHaveText('Request rejected');
    expect(await denied).toContain('denied');
    expect(syncStatus(home).devices).toHaveLength(2);
    expect(syncStatus(second).config?.mode).toBe('off');
  } finally {
    await service.close();
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
});
