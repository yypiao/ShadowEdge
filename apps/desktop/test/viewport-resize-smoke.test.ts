import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;

describe.skipIf(!SMOKE)('真实窗口 viewport 与全屏行为', () => {
  it('全屏改变 innerWidth/innerHeight，screen 画像保持稳定', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-viewport-resize-'));
    const now = new Date().toISOString();
    const fingerprint = generateFingerprint({ seed: 'viewport-resize', platform: 'host' });
    const profile: BrowserProfile = {
      id: 'viewport-resize', orgId: 'local', name: 'viewport-resize', kernel: 'chromium-patched',
      fingerprint, ownerId: 'local', sharedWith: [],
      storage: { userDataDir: join(dir, 'profile'), remoteRevision: 0, syncMode: 'local-only' },
      startupUrls: [], status: 'idle', createdAt: now, updatedAt: now,
    };
    const kernel = new BrowserKernel({
      drivers: [new ChromiumCdpDriver({ executablePath, fallbackToPatchright: false })],
    });
    try {
      await kernel.launch(profile, { profileId: profile.id });
      const context = kernel.getAutomationContext(profile.id);
      const page = context.pages()[0] ?? await context.newPage();
      const cdp = await context.newCDPSession(page);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', {
        windowId, bounds: { windowState: 'normal', left: 0, top: 0, width: 1000, height: 700 },
      });
      await page.waitForTimeout(800);
      const read = async () => (await cdp.send('Runtime.evaluate', {
        expression: `({innerWidth,innerHeight,outerWidth,outerHeight,clientWidth:document.documentElement.clientWidth,screenWidth:screen.width,screenHeight:screen.height,availWidth:screen.availWidth,availHeight:screen.availHeight})`,
        returnByValue: true,
      })).result.value;
      const normal = await read();
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
      await page.waitForTimeout(1200);
      const fullscreen = await read();
      expect(fullscreen.innerWidth).toBeGreaterThan(normal.innerWidth);
      expect(fullscreen.innerHeight).toBeGreaterThan(normal.innerHeight);
      expect(fullscreen.clientWidth).toBe(fullscreen.innerWidth);
      expect(fullscreen.screenWidth).toBe(fingerprint.screen.width);
      expect(fullscreen.screenHeight).toBe(fingerprint.screen.height);
      expect(fullscreen.availWidth).toBe(fingerprint.screen.availWidth);
      expect(fullscreen.availHeight).toBe(fingerprint.screen.availHeight);
      await cdp.send('Browser.setWindowBounds', {
        windowId, bounds: { windowState: 'normal', left: 0, top: 0, width: 1000, height: 700 },
      });
      await cdp.detach();
    } finally {
      await kernel.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);
});
