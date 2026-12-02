import { useEffect, useState } from 'react';
import { api } from '../api';
import { copy, v3Link } from '../copy';
import type { DutyView, Overview } from '../types';
import { Button, Chip, Dialog, ListShell, Section, Time } from '../ui';

const stateLabel: Record<DutyView['state'], string> = {
  draft: '草稿', trial: '试运行', enabled: '启用中', paused: '已暂停', auto_paused: '连续失败已自动暂停', disabled: '已停用',
};
const stateTone = (state: DutyView['state']): 'muted' | 'run' | 'ok' | 'warn' | 'err' => {
  if (state === 'enabled') return 'ok';
  if (state === 'auto_paused') return 'err';
  if (state === 'paused' || state === 'trial') return 'warn';
  return 'muted';
};
const kindLabel: Record<DutyView['kind'], string> = { schedule: '定时', gitlab_event: '事件', api: '接口', alert: '告警' };

function triggerText(duty: DutyView): string {
  if (duty.spec.kind === 'schedule') return `${duty.spec.cron ?? ''} · ${duty.spec.timeZone === 'UTC' ? 'UTC' : '上海时间'}`;
  if (duty.spec.kind === 'gitlab_event') return `事件：${duty.spec.provider === 'github' ? 'GitHub ' : ''}${duty.spec.event ?? ''}`;
  if (duty.spec.kind === 'alert') return '告警入站地址';
  return '带令牌的入站地址';
}

/** 值守页（S2，FR-7.5）：职责总表、新建/编辑与启停；连续失败自动暂停由平台写原因。 */
export function DutiesPage({ overview, notify }: { overview?: Overview | null; notify: (message: string) => void }) {
  const [duties, setDuties] = useState<DutyView[] | null>(null);
  const [state, setState] = useState<'loading' | 'failed' | 'empty' | 'ready'>('loading');
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<DutyView | 'new' | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    api.duties().then((value) => {
      if (cancelled) return;
      setDuties(value.duties);
      setState(value.duties.length ? 'ready' : 'empty');
      setError(undefined);
    }).catch((readError) => {
      if (cancelled) return;
      setDuties(null);
      setError(readError instanceof Error ? readError.message : '请求失败');
      setState('failed');
    });
    return () => { cancelled = true; };
  }, [revision]);

  const toggle = async (duty: DutyView) => {
    setBusy(duty.id);
    try {
      const event = duty.state === 'enabled' ? 'pause' : duty.state === 'paused' || duty.state === 'auto_paused' ? 'resume' : 'enable';
      await api.setTriggerState(duty.id, { expectedVersion: duty.version, event,
        ...(event === 'enable' && ((duty.mode === 'act' && duty.workKind === 'code') || duty.workKind === 'release') ? { acknowledgeCodingAutonomy: true as const } : {}) });
      notify(event === 'pause' ? '已暂停职责' : '已启用职责');
      refresh();
    } catch (toggleError) { notify(toggleError instanceof Error ? toggleError.message : '操作失败'); }
    finally { setBusy(null); }
  };

  return (
    <div className="v3-page">
      <header className="v3-page-head">
        <h1>值守</h1>
        <span className="v3-muted v3-grow">职责总表</span>
        <Button kind="primary" testId="duty-new-open" onClick={() => setEditing('new')}>+ 新建职责</Button>
      </header>
      <ListShell state={state} error={error} onRetry={refresh} empty={copy.empty.inbox} testId="duties">
        <div className="v3-stack" data-testid="duties">
          <Section title="职责">
            <ul className="v3-rows">
              {(duties ?? []).map((duty) => (
                <li key={duty.id} className="v3-row" data-testid={`duty-${duty.id}`}>
                  <div className="v3-stack v3-grow">
                    <div className="v3-row v3-gap">
                      <strong className="v3-ellipsis">{duty.name}</strong>
                      <Chip tone={stateTone(duty.state)}>{stateLabel[duty.state]}</Chip>
                      <Chip tone="muted">{kindLabel[duty.kind]}</Chip>
                      {duty.mode === 'propose' ? <Chip tone="muted">只提议</Chip> : <Chip tone="muted">直接做</Chip>}
                    </div>
                    <div className="v3-row v3-gap v3-tiny">
                      <span>员工：{duty.employeeName ?? duty.employeeId}</span>
                      <span>范围：{duty.projectName ?? duty.projectId}</span>
                      <span>触发：{triggerText(duty)}</span>
                    </div>
                    <div className="v3-row v3-gap v3-tiny">
                      <span>今日 {duty.todayCount}/{duty.dailyLimit}</span>
                      <span>同时进行上限 {duty.maxConcurrency}</span>
                      <span>连续失败 {duty.consecutiveFailures}/{duty.consecutiveFailureLimit}</span>
                      <span>最近一次：{duty.lastRun ? `${duty.lastRun.outcome} · ` : '没有'}{duty.lastRun && <Time value={duty.lastRun.at} />}</span>
                    </div>
                    {duty.stateReason === 'consecutive_failures' && <p className="v3-tiny">连续失败已自动暂停，恢复前不会触发。</p>}
                  </div>
                  <div className="v3-row v3-gap">
                    {duty.lastRun?.public_number && duty.lastRun.session_id && (
                      <a className="v3-btn v3-btn-ghost" href={v3Link(`/w/${encodeURIComponent(duty.lastRun.session_id)}`)}>最近工作项</a>
                    )}
                    <Button kind="ghost" testId={`duty-edit-${duty.id}`} onClick={() => setEditing(duty)}>编辑</Button>
                    <Button disabled={busy === duty.id || duty.state === 'disabled'} onClick={() => void toggle(duty)} testId={`duty-toggle-${duty.id}`}>
                      {duty.state === 'enabled' ? '暂停' : duty.state === 'paused' || duty.state === 'auto_paused' ? '恢复' : '启用'}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </Section>
          <Section title="说明">
            <p className="v3-tiny">员工暂停、离线或本周主动工作时长达到 60 小时上限时职责不触发；错过的定时不补跑；同一外部事件只创建一个工作项。连续失败 3 次自动暂停，由人恢复。</p>
          </Section>
        </div>
      </ListShell>
      <DutyDialog open={editing !== null} initial={editing === 'new' ? null : editing} overview={overview ?? null} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refresh(); }} notify={notify} />
    </div>
  );
}

