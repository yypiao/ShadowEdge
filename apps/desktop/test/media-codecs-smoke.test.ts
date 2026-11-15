import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { BrowserProfile } from '@shadowedge/core';
import { generateFingerprint } from '@shadowedge/fingerprint';
import { BrowserKernel, ChromiumCdpDriver } from '@shadowedge/kernel';

const executablePath = process.env.SHADOWEDGE_KERNEL_EXECUTABLE;
const samplePath = process.env.SHADOWEDGE_TEST_MP4;
const SMOKE = process.env.SHADOWEDGE_SMOKE === '1' && executablePath !== undefined;

describe.skipIf(!SMOKE)('真实 Chromium 专有编解码器', () => {
  it('支持 MP4/H264/HEVC/AAC，并可解码指定的真实样本', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shadowedge-media-codecs-'));
    const now = new Date().toISOString();
    const profile: BrowserProfile = {
      id: 'media-codecs', orgId: 'local', name: 'media-codecs', kernel: 'chromium-patched',
      fingerprint: generateFingerprint({ seed: 'media-codecs', platform: 'host' }),
      ownerId: 'local', sharedWith: [],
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
      const support = await page.evaluate(() => {
        const video = document.createElement('video');
        return {
          h264: video.canPlayType('video/mp4; codecs="avc1.640028"'),
          hevc: video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'),
          aac: video.canPlayType('video/mp4; codecs="mp4a.40.2"'),
          mseH264: MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"'),
          mseAac: MediaSource.isTypeSupported('video/mp4; codecs="mp4a.40.2"'),
        };
      });
      expect(support).toMatchObject({ mseH264: true, mseAac: true });
      expect(support.h264).not.toBe('');
      expect(support.hevc).not.toBe('');
      expect(support.aac).not.toBe('');

      if (samplePath) {
        expect(existsSync(samplePath)).toBe(true);
        await page.goto(pathToFileURL(samplePath).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await expect.poll(() => page.locator('video').evaluate((video) => video.readyState), {
          timeout: 20000,
        }).toBeGreaterThan(0);
        const media = await page.locator('video').evaluate((video) => ({
          duration: video.duration,
          width: video.videoWidth,
          height: video.videoHeight,
          error: video.error?.code ?? null,
        }));
        expect(media.error).toBeNull();
        expect(media.duration).toBeGreaterThan(0);
        expect(media.width).toBeGreaterThan(0);
        expect(media.height).toBeGreaterThan(0);
      }
    } finally {
      await kernel.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);
});
