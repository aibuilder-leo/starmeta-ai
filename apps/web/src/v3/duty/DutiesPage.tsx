import { readyForProject } from '../employee/assignments';
import { useEffect, useRef, useState } from 'react';
import { oidcMode, rdApiUrl } from '../../rd-transport';
import { canAnalyseAlerts } from '@starmeta-ai/contracts/rd/browser';
import { api } from '../api';
import { dutyEventLabels } from '../copy';
import { DutyTable } from './DutyTable';
import type { DutyView, Overview } from '../types';
import { ActionButton, Button, Dialog } from '../ui';

export function changeDutyState(duty: DutyView) {
  const event = duty.state === 'enabled' ? 'pause' : duty.state === 'paused' || duty.state === 'auto_paused' ? 'resume' : 'enable';
  // 自动改代码和发布职责在启用或恢复时都要确认：改过配置后服务端会要求重新确认，恢复也一样。
  const work = effectiveWorkKind(duty);
  const needsAck = (duty.mode === 'act' && work === 'code') || work === 'release';
  return api.setTriggerState(duty.id, { expectedVersion: duty.version, event,
    ...(event !== 'pause' && needsAck ? { acknowledgeCodingAutonomy: true as const } : {}) });
}

/** 值守页（S2，FR-7.5）：职责总表、新建/编辑与启停；连续失败自动暂停由平台写原因。 */
export function DutiesPage({ overview, notify }: { overview?: Overview | null; notify: (message: string) => void }) {
  const [editing, setEditing] = useState<DutyView | 'new' | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);

  const toggle = async (duty: DutyView) => {
    await changeDutyState(duty);
    notify(duty.state === 'enabled' ? '已暂停职责' : '已启用职责');
    refresh();
  };

  return (
    <div className="v3-page">
      <header className="v3-page-head">
        <h1>值守</h1>
        <span className="v3-muted v3-grow">职责总表</span>
        {!oidcMode && <Button kind="primary" testId="duty-new-open" onClick={() => setEditing('new')}>+ 新建职责</Button>}
      </header>
      {(!oidcMode || (overview && !overview.preview)) && <DutyTable revision={revision} {...(!oidcMode ? { onEdit: setEditing, onToggle: toggle } : {})} />}
      <DutyDialog open={editing !== null} initial={editing === 'new' ? null : editing} overview={overview ?? null} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); refresh(); }} notify={notify} />
    </div>
  );
}

/** 职责实际生效的工作类型：没有显式类型的旧规则按权限模式推断，编码规则不能被显示成评审。 */
function effectiveWorkKind(duty: Pick<DutyView, 'workKind' | 'taskKind'>): 'code' | 'review' | 'analysis' | 'release' {
  if (duty.workKind && duty.workKind !== 'proposal') return duty.workKind;
  return duty.taskKind === 'coding' ? 'code' : 'review';
}

/** 表单提交的触发配置；也用来判断编辑时触发配置是否改变。 */
function buildSpecFrom({ kind, spec }: { kind: DutyView['kind']; spec: DutyView['spec'] }) {
  if (kind === 'schedule') return { kind: 'schedule', cron: (spec.cron ?? '0 9 * * 1-5').trim(), timeZone: 'Asia/Shanghai' };
  if (kind === 'gitlab_event') {
    const event = spec.event ?? 'mr_opened';
    return { kind: 'gitlab_event', provider: spec.provider ?? 'gitlab', event, ...(event === 'issue_labeled' ? { label: (spec.label ?? '').trim() || 'starmate' } : {}) };
  }
  return { kind };
}

