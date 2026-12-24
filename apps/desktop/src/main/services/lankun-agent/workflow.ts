import { createHash } from 'node:crypto';
import { validateGraph } from '@shadowedge/rpa';
import type { RpaGraph } from '@shadowedge/core';
import type { JsonRecord, LankunCommand, LankunRunView } from './protocol.js';
import { asRecord, isRpaGraph, text } from './protocol.js';
import { ExecutionFailure, type ExecutionOutcome } from './errors.js';

export type GenerationOutcome = Exclude<ExecutionOutcome, 'failed'> | 'succeeded';

const FINAL_NODES = new Set([
  'submit_publish',
  'wait_post_publish_settle',
  'extract_post_publish',
  'capture_post_publish',
]);

export interface PreparedWorkflow {
  name: string;
  graph: RpaGraph;
  inputsSchema?: unknown;
  inputs: Record<string, unknown>;
}

export function prepareWorkflow(command: LankunCommand, videoPath: string): PreparedWorkflow {
  const workflow = loadCloudWorkflow(command, { publish_clicked: false });
  const inputs = asRecord(command.workflow.inputs);
  return {
    ...workflow,
    inputs: { ...inputs, video_path: videoPath },
  };
}

export function prepareGenerationWorkflow(
  command: LankunCommand,
  imagePaths: string[],
): PreparedWorkflow {
  if (command.operationType === 'generation_submit') {
    validateGenerationImagePlan(command);
    if (imagePaths.length !== command.generation.images.length) {
      throw new ExecutionFailure(
        'needs_attention',
        '生成图片本地文件数量与任务快照不一致，已在启动前停止',
        'generation_image_count_mismatch',
        { submission_attempted: false },
      );
    }
  }
  const workflow = loadCloudWorkflow(
    command,
    { submission_attempted: false },
    command.operationType === 'generation_submit',
  );
  const inputs = asRecord(command.workflow.inputs);
  const generationInputs: Record<string, unknown> = {
    ...inputs,
    operation_type: command.operationType,
    generation_job_id: command.generationJobId,
    region: command.generation.region,
    tiktok_product_id: command.generation.tiktokProductId,
    prompt: command.generation.prompt,
    external_generation_task_id: command.generation.externalGenerationTaskId,
    external_generation_execute_id: command.generation.externalGenerationExecuteId,
    image_count: command.generation.images.length,
    image_paths: [...imagePaths],
    image_paths_json: JSON.stringify(imagePaths),
  };
  imagePaths.forEach((path, index) => {
    generationInputs[`image_path_${index}`] = path;
  });
  return {
    ...workflow,
    inputs: generationInputs,
  };
}

function loadCloudWorkflow(
  command: LankunCommand,
  intentDetails: JsonRecord,
  requireSafeSubmission = false,
): Omit<PreparedWorkflow, 'inputs'> {
  const workflow = command.workflow;
  if (workflow.source !== 'cloud_compiled' || !isRpaGraph(workflow.graph)) {
    throw new ExecutionFailure(
      'needs_attention',
      '云端任务缺少有效的已编译 workflow，已在启动前停止',
      'cloud_workflow_missing',
      intentDetails,
    );
  }
  verifySnapshotHash(command, intentDetails);
  const validation = validateGraph(workflow.graph);
  if (!validation.valid) {
    throw new ExecutionFailure(
      'needs_attention',
      `云端 workflow 图无效: ${validation.errors.slice(0, 3).join('；')}`,
      'cloud_workflow_invalid',
      intentDetails,
    );
  }
  if (requireSafeSubmission) {
    const submissionErrors = generationSubmissionGraphErrors(workflow.graph);
    if (submissionErrors.length > 0) {
      throw new ExecutionFailure(
        'needs_attention',
        `云端生成提交图存在不安全配置: ${submissionErrors.slice(0, 3).join('；')}`,
        'cloud_workflow_unsafe_submission',
        intentDetails,
      );
    }
  }
  return {
    name: text(workflow.name, 'lankun-rpa-workflow'),
    graph: workflow.graph,
    inputsSchema: workflow.inputsSchema,
  };
}

export function applyGuardInputs(
  inputs: Record<string, unknown>,
  guard: { url: string; token: string },
): Record<string, unknown> {
  return {
    ...inputs,
    lankun_final_guard_url: guard.url,
    lankun_final_guard_token: guard.token,
  };
}

export function resolveInstanceName(command: LankunCommand): string {
  return text(command.browserProfile.instance_name) ||
    text(command.executionPlan.junjie_instance);
}

function expectedGenerationTaskId(command: LankunCommand): string {
  return command.generation.externalGenerationTaskId.trim() ||
    text(command.executionPlan.external_generation_task_id).trim();
}