function DutyDialog({ open, initial, overview, onClose, onSaved, notify }: {
  open: boolean; initial: DutyView | null; overview: Overview | null; onClose: () => void; onSaved: () => void; notify: (message: string) => void;
}) {
  const employees = overview?.employees ?? [];
  const projects = overview?.projects ?? [];
  const [name, setName] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [kind, setKind] = useState<'schedule' | 'gitlab_event' | 'api' | 'alert'>('schedule');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [event, setEvent] = useState<'mr_opened' | 'issue_assigned' | 'mr_comment' | 'pipeline_failed' | 'issue_labeled'>('mr_opened');
  const [provider, setProvider] = useState<'gitlab' | 'github'>('gitlab');
  const [label, setLabel] = useState('starmate');
  const [workKind, setWorkKind] = useState<'code' | 'review' | 'analysis' | 'release'>('review');
  const [mode, setMode] = useState<'act' | 'propose'>('propose');
  const [goalTemplate, setGoalTemplate] = useState('处理值守事件：{{text}}');
  const [dailyLimit, setDailyLimit] = useState(10);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (initial) {
      setName(initial.name);
      setEmployeeId(initial.employeeId);
      setProjectId(initial.projectId);
      setKind(initial.kind);
      setCron(initial.spec.cron ?? '0 9 * * 1-5');
      setEvent((initial.spec.event as typeof event) ?? 'mr_opened');
      setProvider(initial.spec.provider ?? 'gitlab');
      setLabel(initial.spec.label ?? 'starmate');
      setWorkKind((initial.workKind && initial.workKind !== 'proposal' ? initial.workKind : 'review'));
      setMode(initial.mode);
      setGoalTemplate(initial.goalTemplate ?? '处理值守事件：{{text}}');
      setDailyLimit(initial.dailyLimit);
    } else {
      setName('');
      setEmployeeId(employees[0]?.id ?? '');
      setProjectId(projects[0]?.id ?? '');
      setKind('schedule');
      setMode('propose');
      setWorkKind('review');
      setGoalTemplate('巡检并处理：{{text}}');
      setDailyLimit(10);
    }
  }, [open, initial, employees, projects]);

  const buildSpec = () => {
    if (kind === 'schedule') return { kind: 'schedule', cron: cron.trim(), timeZone: 'Asia/Shanghai' };
    if (kind === 'gitlab_event') {
      return { kind: 'gitlab_event', provider, event, ...(event === 'issue_labeled' ? { label: label.trim() || 'starmate' } : {}) };
    }
    return { kind };
  };

  const submit = async () => {
    if (busy || !name.trim() || !goalTemplate.trim()) return;
    setBusy(true);
    try {
      const spec = buildSpec();
      if (initial) {
        await api.updateTrigger(initial.id, {
          expectedVersion: initial.version,
          name: name.trim(),
          spec,
          workKind,
          mode,
          goalTemplate: goalTemplate.trim(),
          dailyLimit: Number(dailyLimit) || 10,
        });
        notify('职责已更新');
      } else {
        await api.createTrigger({
          requestId: crypto.randomUUID(),
          name: name.trim(),
          spec,
          taskKind: workKind === 'code' ? 'coding' : 'review',
          workKind,
          mode,
          duty: true,
          employeeId: employeeId || employees[0]?.id || 'emp_1',
          projectId: projectId || projects[0]?.id || 'prj_demo',
          goalTemplate: goalTemplate.trim(),
          runnerPref: 'auto',
          budget: { maxWallMs: 4 * 60 * 60 * 1000, maxModelCostMilli: 0, maxRetries: 3 },
          dailyLimit: Number(dailyLimit) || 10,
          maxConcurrency: 2,
          consecutiveFailureLimit: 3,
        });
        notify('已新建值守职责');
      }
      onSaved();
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存职责失败');
    } finally { setBusy(false); }
  };

  return (
    <Dialog open={open} title={initial ? '编辑值守职责' : '新建值守职责'} onClose={onClose} testId="duty-dialog">
      <div className="v3-form">
        <label>职责名称<input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></label>
        {!initial && (
          <>
            <label>负责员工<select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
              {employees.map((emp) => <option key={emp.id} value={emp.id}>{emp.name}</option>)}
            </select></label>
            <label>所属项目<select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              {projects.map((prj) => <option key={prj.id} value={prj.id}>{prj.name}</option>)}
            </select></label>
          </>
        )}
        <label>触发类型<select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="schedule">定时（Cron）</option><option value="gitlab_event">代码托管事件（GitLab / GitHub）</option><option value="alert">告警入站</option><option value="api">API 入站</option>
        </select></label>
        {kind === 'schedule' && <label>Cron 表达式（上海时间）<input value={cron} placeholder="0 9 * * 1-5" onChange={(e) => setCron(e.target.value)} /></label>}
        {kind === 'gitlab_event' && (
          <>
            <label>事件平台<select value={provider} onChange={(e) => setProvider(e.target.value as typeof provider)}><option value="gitlab">GitLab</option><option value="github">GitHub</option></select></label>
            <label>事件类型<select value={event} onChange={(e) => setEvent(e.target.value as typeof event)}>
              <option value="mr_opened">MR / PR 创建</option><option value="issue_assigned">Issue 指派给该员工</option><option value="mr_comment">MR / PR 评论</option><option value="pipeline_failed">流水线失败</option><option value="issue_labeled">Issue 打标签</option>
            </select></label>
            {event === 'issue_labeled' && <label>标签名<input value={label} onChange={(e) => setLabel(e.target.value)} /></label>}
          </>
        )}
        <label>执行模式<select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
          <option value="propose">只提议（等人确认后才开工）</option><option value="act">直接执行</option>
        </select></label>
        <label>工作类型<select value={workKind} onChange={(e) => setWorkKind(e.target.value as typeof workKind)}>
          <option value="review">代码评审</option><option value="analysis">运行分析</option><option value="code">编码修复</option><option value="release">非生产发布</option>
        </select></label>
        <label>每日触发上限<input type="number" min={1} max={50} value={dailyLimit} onChange={(e) => setDailyLimit(Number(e.target.value))} /></label>
        <label>目标模板（支持 &#123;&#123;text&#125;&#125;）<textarea rows={2} value={goalTemplate} onChange={(e) => setGoalTemplate(e.target.value)} /></label>
        <div className="v3-dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={busy || !name.trim() || !goalTemplate.trim()} onClick={() => void submit()} testId="duty-dialog-submit">保存</Button>
        </div>
      </div>
    </Dialog>
  );
}
