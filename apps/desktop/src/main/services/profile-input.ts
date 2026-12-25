import type { FingerprintEnvironmentOverrides, ProfileAppearance, ProfileCreateInput, ProfileUpdateInput } from '@shadowedge/core';
import {
  backupUpstreamFields,
  DEFAULT_PROFILE_BACKUP_PROXY_ID,
  DEFAULT_PROFILE_PROXY_ID,
  DIRECT_PROXY_ID,
  normalizeUpstreamIds,
  PROFILE_APPEARANCE_COLORS,
  PROFILE_APPEARANCE_ICONS,
  selectedUpstreamIds,
  ShadowEdgeError,
  upstreamFields,
} from '@shadowedge/core';

function normalizeCreateProxyId(value: string | undefined): string | undefined {
  const selected = value === undefined ? DEFAULT_PROFILE_PROXY_ID : value;
  if (selected === '' || selected === DIRECT_PROXY_ID) return undefined;
  return selected;
}

function normalizeCreateBackupProxyId(value: string | undefined, primaryProxyId: string | undefined): string | undefined {
  if (value === undefined) {
    // 自定义主代理保持原有“可不设备用”的语义；默认组合仅针对宿主机直连。
    return primaryProxyId === undefined ? DEFAULT_PROFILE_BACKUP_PROXY_ID : undefined;
  }
  if (value === '' || value === DIRECT_PROXY_ID) return undefined;
  return value;
}

function normalizeUpdateProxyId(value: string | undefined): string | undefined {
  if (value === '' || value === DIRECT_PROXY_ID) return undefined;
  return value;
}

export function normalizeProfileName(value: string | undefined): string {
  const name = value?.trim() ?? '';
  if (!name || name.length > 120) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '环境名称长度必须为 1–120 个字符');
  }
  return name;
}

export function normalizeStartupUrls(urls: string[] | undefined): string[] {
  if (!urls) return [];
  if (urls.length > 20) throw new ShadowEdgeError('E_PROFILE_INVALID', '每个环境最多配置 20 个启动页面');
  return urls.map((value) => {
    const trimmed = value.trim();
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch (error) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '启动页面必须是完整 HTTP(S) URL', { cause: error });
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || trimmed.length > 2048) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '启动页面仅允许不含凭据的 HTTP(S) URL');
    }
    return url.toString();
  });
}

export function normalizeCreateInput(input: ProfileCreateInput): ProfileCreateInput {
  const proxyId = normalizeCreateProxyId(input.proxyId);
  const primaryUpstreamIds = proxyId
    ? selectedUpstreamIds(input)
    : [];
  const backupProxyId = normalizeCreateBackupProxyId(input.backupProxyId, proxyId);
  const backupUpstreamIds = backupProxyId
    ? selectedUpstreamIds({
      proxyUpstreamIds: input.backupProxyUpstreamIds,
      proxyUpstreamId: input.backupProxyUpstreamId,
    })
    : [];
  const lankunProfileId = normalizeBindingId(input.lankunProfileId, 'Lankun Profile ID');
  const tiktokShopId = normalizeBindingId(
    input.tiktokShopId !== undefined ? input.tiktokShopId : input.shopId,
    'TikTok Shop ID',
  );
  const shopRegion = normalizeShopRegion(
    input.shopRegion !== undefined ? input.shopRegion : input.region,
  );
  return {
    ...input,
    name: normalizeProfileName(input.name),
    ...(input.appearance === undefined ? {} : { appearance: normalizeProfileAppearance(input.appearance) }),
    startupUrls: normalizeStartupUrls(input.startupUrls),
    tags: normalizeTags(input.tags),
    notes: normalizeNotes(input.notes),
    platformTag: normalizePlatformTag(input.platformTag),
    lankunProfileId,
    tiktokShopId,
    shopId: tiktokShopId,
    shopRegion,
    region: shopRegion,
    proxyId,
    ...upstreamFields(primaryUpstreamIds),
    backupProxyId,
    ...backupUpstreamFields(backupUpstreamIds),
  };
}

