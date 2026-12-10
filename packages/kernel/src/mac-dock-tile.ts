import type { BrowserContext, CDPSession, Page } from 'patchright';
import {
  getProfileDisplayName,
  PROFILE_APPEARANCE_COLOR_VALUES,
  PROFILE_APPEARANCE_ICON_GLYPHS,
  resolveProfileAppearance,
} from '@shadowedge/core';
import type { ProfileAppearance } from '@shadowedge/core';
import { JUEJIE_MARK_DATA_URL } from './junjie-mark.js';

interface DockIconSpec {
  icon: ProfileAppearance['icon'];
  color: string;
  glyph: string;
  label: string;
  brandImage?: string;
}

async function renderProfileIcon(page: Page, spec: DockIconSpec): Promise<string> {
  return page.evaluate(async ({ icon, color, glyph, label, brandImage }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D unavailable');

    context.clearRect(0, 0, 256, 256);
    context.fillStyle = '#f8f9fb';
    context.beginPath();
    context.roundRect(8, 8, 240, 240, 54);
    context.fill();
    context.strokeStyle = '#d8dce3';
    context.lineWidth = 2;
    context.stroke();

    const cx = 128;
    const cy = 101;
    if (icon === 'junjie' && brandImage) {
      const image = new Image();
      image.src = brandImage;
      await image.decode();
      context.drawImage(image, 48, 21, 160, 160);
    } else if (icon === 'chrome') {
      const radius = 76;
      const segments: Array<[string, number, number]> = [
        ['#ea4335', -Math.PI / 2, Math.PI / 6],
        ['#fbbc05', Math.PI / 6, Math.PI * 5 / 6],
        ['#34a853', Math.PI * 5 / 6, Math.PI * 3 / 2],
      ];
      for (const [segmentColor, start, end] of segments) {
        context.fillStyle = segmentColor;
        context.beginPath();
        context.moveTo(cx, cy);
        context.arc(cx, cy, radius, start, end);
        context.closePath();
        context.fill();
      }
      context.fillStyle = '#ffffff';
      context.beginPath();
      context.arc(cx, cy, 40, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = '#4285f4';
      context.beginPath();
      context.arc(cx, cy, 31, 0, Math.PI * 2);
      context.fill();
    } else {
      context.fillStyle = color;
      context.beginPath();
      context.roundRect(48, 21, 160, 160, 44);
      context.fill();
      context.font = '82px "Apple Color Emoji", "Segoe UI Emoji", sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText(glyph, cx, cy + 4);
    }

    context.fillStyle = color;
    context.beginPath();
    context.roundRect(18, 184, 220, 56, 19);
    context.fill();
    let fontSize = 38;
    const maxWidth = 196;
    const setFont = (): void => {
      context.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
    };
    setFont();
    while (fontSize > 25 && context.measureText(label).width > maxWidth) {
      fontSize -= 1;
      setFont();
    }
    let fitted = label;
    if (context.measureText(fitted).width > maxWidth) {
      const characters = Array.from(label);
      while (characters.length > 1 && context.measureText(`${characters.join('')}…`).width > maxWidth) {
        characters.pop();
      }
      fitted = `${characters.join('')}…`;
    }
    context.fillStyle = '#ffffff';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(fitted, 128, 213);
    return canvas.toDataURL('image/png').split(',')[1]!;
  }, spec);
}

/** 每个浏览器进程拥有独立 DockTile；网页与指纹注入均不参与此显示定制。 */
export async function applyMacDockProfileAppearance(
  context: BrowserContext,
  profile: { name: string; appearance?: ProfileAppearance },
): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const browser = context.browser();
  if (!browser) return false;
  const appearance = resolveProfileAppearance(profile);
  let session: CDPSession | undefined;
  try {
    const page = context.pages()[0] ?? await context.newPage();
    const image = await renderProfileIcon(page, {
      icon: appearance.icon,
      color: PROFILE_APPEARANCE_COLOR_VALUES[appearance.color],
      glyph: PROFILE_APPEARANCE_ICON_GLYPHS[appearance.icon],
      label: getProfileDisplayName(profile),
      ...(appearance.icon === 'junjie' ? { brandImage: JUEJIE_MARK_DATA_URL } : {}),
    });
    session = await browser.newBrowserCDPSession();
    await session.send('Browser.setDockTile', { badgeLabel: '', image });
    return true;
  } catch {
    // 旧内核不支持 DockTile 时保留原图标，外观能力不能阻断业务浏览器启动。
    return false;
  } finally {
    await session?.detach().catch(() => undefined);
  }
}

/** 兼容旧调用方；新代码应传完整外观配置。 */
export function applyMacDockProfileName(
  context: BrowserContext,
  profileName: string,
): Promise<boolean> {
  return applyMacDockProfileAppearance(context, { name: profileName });
}
