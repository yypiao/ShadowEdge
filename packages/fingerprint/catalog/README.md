# UA / UA-CH 素材目录

目录快照用于给新环境提供更新的 Chrome UA 与 Client Hints，同时保持旧环境不漂移。

## 更新

联网更新 Chrome stable：

```bash
pnpm update-ua-catalog
```

离线或指定版本（完整版本号必须是 `major.minor.build.patch`）：

```bash
pnpm --filter @shadowedge/fingerprint build
node packages/fingerprint/dist/catalog-cli.js \
  --version 156.0.8078.91 \
  --out packages/fingerprint/catalog/chrome-156.0.8078.91.json
```

生成物默认写入 `catalog/chrome-stable.json`，也可以按版本号保存为不可变快照。

## 使用

```ts
import {
  auditFingerprint,
  catalogToGeneratorDb,
  createFingerprintDatabase,
  generateFingerprint,
  parseFingerprintCatalog,
  registerFingerprintCatalog,
} from '@shadowedge/fingerprint';

const catalog = parseFingerprintCatalog(JSON.parse(readFileSync(catalogPath, 'utf8')));
const catalogVersion = `chrome-${catalog.chromeVersion}`;
registerFingerprintCatalog(
  catalogVersion,
  createFingerprintDatabase(catalogToGeneratorDb(catalog)),
);

const fingerprint = generateFingerprint({ seed, platform: 'host', catalogVersion });

// 审计会自动读取 fingerprint.catalogVersion，无需再次传 db。
auditFingerprint(fingerprint);
```

每个进程只注册一次同一版本；重复注册会抛错，防止运行期覆盖历史快照。历史画像没有
`catalogVersion` 时回退到内置 `builtin-2026-10-22`；版本未注册时审计判定不一致，而不是
静默使用最新素材。

## 漂移约束

- 新版本只能生成新的 catalog 文件，不能修改旧文件。
- 环境必须持久化自己使用的 `catalogVersion`；审计会自动选择同一份快照。
- 修改内置 `DEFAULT_DB` 时必须在 `catalog-registry.ts` 新增版本并保留旧快照，不能原地覆盖。
- 不要直接向 `DEFAULT_DB` 插入或重排素材；历史 seed 依赖候选池顺序与长度。
- 环境同时固定 `injectionVersion`；缺少该字段的旧环境明确按 `v1` 处理，未知版本必须显式迁移，不能回退到当前算法。
- `test/fixtures/fingerprint-v1.json` 冻结两个历史 catalog、当前 catalog 及完整画像和双策略注入摘要。修改历史文件或 v1 注入代码会阻断桌面发布；新素材或新算法必须新增版本及 fixture。

单独执行发布闸门：

```bash
pnpm --filter @shadowedge/fingerprint test:golden
```

## 运行时版本绑定

- 历史环境绑定 `131.0.6778.86` 或 `156.0.8078.73`，当前新建环境绑定 `156.0.8078.91`，与 Chromium 内核版本一致。
- `generateFingerprint({ catalogVersion })` 与 `auditFingerprint()` 按完整版本号加载 `chrome-<version>.json`；缺失或损坏会抛出 `E_CATALOG_SNAPSHOT_MISSING`，不会回退到其他素材。
- 旧快照只读。升级内核时新增快照，只让新环境使用；升级后必须对 131 历史画像与当前版本新画像分别跑真实探针。

```bash
SHADOWEDGE_KERNEL_EXECUTABLE=/path/to/Chromium \
  pnpm probe -- --seed legacy-regression --catalog-version 131.0.6778.86 \
  --label kernel-131 --fail-under 32
SHADOWEDGE_KERNEL_EXECUTABLE=/path/to/Chromium \
  pnpm probe -- --seed current-regression --catalog-version 156.0.8078.91 \
  --label kernel-156 --fail-under 32
```