function allowsGenerationHistoryMatch(command: LankunCommand): boolean {
  return command.executionPlan.history_match_allowed === true &&
    text(command.executionPlan.tiktok_product_id).length > 0 &&
    text(command.executionPlan.submitted_at).length > 0;
}

export interface LankunProfile {
  id: string;
  name: string;
  /** 以下身份字段只有在本地确实持久化时才提供；不能用名称、备注或代理地区臆造。 */
  lankunProfileId?: string;
  shopId?: string;
  tiktokShopId?: string;
  region?: string;
  shopRegion?: string;
  platformTag?: string;
  platformSiteId?: string;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

/**
 * 提交前校验图片元数据及执行计划数量；任何缺失都在下载和启动浏览器前失败。
 * 部署顺序要求：LK 先于 Agent 下发 image_count/file_size/content_type。
 */
export function validateGenerationImagePlan(command: LankunCommand): void {
  const images = command.generation.images;
  const countSources = [
    command.executionPlan.image_count,
    command.generation.imageCount,
    command.job.image_count,
  ].filter((value) => value !== undefined);
  if (countSources.length === 0) {
    throw new ExecutionFailure(
      'needs_attention',
      '云端生成任务缺少 image_count，无法核对输入图片数量',
      'generation_image_count_missing',
      { submission_attempted: false },
    );
  }
  const counts = countSources.map((value) => Number(value));
  if (counts.some((count) => !Number.isInteger(count) || count < 0) ||
    new Set(counts).size > 1 || counts.some((count) => count !== images.length)) {
    throw new ExecutionFailure(
      'needs_attention',
      `生成图片数量不一致：计划 ${counts.join('/')}，实际 ${images.length}`,
      'generation_image_count_mismatch',
      { submission_attempted: false, expected_counts: counts, actual_count: images.length },
    );
  }

  const assetIds = new Set<string>();
  images.forEach((image, index) => {
    const invalid = !SHA256_PATTERN.test(image.sha256) ||
      !Number.isInteger(image.fileSize) || image.fileSize <= 0 ||
      !/^image\/[a-z0-9.+-]+$/i.test(image.contentType);
    if (invalid) {
      throw new ExecutionFailure(
        'needs_attention',
        `第 ${index + 1} 张生成图片缺少有效的 SHA256、正数大小或图片 MIME 类型`,
        'generation_image_metadata_invalid',
        {
          submission_attempted: false,
          image_index: index,
          asset_id: image.assetId,
          has_sha256: SHA256_PATTERN.test(image.sha256),
          file_size: image.fileSize,
          content_type: image.contentType,
        },
      );
    }
    if (image.assetId) {
      if (assetIds.has(image.assetId)) {
        throw new ExecutionFailure(
          'needs_attention',
          `生成图片 asset_id 重复: ${image.assetId}`,
          'generation_image_count_mismatch',
          { submission_attempted: false, image_index: index },
        );
      }
      assetIds.add(image.assetId);
    }
  });
}

export function resolveProfileForCommand(
  command: LankunCommand,
  profiles: LankunProfile[],
): LankunProfile {
  assertCloudIdentityConsistency(command);
  const browser = command.browserProfile;
  const plan = command.executionPlan;
  const cloudProfileId = expectedCloudProfileId(command);
  const explicitLocalId = text(browser.local_profile_id) ||
    text(browser.shadowedge_profile_id) || text(plan.local_profile_id) ||
    text(plan.shadowedge_profile_id);
  const instanceName = resolveInstanceName(command).trim();

  let candidates: LankunProfile[];
  let ambiguousNamePool = false;
  if (explicitLocalId) {
    const local = profiles.find((profile) => profile.id === explicitLocalId);
    if (!local) {
      throw profileIdentityFailure('junjie_profile_not_found',
        `云端指定的本地 JUNJIE Profile 不存在: ${explicitLocalId}`);
    }
    candidates = [local];
  } else {
    const cloudMatches = cloudProfileId
      ? profiles.filter((profile) => profile.id === cloudProfileId ||
        profile.lankunProfileId === cloudProfileId)
      : [];
    if (cloudMatches.length > 0) {
      candidates = cloudMatches;
    } else {
      if (!instanceName) {
        throw profileIdentityFailure('junjie_profile_mapping_missing',
          '云端任务未提供 JUNJIE 实例名或可靠的本地 Profile ID');
      }
      candidates = profiles.filter((profile) => profile.name.trim() === instanceName);
      ambiguousNamePool = candidates.length > 1;
    }
  }

  const compatible = candidates.filter((profile) => profileMatchesCloud(command, profile));
  if (compatible.length === 0) {
    throw profileIdentityFailure('junjie_profile_identity_mismatch',
      `JUNJIE Profile 与任务的店铺/地区/平台不一致: ${instanceName || explicitLocalId}`);
  }
  if (command.operationType === 'generation_submit') {
    // 唯一实例名仍然只是候选条件，不能作为提交时的身份证据。必须再有一项
    // 云端 Profile ID、店铺 ID 或地区与本地持久化配置正向一致。
    const positive = compatible.filter((profile) => hasPositiveProfileMatch(command, profile));
    if (positive.length === 0) {
      throw missingProfileBindingFailure(command, compatible[0], compatible.length);
    }
    if (positive.length > 1) {
      throw profileIdentityFailure('junjie_profile_ambiguous',
        `JUNJIE 存在多个满足店铺/地区/云端 ID 正向匹配的 Profile，无法唯一确认: ${instanceName}`,
        { submission_attempted: false, configuration_required: true });
    }
    return positive[0]!;
  }
  if (compatible.length > 1) {
    throw profileIdentityFailure('junjie_profile_ambiguous',
      `JUNJIE 实例名匹配到多个 Profile，且没有唯一的店铺/地区映射: ${instanceName}`);
  }
  const selected = compatible[0]!;
  if (ambiguousNamePool && !hasPositiveProfileMatch(command, selected)) {
    throw profileIdentityFailure('junjie_profile_ambiguous',
      `JUNJIE 存在多个同名 Profile，且没有可靠的店铺/地区/云端 ID 可唯一确认: ${instanceName}`);
  }
  return selected;
}

function assertCloudIdentityConsistency(command: LankunCommand): void {
  const browser = command.browserProfile;
  const job = command.job;
  const expectedTaskId = expectedGenerationTaskId(command);
  if ((command.operationType === 'generation_check' ||
    command.operationType === 'generation_download') && !expectedTaskId &&
    !allowsGenerationHistoryMatch(command)) {
    throw profileIdentityFailure('generation_task_id_missing',
      '生成回查/下载缺少外部任务 ID，无法确认结果属于目标任务');
  }
  const browserInstance = text(browser.instance_name).trim();
  const planInstance = text(command.executionPlan.junjie_instance).trim();
  const explicitLocalId = text(browser.local_profile_id) ||
    text(browser.shadowedge_profile_id) ||
    text(command.executionPlan.local_profile_id) ||
    text(command.executionPlan.shadowedge_profile_id);
  if (!explicitLocalId && browserInstance && planInstance &&
    browserInstance !== planInstance) {
    throw profileIdentityFailure('junjie_profile_identity_mismatch',
      `云端 Profile 实例名 ${browserInstance} 与执行计划 ${planInstance} 不一致`);
  }

  const expectedShop = text(job.shop_id);
  const browserShop = text(browser.shop_id) || text(browser.tiktok_shop_id);
  const sharedPublishBrowser = isSharedPublishBrowser(command);
  if (command.operationType === 'generation_submit' && !expectedShop && !browserShop) {
    throw profileIdentityFailure('junjie_shop_missing',
      '生成提交缺少云端店铺 ID，无法核对店铺归属');
  }
  if (!sharedPublishBrowser && expectedShop && browserShop && expectedShop !== browserShop) {
    throw profileIdentityFailure('junjie_shop_mismatch',
      `任务店铺 ${expectedShop} 与云端 Profile 店铺 ${browserShop} 不一致`);
  }
  const planRegion = normalizeRegion(text(command.executionPlan.region));
  const expectedRegion = normalizeRegion(text(job.region)) ||
    normalizeRegion(command.generation.region) || planRegion;
  const generationRegion = normalizeRegion(command.generation.region);
  const browserRegion = normalizeRegion(text(browser.region)) ||
    normalizeRegion(text(browser.shop_region));
  if (generationRegion && expectedRegion && generationRegion !== expectedRegion) {
    throw profileIdentityFailure('junjie_region_mismatch',
      `任务地区 ${expectedRegion} 与生成参数地区 ${generationRegion} 不一致`);
  }
  if (!sharedPublishBrowser && browserRegion && expectedRegion && browserRegion !== expectedRegion) {
    throw profileIdentityFailure('junjie_region_mismatch',
      `任务地区 ${expectedRegion} 与云端 Profile 地区 ${browserRegion} 不一致`);
  }
  if (command.operationType === 'generation_submit' && !expectedRegion && !browserRegion) {
    throw profileIdentityFailure('junjie_region_missing',
      '生成提交缺少云端地区，无法核对站点归属');
  }
  if (planRegion && expectedRegion !== planRegion) {
    throw profileIdentityFailure('junjie_region_mismatch',
      `任务地区 ${expectedRegion} 与执行计划地区 ${planRegion} 不一致`);
  }

  const generationProduct = command.generation.tiktokProductId.trim();
  const jobProduct = text(job.tiktok_product_id).trim();
  const planProduct = text(command.executionPlan.tiktok_product_id).trim();
  if (generationProduct && jobProduct && generationProduct !== jobProduct) {
    throw profileIdentityFailure('junjie_product_mismatch',
      `任务商品 ${jobProduct} 与生成参数商品 ${generationProduct} 不一致`);
  }
  if (generationProduct && planProduct && generationProduct !== planProduct) {
    throw profileIdentityFailure('junjie_product_mismatch',
      `执行计划商品 ${planProduct} 与生成参数商品 ${generationProduct} 不一致`);
  }
  if (command.operationType === 'generation_submit' && !generationProduct) {
    throw profileIdentityFailure('generation_product_missing',
      '生成提交缺少 TikTok 商品 ID，无法核对商品归属');
  }

  const planTaskId = text(command.executionPlan.external_generation_task_id).trim();
  if (expectedTaskId && planTaskId && expectedTaskId !== planTaskId) {
    throw profileIdentityFailure('generation_task_identity_mismatch',
      '生成参数与执行计划中的外部任务 ID 不一致');
  }
}


function isSharedPublishBrowser(command: LankunCommand): boolean {
  if (command.operationType !== 'publish') return false;
  const browser = command.browserProfile;
  return browser.shared_instance === true ||
    browser.sharedInstance === true ||
    browser.profile_scope === 'workspace_shared' ||
    browser.sharing_scope === 'workspace';
}

function profileMatchesCloud(command: LankunCommand, profile: LankunProfile): boolean {
  if (profile.platformTag && profile.platformTag.toLowerCase() !== 'tiktok') return false;
  const sharedPublishBrowser = isSharedPublishBrowser(command);
  const expectedShop = cloudShopId(command);
  const localShop = profileShopId(profile);
  // 共享欧洲实例可在同一浏览器环境中执行 DE/PT/NL 等多店发布；
  // 具体站点/账号由发布图中的页面内校验和逐地区账号选择兜底。
  if (!sharedPublishBrowser && expectedShop && localShop && expectedShop !== localShop) return false;
  const expectedRegion = cloudRegion(command);
  const localRegion = profileRegion(profile);
  if (!sharedPublishBrowser && expectedRegion && localRegion && expectedRegion !== localRegion) return false;
  const cloudProfileId = expectedCloudProfileId(command);
  if (cloudProfileId && profile.lankunProfileId &&
    cloudProfileId !== profile.lankunProfileId) return false;
  return true;
}

function hasPositiveProfileMatch(command: LankunCommand, profile: LankunProfile): boolean {
  const expectedShop = cloudShopId(command);
  const localShop = profileShopId(profile);
  if (expectedShop && localShop && expectedShop === localShop) return true;
  const expectedRegion = cloudRegion(command);
  const localRegion = profileRegion(profile);
  if (expectedRegion && localRegion && expectedRegion === localRegion) return true;
  const cloudProfileId = expectedCloudProfileId(command);
  return Boolean(cloudProfileId &&
    (profile.lankunProfileId === cloudProfileId || profile.id === cloudProfileId));
}

function cloudShopId(command: LankunCommand): string {
  return (text(command.job.shop_id) ||
    text(command.browserProfile.shop_id) || text(command.browserProfile.tiktok_shop_id)).trim();
}

function expectedCloudProfileId(command: LankunCommand): string {
  return (text(command.browserProfile.profile_id) || text(command.browserProfile.id)).trim();
}

function cloudRegion(command: LankunCommand): string {
  return normalizeRegion(text(command.job.region)) ||
    normalizeRegion(command.generation.region) ||
    normalizeRegion(text(command.executionPlan.region)) ||
    normalizeRegion(text(command.browserProfile.region)) ||
    normalizeRegion(text(command.browserProfile.shop_region));
}

function profileShopId(profile: LankunProfile): string {
  return (text(profile.tiktokShopId) || text(profile.shopId)).trim();
}

function profileRegion(profile: LankunProfile): string {
  const explicit = normalizeRegion(text(profile.shopRegion)) || normalizeRegion(text(profile.region));
  if (explicit) return explicit;
  // 只允许从受控站点 ID 的 tiktok-<两位地区> 形式推导；名称、备注、URL
  // 和代理地理信息都不能成为提交时的身份证据。
  const match = /^tiktok-([a-z]{2})$/i.exec(text(profile.platformSiteId).trim());
  return match ? normalizeRegion(match[1]!) : '';
}

function normalizeRegion(value: string): string {
  const region = value.trim().toUpperCase();
  return region === 'UK' ? 'GB' : region;
}

function missingProfileBindingFailure(
  command: LankunCommand,
  profile: LankunProfile | undefined,
  candidateCount: number,
): ExecutionFailure {
  const expectedShop = cloudShopId(command);
  const expectedRegion = cloudRegion(command);
  const guidance = '请在 ShadowEdge 的「编辑环境」中完成一次 TikTok/Lankun 绑定：' +
    '填写 Lankun Profile ID，或填写与任务一致的 TikTok Shop ID / 店铺地区；' +
    '地区也可由受控的 tiktok-<国家代码> 站点自动识别。保存后重试。';
  return profileIdentityFailure(
    'junjie_profile_binding_missing',
    `JUNJIE Profile「${profile?.name || resolveInstanceName(command) || '未知'}」缺少可靠的云端身份绑定，` +
      '已阻止 generation_submit，未尝试提交。' + guidance,
    {
      submission_attempted: false,
      configuration_required: true,
      profile_id: profile?.id,
      instance_name: resolveInstanceName(command) || undefined,
      candidate_count: candidateCount,
      expected_shop_id: expectedShop || undefined,
      expected_region: expectedRegion || undefined,
      guidance,
    },
  );
}

function profileIdentityFailure(
  code: string,
  message: string,
  details: JsonRecord = {},
): ExecutionFailure {
  return new ExecutionFailure('needs_attention', message, code, {
    submission_attempted: false,
    ...details,
  });
}

export interface SubmissionAssessment {
  confirmed: boolean;
  possibleUnknown: boolean;
  taskId?: string;
  reason: string;
}

/** submitted=true 本身不够：还必须有本次新任务 ID/列表差异或本次提交响应作为证据。 */
export function assessGenerationSubmission(
  command: LankunCommand,
  result: JsonRecord,
): SubmissionAssessment {
  const evidence = asRecord(result.submission_evidence);
  const diff = asRecord(result.task_list_diff);
  const submitted = result.submitted;
  const explicit = explicitGenerationOutcome(result);
  const status = (text(result.status) || text(result.generation_status)).toLowerCase();
  const rawError = result.error;
  const hasError = (typeof rawError === 'string' && rawError.trim().length > 0) ||
    (isRecordForSafety(rawError) && Object.keys(rawError).length > 0);
  const adverse = submitted === false || result.uncertain === true ||
    result.result_unknown === true || result.submission_unknown === true ||
    result.ok === false || hasError ||
    (explicit !== undefined && explicit !== 'succeeded') ||
    ['failed', 'error', 'unknown', 'submission_unknown', 'result_unknown', 'uncertain']
      .includes(status);

  const taskIds = new Set<string>();
  const newTaskIds = new Set<string>();
  const addTaskId = (value: unknown, isNew = false) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const id = value.trim();
    taskIds.add(id);
    if (isNew) newTaskIds.add(id);
  };
  for (const key of [
    'external_generation_task_id', 'generation_task_id', 'task_id', 'new_task_id',
    'new_external_generation_task_id',
  ]) {
    addTaskId(result[key], key.startsWith('new_'));
  }
  for (const key of ['external_generation_task_id', 'generation_task_id', 'task_id', 'new_task_id']) {
    addTaskId(evidence[key], key.startsWith('new_'));
  }
  for (const key of ['new_task_ids', 'added_task_ids']) {
    for (const source of [result[key], evidence[key], diff[key]]) {
      if (Array.isArray(source)) {
        for (const id of source) addTaskId(id, true);
      }
    }
  }