export function normalizeUpdateInput(patch: ProfileUpdateInput): ProfileUpdateInput {
  // 新数组的 undefined 表示“不修改”；旧字段显式传 undefined 仍承担历史上的清除语义。
  const hasPrimaryChain = patch.proxyUpstreamIds !== undefined ||
    (patch.proxyUpstreamIds === undefined &&
      Object.prototype.hasOwnProperty.call(patch, 'proxyUpstreamId'));
  const hasBackupChain = patch.backupProxyUpstreamIds !== undefined ||
    (patch.backupProxyUpstreamIds === undefined &&
      Object.prototype.hasOwnProperty.call(patch, 'backupProxyUpstreamId'));
  const primaryUpstreamIds = hasPrimaryChain
    ? normalizeUpstreamIds(
      patch.proxyUpstreamIds !== undefined ? patch.proxyUpstreamIds : patch.proxyUpstreamId,
    )
    : undefined;
  const backupUpstreamIds = hasBackupChain
    ? normalizeUpstreamIds(
      patch.backupProxyUpstreamIds !== undefined
        ? patch.backupProxyUpstreamIds
        : patch.backupProxyUpstreamId,
    )
    : undefined;
  const bindingPatch: ProfileUpdateInput = {};
  if (patch.lankunProfileId !== undefined) {
    bindingPatch.lankunProfileId = normalizeBindingId(patch.lankunProfileId, 'Lankun Profile ID');
  }
  if (patch.tiktokShopId !== undefined || patch.shopId !== undefined) {
    const tiktokShopId = normalizeBindingId(
      patch.tiktokShopId !== undefined ? patch.tiktokShopId : patch.shopId,
      'TikTok Shop ID',
    );
    bindingPatch.tiktokShopId = tiktokShopId;
    bindingPatch.shopId = tiktokShopId;
  }
  if (patch.shopRegion !== undefined || patch.region !== undefined) {
    const shopRegion = normalizeShopRegion(
      patch.shopRegion !== undefined ? patch.shopRegion : patch.region,
    );
    bindingPatch.shopRegion = shopRegion;
    bindingPatch.region = shopRegion;
  }
  return {
    ...(patch.name === undefined ? {} : { name: normalizeProfileName(patch.name) }),
    ...(Object.prototype.hasOwnProperty.call(patch, 'appearance')
      ? { appearance: patch.appearance === undefined ? undefined : normalizeProfileAppearance(patch.appearance) } : {}),
    ...(patch.platformTag === undefined ? {} : {
      platformTag: normalizePlatformTag(patch.platformTag ?? undefined),
    }),
    ...bindingPatch,
    ...(patch.groupId === undefined ? {} : { groupId: patch.groupId }),
    ...(patch.tags === undefined ? {} : { tags: normalizeTags(patch.tags) }),
    ...(patch.favorite === undefined ? {} : { favorite: patch.favorite }),
    ...(patch.allowMultiOpen === undefined ? {} : { allowMultiOpen: Boolean(patch.allowMultiOpen) }),
    ...(patch.provisioningMode === undefined ? {} : {
      provisioningMode: patch.provisioningMode === 'managed' ? 'managed' : 'custom',
    }),
    ...(Object.prototype.hasOwnProperty.call(patch, 'managedDevice')
      ? { managedDevice: patch.managedDevice } : {}),
    ...(Object.prototype.hasOwnProperty.call(patch, 'proxyId')
      ? { proxyId: normalizeUpdateProxyId(patch.proxyId) } : {}),
    ...(primaryUpstreamIds === undefined ? {} : upstreamFields(primaryUpstreamIds)),
    ...(Object.prototype.hasOwnProperty.call(patch, 'backupProxyId')
      ? { backupProxyId: patch.backupProxyId === '' || patch.backupProxyId === DIRECT_PROXY_ID
        ? undefined : patch.backupProxyId } : {}),
    ...(backupUpstreamIds === undefined ? {} : backupUpstreamFields(backupUpstreamIds)),
    ...(Object.prototype.hasOwnProperty.call(patch, 'proxyFailover') ? { proxyFailover: patch.proxyFailover } : {}),
    ...(patch.startupUrls === undefined ? {} : { startupUrls: normalizeStartupUrls(patch.startupUrls) }),
    ...(patch.notes === undefined ? {} : { notes: normalizeNotes(patch.notes) }),
    ...(Object.prototype.hasOwnProperty.call(patch, 'fingerprintOverrides')
      ? { fingerprintOverrides: normalizeFingerprintOverrides(patch.fingerprintOverrides) } : {}),
  };
}