export function DutyDialog({ open, initial, overview, onClose, onSaved, notify }: {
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
  const [issued, setIssued] = useState<{ url: string; token: string; alert: boolean }>();
  // 只提议的旧告警职责：打开后改为直接排查，保存时提示。
  const [legacyAlertMode, setLegacyAlertMode] = useState(false);
  // 编辑中签发令牌：令牌就地显示、表单修改保留；规则版本随之更新，保存时用新版本。
  const [reissued, setReissued] = useState<{ url: string; token: string; version: number }>();
  // 签发请求在途时不能保存或关闭：服务端已换令牌，弹窗关掉后新令牌就再也拿不到了。
  const [issuing, setIssuing] = useState(false);
  // 项目是否登记了监控或日志，决定告警排查员工要具备的能力；读不到时按需要读取系统处理。
  const [withSystems, setWithSystems] = useState(true);
  const alert = kind === 'alert';
  // 工作台定时刷新会重建项目列表；只在打开或切换编辑对象时重置表单，免得填写中的内容被清掉。
  const firstProject = useRef(projects[0]?.id ?? '');
  firstProject.current = projects[0]?.id ?? '';

  useEffect(() => {
    if (!open) return;
    setIssued(undefined);
    setReissued(undefined);
    setLegacyAlertMode(false);
    if (initial) {
      setName(initial.name);
      setEmployeeId(initial.employeeId);
      setProjectId(initial.projectId);
      setKind(initial.kind);
      setCron(initial.spec.cron ?? '0 9 * * 1-5');
      setEvent((initial.spec.event as typeof event) ?? 'mr_opened');
      setProvider(initial.spec.provider ?? 'gitlab');
      setLabel(initial.spec.label ?? 'starmate');
      const alertRule = initial.kind === 'alert';
      setWorkKind(alertRule ? 'analysis' : effectiveWorkKind(initial));
      setMode(alertRule ? 'act' : initial.mode);
      setLegacyAlertMode(alertRule && initial.mode === 'propose');
      setGoalTemplate(initial.goalTemplate ?? '处理值守事件：{{text}}');
      setDailyLimit(initial.dailyLimit);
    } else {
      setName('');
      setEmployeeId('');
      setProjectId(firstProject.current);
      setKind('schedule');
      setMode('propose');
      setWorkKind('review');
      setGoalTemplate('巡检并处理：{{text}}');
      setDailyLimit(10);
    }
  }, [open, initial]);

  const buildSpec = () => buildSpecFrom({ kind, spec: { kind, cron, event, provider, label } });

  // 告警排查要能读取监控和日志：只列出有问题分析能力的员工（服务端创建和启用时还会复查）。
  useEffect(() => {
    if (!open || !alert || !projectId) return;
    let current = true;
    void api.systems(projectId).then(value => { if (current) setWithSystems(value.systems.some(system => system.kind === 'monitor' || system.kind === 'log')); })
      .catch(() => { if (current) setWithSystems(true); });
    return () => { current = false; };
  }, [open, alert, projectId]);
  const issueToken = async () => {
    if (!initial) return;
    setIssuing(true);
    try {
      const rotated = await api.rotateTriggerToken(initial.id, reissued?.version ?? initial.version);
      if (rotated.apiToken) setReissued({ url: rdApiUrl('/api/v1/inbound/' + encodeURIComponent(initial.id)), token: rotated.apiToken, version: rotated.trigger.version });
    } finally { setIssuing(false); }
  };
  // 签发过令牌后规则版本已变，关闭时也刷新列表。
  const close = issuing ? () => undefined : reissued ? onSaved : onClose;
  const eligible = employees.filter(employee => readyForProject(employee, projectId) && (!alert || !employee.skills || canAnalyseAlerts(employee.skills, withSystems)));
  const assignee = eligible.find(employee => employee.id === employeeId) ?? eligible[0];
  const submit = async () => {
    if (!name.trim() || !goalTemplate.trim() || (!initial && !assignee)) return;
    const spec = buildSpec();
    if (initial) {
      // 没有实际修改时不提交：配置更新会暂停已启用的自动改代码职责并要求重新确认。
      const savedWorkKind = effectiveWorkKind(initial);
      const sameSpec = JSON.stringify(spec) === JSON.stringify(buildSpecFrom(initial));
      if (name.trim() === initial.name && sameSpec && workKind === savedWorkKind && mode === initial.mode
        && goalTemplate.trim() === (initial.goalTemplate ?? '').trim() && (Number(dailyLimit) || 10) === initial.dailyLimit) {
        onSaved();
        return;
      }
      await api.updateTrigger(initial.id, {
        expectedVersion: reissued?.version ?? initial.version,
        name: name.trim(),
        spec,
        workKind,
        mode,
        goalTemplate: goalTemplate.trim(),
        dailyLimit: Number(dailyLimit) || 10,
      });
      notify('职责已更新');
    } else {
      const created = await api.createTrigger({
        name: name.trim(),
        spec,
        taskKind: workKind === 'code' ? 'coding' : 'review',
        workKind,
        mode,
        duty: true,
        employeeId: assignee!.id, projectId,
        goalTemplate: goalTemplate.trim(),
        runnerPref: 'auto',
        budget: { maxWallMs: 4 * 60 * 60 * 1000, maxModelCostMilli: 0, maxRetries: 3 },
        dailyLimit: Number(dailyLimit) || 10,
        maxConcurrency: 2,
        consecutiveFailureLimit: 3,
      });
      notify('已新建值守职责');
      if (created.apiToken) {
        setIssued({ url: rdApiUrl('/api/v1/inbound/' + encodeURIComponent(created.trigger.id)), token: created.apiToken, alert: kind === 'alert' });
        return;
      }
    }
    onSaved();
  };

  return (
    <Dialog open={open} title={issued ? '入站地址与令牌' : initial ? '编辑值守职责' : '新建值守职责'} size="md" onClose={issued ? onSaved : close} testId="duty-dialog">
      {issued ? <div className="v3-form" data-testid="duty-issued">
        <p>{issued.alert ? '把告警系统的回调指向下面的地址' : '外部系统用下面的地址调用'}，请求头带上 <code>Authorization: Bearer 令牌</code>，正文写 <code>externalId</code>（同一编号只处理一次）{issued.alert ? '、可选的 systemId（已登记系统）' : ''}和 <code>text</code>。</p>
        <label>入站地址<input readOnly value={issued.url} onFocus={(e) => e.currentTarget.select()} /></label>
        <label>令牌（只显示这一次，请立即保存）<input readOnly value={issued.token} onFocus={(e) => e.currentTarget.select()} /></label>
        <p className="v3-tiny">职责保存为草稿，试运行或启用后才会处理请求。</p>
        <div className="v3-dialog-actions"><Button kind="primary" onClick={onSaved}>我已保存</Button></div>
      </div> : <div className="v3-form">
        <label>职责名称<input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></label>
        {!initial && (
          <>
            <label>负责员工<select value={assignee?.id ?? ''} onChange={(e) => setEmployeeId(e.target.value)}>
              {!assignee && <option value="">{alert ? '暂无具备问题分析能力的员工' : '暂无就绪员工'}</option>}
              {eligible.map((emp) => <option key={emp.id} value={emp.id}>{emp.name}</option>)}
            </select></label>
            <label>所属项目<select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              {projects.map((prj) => <option key={prj.id} value={prj.id}>{prj.name}</option>)}
            </select></label>
          </>
        )}
        <label>触发类型<select value={kind} disabled={Boolean(initial)} onChange={(e) => {
          const next = e.target.value as typeof kind;
          setKind(next);
          // 告警只发起只读排查：直接执行分析，修复另行由人确认。
          if (next === 'alert') { setWorkKind('analysis'); setMode('act'); setGoalTemplate('排查告警并给出根因、证据、相关变更和建议：{{text}}'); }
        }}>
          <option value="schedule">定时（Cron）</option><option value="gitlab_event">代码托管事件（GitLab / GitHub）</option><option value="alert">告警入站</option><option value="api">API 入站</option>
        </select></label>
        {kind === 'schedule' && <label>Cron 表达式（上海时间）<input value={cron} placeholder="0 9 * * 1-5" onChange={(e) => setCron(e.target.value)} /></label>}
        {kind === 'gitlab_event' && (
          <>
            <label>事件平台<select value={provider} onChange={(e) => setProvider(e.target.value as typeof provider)}><option value="gitlab">GitLab</option><option value="github">GitHub</option></select></label>
            <label>事件类型<select value={event} onChange={(e) => setEvent(e.target.value as typeof event)}>
              {Object.entries(dutyEventLabels(provider)).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select></label>
            {event === 'issue_labeled' && <label>标签名<input value={label} onChange={(e) => setLabel(e.target.value)} /></label>}
          </>
        )}
        <label>执行模式<select value={mode} disabled={alert} onChange={(e) => setMode(e.target.value as typeof mode)}>
          {!alert && <option value="propose">只提议（等人确认后才开工）</option>}<option value="act">{alert ? '直接排查（只读）' : '直接执行'}</option>
        </select></label>
        <label>工作类型<select value={workKind} disabled={alert} onChange={(e) => setWorkKind(e.target.value as typeof workKind)}>
          <option value="review">代码评审</option><option value="analysis">运行分析</option>
          {!alert && <><option value="code">编码修复</option><option value="release">非生产发布</option></>}
        </select></label>
        {legacyAlertMode && <p className="v3-tiny" role="status">告警职责不再支持只提议，保存后改为直接排查（只读）。</p>}
        {initial && (initial.kind === 'api' || initial.kind === 'alert') && <div className="v3-form-note" data-testid="duty-token">
          {reissued ? <>
            <p className="v3-tiny" role="status">新令牌已生效，旧令牌已失效。只显示这一次，请立即保存；表单里未保存的修改仍需点“保存”。</p>
            <label>入站地址<input readOnly value={reissued.url} onFocus={(e) => e.currentTarget.select()} /></label>
            <label>新令牌<input readOnly value={reissued.token} onFocus={(e) => e.currentTarget.select()} /></label>
          </> : <>
            <p className="v3-tiny">{initial.hasInboundToken === false
              ? '这条职责还没有入站令牌，签发后外部系统才能投递。'
              : '入站令牌只在签发时显示一次；遗失或泄露时重新签发，旧令牌立即失效。'}</p>
            <ActionButton action={issueToken} fallback="签发令牌失败" testId="duty-token-issue">{initial.hasInboundToken === false ? '签发令牌' : '重新签发令牌'}</ActionButton>
          </>}
        </div>}
        {alert && <p className="v3-tiny">告警只发起只读排查：员工读取已登记的监控和日志、关联最近变更，给出根因和证据；修复需要另行确认。</p>}
        <label>每日触发上限<input type="number" min={1} max={50} value={dailyLimit} onChange={(e) => setDailyLimit(Number(e.target.value))} /></label>
        <label>目标模板（支持 &#123;&#123;text&#125;&#125;）<textarea rows={2} value={goalTemplate} onChange={(e) => setGoalTemplate(e.target.value)} /></label>
        <div className="v3-dialog-actions">
          <Button disabled={issuing} onClick={close}>{reissued ? '关闭' : '取消'}</Button>
          <ActionButton kind="primary" disabled={issuing || !name.trim() || !goalTemplate.trim() || (!initial && !assignee)} action={submit} fallback="保存职责失败" testId="duty-dialog-submit">保存</ActionButton>
        </div>
      </div>}
    </Dialog>
  );
}