  const explicitNew = result.new_task === true || result.task_id_is_new === true ||
    result.is_new_task === true || evidence.new_task === true ||
    evidence.task_id_is_new === true || evidence.is_new_task === true;
  const explicitNewFalse = result.new_task === false || result.task_id_is_new === false ||
    result.is_new_task === false || evidence.new_task === false ||
    evidence.task_id_is_new === false || evidence.is_new_task === false;
  const source = text(evidence.source || result.source).toLowerCase();
  const responseReceipt = source === 'submission_response' &&
    (evidence.accepted === true || result.accepted === true);
  const hasNewEvidenceClaim = explicitNew || responseReceipt || newTaskIds.size > 0;

  if (submitted !== true) {
    return {
      confirmed: false,
      // 明确 submitted=false 且没有矛盾 ID 时，可按提交前失败处理；缺失或类型异常才保留悬念。
      possibleUnknown: submitted === false
        ? taskIds.size > 0 || hasNewEvidenceClaim
        : submitted !== undefined || taskIds.size > 0 || hasNewEvidenceClaim,
      reason: 'submitted_not_explicit_true',
    };
  }
  if (adverse || explicitNewFalse) {
    return { confirmed: false, possibleUnknown: true, reason: 'submission_result_conflict' };
  }
  if (taskIds.size === 0) {
    if (result.platform_accepted === true && result.task_id_missing === true &&
      result.history_match_allowed === true) {
      return { confirmed: true, possibleUnknown: false, reason: 'accepted_without_task_id' };
    }
    return { confirmed: false, possibleUnknown: true, reason: 'missing_new_task_id' };
  }
  if (taskIds.size > 1 || newTaskIds.size > 1) {
    return { confirmed: false, possibleUnknown: true, reason: 'conflicting_task_ids' };
  }
  const taskId = [...taskIds][0]!;
  if (newTaskIds.size === 1 && !newTaskIds.has(taskId)) {
    return { confirmed: false, possibleUnknown: true, reason: 'conflicting_new_task_id' };
  }
  const expectedTaskId = expectedGenerationTaskId(command);
  if (expectedTaskId && expectedTaskId !== taskId) {
    return {
      confirmed: false,
      possibleUnknown: true,
      reason: 'external_task_id_mismatch',
      taskId,
    };
  }
  const expectedExecuteId = command.generation.externalGenerationExecuteId.trim();
  const actualExecuteId = text(result.external_generation_execute_id) ||
    text(evidence.external_generation_execute_id);
  if (expectedExecuteId && actualExecuteId && expectedExecuteId !== actualExecuteId) {
    return { confirmed: false, possibleUnknown: true, reason: 'execute_id_mismatch', taskId };
  }