export function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const value of tags) {
    const tag = value.trim();
    if (!tag || Array.from(tag).length > 24 || /[\p{Cc}]/u.test(tag)) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '标签需为 1–24 个可见字符');
    }
    const key = tag.toLocaleLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(tag);
    }
  }
  if (normalized.length > 20) throw new ShadowEdgeError('E_PROFILE_INVALID', '每个环境最多设置 20 个标签');
  return normalized;
}

export function mergeProfileTags(current: string[], add: string[], remove: string[]): string[] {
  const removed = new Set(normalizeTags(remove).map((tag) => tag.toLocaleLowerCase()));
  const retained = normalizeTags(current).filter((tag) => !removed.has(tag.toLocaleLowerCase()));
  const additions = normalizeTags(add).filter((tag) => !removed.has(tag.toLocaleLowerCase()));
  return normalizeTags([...retained, ...additions]);
}

function normalizeProfileAppearance(appearance: ProfileAppearance): ProfileAppearance {
  if (!appearance || !PROFILE_APPEARANCE_ICONS.includes(appearance.icon) ||
    !PROFILE_APPEARANCE_COLORS.includes(appearance.color)) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '实例图标或主题色无效');
  }
  const label = appearance.label?.trim();
  if (label && Array.from(label).length > 24) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '实例短名称不能超过 24 个字符');
  }
  return { icon: appearance.icon, color: appearance.color, label: label || undefined };
}

function normalizeNotes(notes: string | undefined): string | undefined {
  if (notes !== undefined && notes.length > 4000) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '环境备注不能超过 4000 个字符');
  }
  return notes;
}

export function normalizePlatformTag(tag: string | undefined): string | undefined {
  const normalized = tag?.trim();
  if (normalized && normalized.length > 64) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '平台标识不能超过 64 个字符');
  }
  return normalized || undefined;
}

function normalizeBindingId(value: string | null | undefined, label: string): string | undefined {
  const normalized = value?.trim() || undefined;
  if (normalized && (normalized.length > 128 || /[\p{Cc}]/u.test(normalized))) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', `${label}长度不能超过 128 个字符，且不能包含控制字符`);
  }
  return normalized;
}

function normalizeShopRegion(value: string | null | undefined): string | undefined {
  const normalized = value?.trim().toUpperCase();
  if (!normalized) return undefined;
  const region = normalized === 'UK' ? 'GB' : normalized;
  if (!/^[A-Z]{2}$/.test(region)) {
    throw new ShadowEdgeError('E_PROFILE_INVALID', '店铺地区须为两位国家/地区代码，例如 GB、US');
  }
  return region;
}

function normalizeFingerprintOverrides(
  overrides: FingerprintEnvironmentOverrides | undefined,
): FingerprintEnvironmentOverrides | undefined {
  if (!overrides) return undefined;
  const normalized: FingerprintEnvironmentOverrides = {};
  if (overrides.timezone !== undefined) {
    const timezone = overrides.timezone.trim();
    try {
      if (!timezone || timezone.length > 64) throw new Error('invalid timezone length');
      new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions();
    } catch (error) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '指纹时区必须是有效的 IANA 名称，例如 Europe/Berlin', { cause: error });
    }
    normalized.timezone = timezone;
  }
  if (overrides.languages !== undefined) {
    if (!Array.isArray(overrides.languages) || overrides.languages.length < 1 || overrides.languages.length > 8 ||
      overrides.languages.some((language) => typeof language !== 'string' || !language.trim() || language.length > 35)) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '浏览器语言需填写 1–8 个有效语言标签');
    }
    try {
      normalized.languages = [...new Set(Intl.getCanonicalLocales(overrides.languages.map((language) => language.trim())))];
    } catch (error) {
      throw new ShadowEdgeError('E_PROFILE_INVALID', '浏览器语言格式无效，例如 de-DE、en-US', { cause: error });
    }
  }
  if (Object.prototype.hasOwnProperty.call(overrides, 'geolocation')) {
    const location = overrides.geolocation;
    if (location === undefined) {
      normalized.geolocation = undefined;
    } else {
      if (!location || !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude) ||
        !Number.isFinite(location.accuracy) || Math.abs(location.latitude) > 90 || Math.abs(location.longitude) > 180 ||
        location.accuracy < 1 || location.accuracy > 100000) {
        throw new ShadowEdgeError('E_PROFILE_INVALID', '经纬度或定位精度无效，请检查地理坐标');
      }
      normalized.geolocation = {
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy,
      };
    }
  }
  return normalized;
}
