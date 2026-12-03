import { useEffect, useState } from 'react';
import { api } from '../api';
import { DutyTable } from './DutyTable';
import type { DutyView, Overview } from '../types';
import { Button, Dialog } from '../ui';

/** 值守页（S2，FR-7.5）：职责总表、新建/编辑与启停；连续失败自动暂停由平台写原因。 */
export function DutiesPage({ overview, notify }: { overview?: Overview | null; notify: (message: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<DutyView | 'new' | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);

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
      <DutyTable revision={revision} busy={busy} onEdit={setEditing} onToggle={toggle} />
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