  const diffReceipt = newTaskIds.size === 1;
  // accepted/submission_response 只能说明接口可能受理，不能证明 taskId 是本次新创建；
  // 确认成功必须依赖显式 new_task 标记或本次新增 ID 列表。
  if (!explicitNew && !diffReceipt) {
    return { confirmed: false, possibleUnknown: true, reason: 'missing_new_task_evidence', taskId };
  }
  return { confirmed: true, possibleUnknown: false, taskId, reason: 'confirmed_new_task' };
}

/** 回查/下载结果若携带任务 ID，必须与云端期望一致；不把旧卡片或其他任务当作目标。 */
export function generationTaskIdentityError(
  command: LankunCommand,
  result: JsonRecord,
): 'conflicting_task_ids' | 'external_task_id_mismatch' | 'external_task_id_missing' | '' {
  const expected = expectedGenerationTaskId(command);
  const historyMatchAllowed = allowsGenerationHistoryMatch(command);
  if (!expected && !historyMatchAllowed) return 'external_task_id_missing';
  const evidence = asRecord(result.submission_evidence);
  const ids = new Set<string>();
  for (const value of [
    result.external_generation_task_id,
    result.generation_task_id,
    result.task_id,
    evidence.external_generation_task_id,
    evidence.generation_task_id,
    evidence.task_id,
  ]) {
    if (typeof value === 'string' && value.trim()) ids.add(value.trim());
  }
  if (ids.size > 1) return 'conflicting_task_ids';
  const actual = [...ids][0];
  return expected && actual && actual !== expected ? 'external_task_id_mismatch' : '';
}

