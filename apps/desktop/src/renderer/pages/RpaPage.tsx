import { useCallback, useEffect, useState } from 'react';
import type { RpaRun, RpaSchedule, RpaWorkflow } from '@shadowedge/core';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { createWorkflowDraft, WorkflowEditor } from '../components/WorkflowEditor.js';
import { toastError, useStore } from '../store.js';

const STATUS_LABEL: Record<RpaRun['status'], string> = {
  queued: '等待中', running: '运行中', succeeded: '成功', failed: '失败', cancelled: '已取消',
};

export function RpaPage() {
  const profiles = useStore((state) => state.profiles);
  const runs = useStore((state) => state.rpaRuns);
  const setRpaRuns = useStore((state) => state.setRpaRuns);
  const [workflows, setWorkflows] = useState<RpaWorkflow[]>([]);
  const [draft, setDraft] = useState<RpaWorkflow>(() => createWorkflowDraft());
  const [selectedProfiles, setSelectedProfiles] = useState<Set<string>>(new Set());
  const [inputsText, setInputsText] = useState('{\n  "name": "Ada"\n}');
  const [progress, setProgress] = useState<Record<string, { step: string; percent: number }>>({});
  const [submitting, setSubmitting] = useState(false);
  const [recordProfileId, setRecordProfileId] = useState('');
  const [recordStartUrl, setRecordStartUrl] = useState('https://example.com');
  const [recording, setRecording] = useState(false);
  const [recordingBusy, setRecordingBusy] = useState(false);
  const [schedules, setSchedules] = useState<RpaSchedule[]>([]);
  const [scheduleProfileIds, setScheduleProfileIds] = useState<string[]>([]);
  const [scheduleInterval, setScheduleInterval] = useState(5);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  const currentSchedule = schedules.find((schedule) => schedule.workflowId === draft.id);
  const persisted = workflows.some((workflow) => workflow.id === draft.id);

  const refreshRuns = useCallback(async () => {
    setRpaRuns(await window.shadowedge.api['rpa:listRuns']({ limit: 100 }));
  }, [setRpaRuns]);
  const refreshWorkflows = useCallback(async () => {
    setWorkflows(await window.shadowedge.api['rpa:list'](undefined));
  }, []);
  const refreshSchedules = useCallback(async () => {
    setSchedules(await window.shadowedge.api['rpa:listSchedules'](undefined));
  }, []);

  useEffect(() => {
    void refreshWorkflows().catch((error: unknown) => toastError(error, { source: 'rpa' }));
    void refreshRuns().catch((error: unknown) => toastError(error, { source: 'rpa' }));
    void refreshSchedules().catch((error: unknown) => toastError(error, { source: 'rpa' }));
    return window.shadowedge.on['rpa:progress']((event) => {
      setProgress((current) => ({
        ...current,
        [event.runId]: { step: event.step, percent: event.percent },
      }));
    });
  }, [refreshRuns, refreshWorkflows, refreshSchedules]);

  useEffect(() => {
    setScheduleProfileIds(currentSchedule?.profileIds ?? []);
    setScheduleInterval(currentSchedule?.intervalMinutes ?? 5);
  }, [draft.id, schedules]);

  const runningProfiles = profiles.filter((profile) => profile.status === 'running');
  useEffect(() => {
    if (recording && !runningProfiles.some((profile) => profile.id === recordProfileId)) {
      setRecording(false);
    }
  }, [recording, recordProfileId, runningProfiles]);
  const runnableProfileIds = runningProfiles
    .filter((profile) => selectedProfiles.has(profile.id))
    .map((profile) => profile.id);
  const run = async () => {
    if (runnableProfileIds.length === 0) return;
    let inputs: unknown;
    try {
      inputs = inputsText.trim() ? JSON.parse(inputsText) : {};
      if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) {
        throw new Error('输入参数必须是 JSON 对象');
      }
    } catch (error) {
      toastError(error, { source: 'rpa' });
      return;
    }
    setSubmitting(true);
    try {
      const createdRuns = await window.shadowedge.api['rpa:run']({
        workflowId: draft.id,
        profileIds: runnableProfileIds,
        inputs,
      });
      useStore.getState().mergeRpaRuns(createdRuns);
      await refreshRuns();
      useStore.getState().toast('info', 'RPA 运行已提交', { source: 'rpa' });
    } catch (error) {
      toastError(error, { source: 'rpa' });
    } finally {
      setSubmitting(false);
    }
  };

  const startRecording = async () => {
    if (!recordProfileId || !recordStartUrl.trim()) return;
    setRecordingBusy(true);
    try {
      await window.shadowedge.api['rpa:startRecording']({
        profileId: recordProfileId,
        startUrl: recordStartUrl.trim(),
      });
      setRecording(true);
      useStore.getState().toast('info', '录制已开始，请在目标 Chromium 环境中操作，完成后返回这里停止', { source: 'rpa' });
    } catch (error) {
      toastError(error, { source: 'rpa' });
    } finally {
      setRecordingBusy(false);
    }
  };

  const stopRecording = async () => {
    setRecordingBusy(true);
    try {
      const result = await window.shadowedge.api['rpa:stopRecording'](recordProfileId);
      const recordedDraft = createWorkflowDraft();
      setDraft({
        ...recordedDraft,
        name: `录制工作流 ${new Date().toLocaleString('zh-CN')}`,
        graph: result.graph,
      });
      setRecording(false);
      const omitted = result.ignoredPasswordFields + result.droppedActions;
      useStore.getState().toast(
        'info',
        omitted > 0 ? `录制已生成；跳过 ${result.ignoredPasswordFields} 个密码字段、${result.droppedActions} 个超限操作` : '录制已生成，可编辑、保存并回放',
      );
    } catch (error) {
      toastError(error, { source: 'rpa' });
    } finally {
      setRecordingBusy(false);
    }
  };

  const saveSchedule = async (enabled: boolean) => {
    setScheduleBusy(true);
    try {
      let inputs: Record<string, unknown> | undefined;
      if (enabled && inputsText.trim()) {
        const parsed: unknown = JSON.parse(inputsText);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('输入参数必须是 JSON 对象');
        }
        inputs = parsed as Record<string, unknown>;
      }
      await window.shadowedge.api['rpa:setSchedule']({
        workflowId: draft.id,
        profileIds: enabled ? scheduleProfileIds : (currentSchedule?.profileIds ?? scheduleProfileIds),
        intervalMinutes: scheduleInterval,
        enabled,
        inputs,
      });
      await refreshSchedules();
      useStore.getState().toast('info', enabled ? '定时任务已启用' : '定时任务已停用', { source: 'rpa' });
    } catch (error) {
      toastError(error, { source: 'rpa' });
    } finally {
      setScheduleBusy(false);
    }
  };

  return (
    <div className="content-container">
      <PageHeader eyebrow="AUTOMATION STUDIO" title="自动化工作流"
        description="通过录制或可视化编排创建自动化任务，并在多个隔离环境中安全运行。"
        actions={<button type="button" className="button primary" onClick={() => setDraft(createWorkflowDraft())}><Icon name="plus" size={15} />新建工作流</button>} />

      <section className="surface-card recording-card">
        <div className="recording-icon"><Icon name="activity" size={19} /></div>
        <div className="recording-content"><div className="section-heading"><div><h3 className="section-title">录制当前标签页</h3><p className="section-description">记录导航、点击和文本输入，密码字段不会进入工作流</p></div>{recording && <span className="status-pill danger"><span className="status-dot" />正在录制</span>}</div>
          <div className="recording-form">
            <select className="select" aria-label="录制环境" value={recordProfileId} disabled={recording || recordingBusy} onChange={(event) => setRecordProfileId(event.target.value)}><option value="">选择运行中环境</option>{runningProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select>
            <input className="input" aria-label="录制起始 URL" value={recordStartUrl} disabled={recording || recordingBusy} onChange={(event) => setRecordStartUrl(event.target.value)} />
            <button type="button" className={`button ${recording ? 'danger' : 'primary'}`} disabled={recordingBusy || !recordProfileId || !recordStartUrl.trim()} onClick={() => void (recording ? stopRecording() : startRecording())}>{recordingBusy ? '处理中…' : recording ? '停止并生成工作流' : '开始录制'}</button>
          </div>
        </div>
      </section>

      <div className="rpa-workspace">
        <aside className="surface-card workflow-sidebar">
          <div className="section-heading"><div><h3 className="section-title">我的工作流</h3><p className="section-description">已保存 {workflows.length} 个</p></div><Icon name="workflow" size={17} /></div>
          {workflows.length === 0 ? <div className="workflow-empty"><Icon name="workflow" size={22} /><p>保存后可在这里快速切换</p></div> : <div className="workflow-list">{workflows.map((workflow) => (
            <button key={workflow.id} type="button" className={draft.id === workflow.id ? 'active' : ''} onClick={() => setDraft(workflow)}><span className="workflow-list-icon"><Icon name="workflow" size={14} /></span><span><strong>{workflow.name}</strong><small>版本 {workflow.version}</small></span><Icon name="chevron" size={12} /></button>
          ))}</div>}
        </aside>
        <WorkflowEditor workflow={draft} persisted={persisted}
          onDirtyChange={setDraftDirty}
          onSaved={async (saved) => { setDraft(saved); await refreshWorkflows(); }}
          onDeleted={async () => { setDraft(createWorkflowDraft()); await refreshWorkflows(); await refreshSchedules(); }} />
      </div>

      <div className={`automation-bottom-grid${persisted ? '' : ' single'}`}>
        <section className="surface-card run-card">
          <div className="section-heading"><div><h3 className="section-title">运行当前工作流</h3><p className="section-description">选择已启动的环境并配置输入参数</p></div><Icon name="play" size={17} /></div>
          <div className="field"><span>运行环境</span>{runningProfiles.length === 0 ? <div className="inline-notice"><Icon name="alert" size={14} />请先在环境管理中启动至少一个环境。</div> : <div className="profile-checks">{runningProfiles.map((profile) => (
            <label key={profile.id} className={selectedProfiles.has(profile.id) ? 'selected' : ''}><input aria-label={`运行环境 ${profile.name}`} type="checkbox" checked={selectedProfiles.has(profile.id)} onChange={() => setSelectedProfiles((current) => { const next = new Set(current); if (next.has(profile.id)) next.delete(profile.id); else next.add(profile.id); return next; })} /><span className="online-dot" />{profile.name}</label>
          ))}</div>}</div>
          <label className="field">输入参数（JSON 对象）<textarea className="textarea code-input" value={inputsText} onChange={(event) => setInputsText(event.target.value)} rows={4} /></label>
          <div className="form-footer"><span className="form-hint">{!persisted ? '保存工作流后即可运行' : draftDirty ? '有未保存修改，请先保存再运行' : draft.name.trim() ? draft.name : '请先命名工作流'}</span><button type="button" className="button primary" disabled={submitting || !persisted || draftDirty || runnableProfileIds.length === 0 || !draft.name.trim()} title={!persisted || draftDirty ? '请先保存当前工作流' : undefined} onClick={() => void run()}><Icon name="play" size={12} />{submitting ? '提交中…' : '运行工作流'}</button></div>
        </section>

        {persisted && <section className="surface-card schedule-card">
          <div className="section-heading"><div><h3 className="section-title">定时运行</h3><p className="section-description">按计划自动执行当前工作流</p></div>{currentSchedule?.enabled && <span className="status-pill success">已启用</span>}</div>
          <div className="schedule-fields"><label className="field">定时环境（可多选）<select className="select" multiple aria-label="定时环境" value={scheduleProfileIds} size={Math.min(4, Math.max(2, profiles.length))} onChange={(event) => setScheduleProfileIds(Array.from(event.target.selectedOptions, (option) => option.value))}>{profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>
            <label className="field">间隔（分钟）<input className="input" aria-label="定时间隔" type="number" min={1} max={10080} value={scheduleInterval} onChange={(event) => setScheduleInterval(event.target.valueAsNumber)} /></label></div>
          <p className="section-description schedule-description">输入参数将加密保存。未运行的环境会自动启动，任务结束后仅关闭本次自动启动的环境。</p>
          {currentSchedule?.enabled && <div className="schedule-next">下次运行：{new Date(currentSchedule.nextRunAt).toLocaleString('zh-CN')}</div>}
          {currentSchedule?.lastError && <div className="form-message danger">上次错误：{currentSchedule.lastError}</div>}
          <div className="form-footer"><span /> <div className="inline-actions">{currentSchedule?.enabled && <button type="button" className="button" disabled={scheduleBusy} onClick={() => void saveSchedule(false)}>停用定时</button>}<button type="button" className="button primary" disabled={scheduleBusy || scheduleProfileIds.length === 0 || !Number.isInteger(scheduleInterval)} onClick={() => void saveSchedule(true)}>{currentSchedule?.enabled ? '保存定时设置' : '启用定时'}</button></div></div>
        </section>}
      </div>

      <section className="surface-card run-history">
        <div className="section-heading"><div><h3 className="section-title">最近运行</h3><p className="section-description">查看执行状态、输出与运行产物</p></div><span className="count-badge">{runs.length}</span></div>
        {runs.length === 0 ? <div className="empty-state compact"><div className="empty-icon"><Icon name="activity" size={22} /></div><h3>暂无运行记录</h3><p>运行工作流后，结果会显示在这里。</p></div> : <div className="run-list">{runs.map((item) => {
          const workflow = workflows.find((candidate) => candidate.id === item.workflowId);
          const profile = profiles.find((candidate) => candidate.id === item.profileId);
          const currentProgress = progress[item.id];
          const active = item.status === 'queued' || item.status === 'running';
          return <article key={item.id} className="run-item">
            <div className="run-item-header"><span className="resource-icon"><Icon name="workflow" size={15} /></span><div className="run-item-name"><strong>{workflow?.name ?? item.workflowId}</strong><span>{profile?.name ?? item.profileId}</span></div><span className={`status-pill ${item.status}`}>{STATUS_LABEL[item.status]}</span>{active && <button type="button" className="button small danger" onClick={() => void window.shadowedge.api['rpa:cancel'](item.id).then(refreshRuns).catch(toastError)}>取消运行</button>}</div>
            {active && <div className="run-progress"><progress aria-label={`运行进度 ${item.id}`} max={100} value={currentProgress?.percent ?? 0} /><span>{currentProgress?.percent ?? 0}%</span></div>}
            {item.error && <div className="form-message danger">{item.error}</div>}
            {item.failure && <div className="form-message danger">失败节点：{item.failure.nodeId}（{item.failure.nodeKind}） · 第 {item.failure.attempt} 次尝试{item.failure.pageUrl && ` · ${item.failure.pageUrl}`}</div>}
            {item.outputs && Object.keys(item.outputs).length > 0 && <pre className="output-preview">{JSON.stringify(item.outputs, null, 2)}</pre>}
            {item.artifacts.length > 0 && <div className="inline-actions">{item.artifacts.map((artifact) => { const name = artifact.uri.split(/[\\/]/).pop(); return <button key={artifact.uri} type="button" className="button small" onClick={() => void window.shadowedge.api['rpa:openArtifact']({ runId: item.id, uri: artifact.uri }).catch(toastError)}><Icon name="download" size={12} />打开 {name}</button>; })}</div>}
          </article>;
        })}</div>}
      </section>
    </div>
  );
}