export function generationSubmissionGraphErrors(graph: RpaGraph): string[] {
  const errors: string[] = [];
  const submitIds = Object.values(graph.nodes)
    .filter((node) => node.id === 'submit_generation' || node.id.includes('submit_generation'))
    .map((node) => node.id);
  if (submitIds.length === 0) return ['缺少 submit_generation 节点'];
  const guardIds = Object.values(graph.nodes).filter((node) => {
    if (node.kind !== 'http') return false;
    const url = text(node.params.url);
    return url.includes('lankun_final_guard_url') || url.includes('/final-click') ||
      /submission_intent|generation_intent/i.test(node.id);
  }).map((node) => node.id);

  const restricted = new Set<string>();
  const pending = [...new Set([...submitIds, ...guardIds])];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (restricted.has(id)) continue;
    restricted.add(id);
    const node = graph.nodes[id];
    if (node) pending.push(...referencesForSafety(node));
  }
  for (const id of restricted) {
    const node = graph.nodes[id];
    if (!node) continue;
    if (node.onError === 'retry' || node.onError === 'continue') {
      errors.push(`${id} 禁止 ${node.onError}`);
    }
    if (node.retries !== undefined && node.retries > 0) {
      errors.push(`${id} 禁止 retries=${node.retries}`);
    }
  }
  return errors;
}

function referencesForSafety(node: RpaGraph['nodes'][string]): string[] {
  return [
    node.next,
    node.elseNext,
    node.kind === 'loop' && typeof node.params.body === 'string'
      ? node.params.body : undefined,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
}

function isRecordForSafety(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RunInterpretation {
  published: boolean;
  awaitingConfirmation: boolean;
  evaluation: JsonRecord;
  publish: JsonRecord;
  artifacts: LankunRunView['artifacts'];
  prePublishScreenshot: string;
  postPublishScreenshot: string;
  outputsArtifact: string;
}

export function interpretRun(
  run: LankunRunView,
  plan: JsonRecord,
  runId: string,
): RunInterpretation {
  const outputs = run.outputs;
  const publish = parsePublishResult(outputs.publish_result);
  const artifacts = run.artifacts;
  const evaluation = evaluateOutputs(outputs, plan, artifacts);

  if (run.status !== 'succeeded') {
    const failureNode = run.failure?.nodeId ?? '';
    if (FINAL_NODES.has(failureNode) || publish.clicked === true) {
      throw new ExecutionFailure(
        'result_unknown',
        '最终发布阶段中断，无法确认视频是否已发出；请先核对 TikTok，禁止直接重发',
        'PUBLISH_OUTCOME_UNKNOWN',
        { run_id: runId, status: run.status, failure: run.failure, publish, artifacts },
      );
    }
    throw new ExecutionFailure(
      'needs_attention',
      `JUNJIE RPA ${run.status}: ${run.error || run.failure?.errorCode || '未知错误'}`,
      'rpa_run_failed',
      {
        run_id: runId,
        status: run.status,
        failure: run.failure,
        publish_clicked: false,
        artifacts,
      },
    );
  }

  if (evaluation.ok !== true) {
    throw new ExecutionFailure(
      'needs_attention',
      '发布前检查未通过，需要人工核对页面后再继续',
      'dry_run_checks_failed',
      { run_id: runId, evaluation, publish_clicked: false, artifacts },
    );
  }

  const dryRun = plan.dry_run !== false;
  if (dryRun) {
    return {
      published: false,
      awaitingConfirmation: true,
      evaluation,
      publish,
      artifacts,
      ...artifactPaths(artifacts),
    };
  }

  if (publish.posted === true) {
    return {
      published: true,
      awaitingConfirmation: false,
      evaluation,
      publish,
      artifacts,
      ...artifactPaths(artifacts),
    };
  }

  if (publish.uncertain === true || publish.clicked === true ||
    Object.keys(publish).length === 0) {
    throw new ExecutionFailure(
      'result_unknown',
      '最终发布已点击或发布结果无法确认；请先核对 TikTok，禁止直接重发',
      'PUBLISH_OUTCOME_UNKNOWN',
      { run_id: runId, publish, artifacts },
    );
  }

  throw new ExecutionFailure(
    'needs_attention',
    '脚本未确认点击最终发布按钮，任务仍停在发布前，可修正后安全重试',
    'publish_not_clicked',
    { run_id: runId, publish_clicked: false, publish, artifacts },
  );
}

function verifySnapshotHash(command: LankunCommand, intentDetails: JsonRecord): void {
  const workflow = command.workflow;
  const expected = text(workflow.workflow_sha256) || text(workflow.sha256) ||
    command.workflowSha256;
  if (!expected) {
    throw new ExecutionFailure(
      'needs_attention',
      '云端 workflow 缺少快照哈希，已在启动前停止',
      'workflow_hash_missing',
      intentDetails,
    );
  }
  const canonical = canonicalJson({
    adapter_id: workflow.adapter_id || command.executionPlan.adapter_id,
    adapter_version: workflow.adapter_version || command.executionPlan.adapter_version,
    graph: workflow.graph,
  });
  const actual = createHash('sha256').update(canonical).digest('hex');
  if (actual !== expected) {
    throw new ExecutionFailure(
      'needs_attention',
      '云端 workflow 快照哈希校验失败，已在启动前停止',
      'workflow_hash_mismatch',
      intentDetails,
    );
  }
  const expectedPlan = text(workflow.plan_sha256);
  if (expectedPlan) {
    const actualPlan = createHash('sha256')
      .update(canonicalJson(command.executionPlan))
      .digest('hex');
    if (actualPlan !== expectedPlan) {
      throw new ExecutionFailure(
        'needs_attention',
        '云端执行计划快照哈希校验失败，已在启动前停止',
        'plan_hash_mismatch',
        intentDetails,
      );
    }
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function parsePublishResult(raw: unknown): JsonRecord {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return asRecord(parsed);
    } catch {
      return { uncertain: true, reason: 'INVALID_PUBLISH_RESULT_JSON' };
    }
  }
  return asRecord(raw);
}

export function parseGenerationResult(raw: unknown): JsonRecord {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return asRecord(parsed);
    } catch {
      return { uncertain: true, reason: 'INVALID_GENERATION_RESULT_JSON' };
    }
  }
  return asRecord(raw);
}

export function explicitGenerationOutcome(result: JsonRecord): GenerationOutcome | undefined {
  const explicit = text(result.outcome) || text(result.complete_outcome);
  if (['retry', 'needs_attention', 'result_unknown', 'succeeded'].includes(explicit)) {
    return explicit as GenerationOutcome;
  }
  if (result.result_unknown === true || result.submission_unknown === true ||
    result.uncertain === true) return 'result_unknown';
  if (result.needs_attention === true) return 'needs_attention';
  if (result.retry === true || result.retryable === true) return 'retry';

  const status = (text(result.status) || text(result.generation_status)).toLowerCase();
  if (['unknown', 'submission_unknown', 'result_unknown', 'uncertain'].includes(status)) {
    return 'result_unknown';
  }
  if (['failed', 'error', 'needs_attention', 'attention_required', 'blocked'].includes(status)) {
    return 'needs_attention';
  }
  if (['retry', 'retrying', 'retry_wait'].includes(status)) return 'retry';
  return undefined;
}

/** 失败节点是否已到达提交意图 guard，或位于提交节点之后。 */
export function failureAfterGenerationGuard(graph: RpaGraph, failureNodeId: string): boolean {
  if (!failureNodeId) return false;
  if (failureNodeId === 'submit_generation' || failureNodeId.includes('submit_generation')) {
    return true;
  }
  const guardIds = Object.values(graph.nodes).filter((node) => {
    if (node.kind !== 'http') return false;
    const url = text(node.params.url);
    return url.includes('lankun_final_guard_url') ||
      url.includes('/final-click') ||
      /submission_intent|generation_intent/i.test(node.id);
  }).map((node) => node.id);
  if (guardIds.includes(failureNodeId)) return true;

  const pending = [...guardIds];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === failureNodeId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = graph.nodes[id];
    if (!node) continue;
    if (typeof node.next === 'string') pending.push(node.next);
    if (typeof node.elseNext === 'string') pending.push(node.elseNext);
    if (node.kind === 'loop' && typeof node.params.body === 'string') {
      pending.push(node.params.body);
    }
  }
  return false;
}

function evaluateOutputs(
  outputs: Record<string, string | null>,
  plan: JsonRecord,
  artifacts: LankunRunView['artifacts'],
): JsonRecord {
  const afterUpload = outputs.page_after_upload ?? '';
  const prePublish = outputs.pre_publish_body ?? '';
  const combined = `${afterUpload}\n${prePublish}`;
  const uploadFailed = [
    '上传失败', '上传出错', '视频上传失败', 'Upload failed', 'Video upload failed',
  ].some((token) => afterUpload.includes(token));
  const checks: Array<{ name: string; passed: boolean; message: string }> = [
    { name: 'upload_not_failed', passed: !uploadFailed, message: '页面不能出现上传失败' },
  ];

  const translation = asRecord(plan.translation);
  const translationWanted = translation.enabled === true;
  const probe = (outputs.auto_translate_available ?? '').trim();
  const translationVisible = ['按地区自动翻译', 'Auto-translate by region', '原始视频语言']
    .some((token) => combined.includes(token));
  if (!translationWanted) {
    checks.push({
      name: 'auto_translation_not_required',
      passed: true,
      message: '该地区不支持或未启用网页自动翻译，已按计划跳过',
    });
  } else if (probe === 'available') {
    checks.push({
      name: 'auto_translation_panel_visible',
      passed: translationVisible,
      message: '已启用自动翻译，发布前必须看到自动翻译区域',
    });
  } else {
    checks.push({
      name: 'auto_translation_skipped',
      passed: true,
      message: '页面未提供自动翻译面板，已跳过并继续',
    });
  }

  const targets = Array.isArray(plan.targets) ? plan.targets : [];
  const primary = targets.map(asRecord).find((target) => target.selected !== false);
  const productId = text(primary?.product_id);
  const artifactUris = artifacts.map((item) => item.uri);
  const productBindingEvidence = artifactUris.some(
    (uri) => uri.includes('product_binding') || uri.includes('pre_publish'),
  );
  const productVisible = !productId || combined.includes(productId) || productBindingEvidence;
  checks.push({
    name: 'primary_product_visible',
    passed: productVisible,
    message: `页面必须能核对商品 ID ${productId} 或保留商品绑定截图`,
  });

  const evidenceCaptured = artifacts.length > 0 || Object.keys(outputs).some(
    (key) => key.endsWith('page_loaded') || key.endsWith('after_upload') ||
      key.endsWith('pre_publish') || key.endsWith('product_binding'),
  );
  checks.push({
    name: 'evidence_captured',
    passed: evidenceCaptured,
    message: '必须保存发布前证据截图',
  });
  const ok = checks.every((check) => check.passed);
  return { ok, status: ok ? 'passed' : 'needs_attention', checks };
}

function artifactPaths(artifacts: LankunRunView['artifacts']) {
  const screenshots = artifacts.filter((item) => item.kind === 'screenshot').map((item) => item.uri);
  return {
    prePublishScreenshot: screenshots.find((uri) => uri.includes('pre_publish')) ?? '',
    postPublishScreenshot: screenshots.find((uri) => uri.includes('post_publish')) ?? '',
    outputsArtifact: artifacts.find((item) => item.kind === 'json')?.uri ?? '',
  };
}
