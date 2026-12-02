import { useEffect, useState } from 'react';
import { DEFAULT_EMPLOYEE_BUDGET, initialBudget } from '@starmeta-ai/contracts/rd/browser';
import { formatHours } from '../MetricsPanel';
import { rdIdentity, type RdIdentity } from '../../rd-transport';
import { ProjectMembersPanel } from './ProjectMembersPanel';
import { ProjectIntegrationsPanel } from './ProjectIntegrationsPanel';
import { api } from '../api';
import { copy, publisherLabel, runtimeText } from '../copy';
import type { Overview } from '../types';
import { Button, DefinitionList, Dialog, ListShell, Section, Switch } from '../ui';

export function SettingsPage({ overview, onChanged, notify }: {
  overview: Overview | null; onChanged: () => void; notify: (message: string) => void;
}) {
  const [audit, setAudit] = useState<Awaited<ReturnType<typeof api.audit>>['items'] | Error | null>(null);
  const [auditRevision, setAuditRevision] = useState(0);
  const [requestedStop, setRequestedStop] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [identity, setIdentity] = useState<RdIdentity>();
  useEffect(() => {
    let cancelled = false;
    void rdIdentity().then((value) => { if (!cancelled) setIdentity(value); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  const model = overview?.model ?? overview?.connections?.model;
  const publisher = overview?.publisher ?? overview?.connections?.publisher;
  const sandbox = overview?.sandbox;
  const killSwitch = overview?.killSwitch ?? overview?.connections?.killSwitch;
  const projects = (overview?.projects ?? []).map(({ id, name }) => ({ id, name }));

  useEffect(() => {
    let cancelled = false;
    api.audit().then((value) => { if (!cancelled) setAudit(value.items.slice(0, 20)); })
      .catch((readError) => { if (!cancelled) setAudit(readError instanceof Error ? readError : new Error('请求失败')); });
    return () => { cancelled = true; };
  }, [overview, auditRevision]);

  const toggle = async () => {
    if (requestedStop === null || typeof killSwitch !== 'boolean' || saving) return;
    if (requestedStop === killSwitch) { setRequestedStop(null); return; }
    setSaving(true);
    try {
      await api.setKillSwitch(requestedStop);
      notify(requestedStop ? '已紧急停用：1 分钟内停止全部员工与沙箱' : '已解除紧急停用；暂停的工作项需要单独继续');
      setRequestedStop(null);
      onChanged();
    } catch (toggleError) { notify(toggleError instanceof Error ? toggleError.message : '操作失败'); }
    finally { setSaving(false); }
  };

  return (
    <div className="v3-page">
      <header className="v3-page-head"><h1>设置</h1>{overview?.runtime?.simulated && <span className="v3-muted">{copy.simulated}</span>}</header>
      <div className="v3-stack">
        {identity?.features?.projectMembers && <ProjectMembersPanel currentUserId={identity.userId} projects={projects} notify={notify} />}
        {identity?.features?.projectIntegrations && <ProjectIntegrationsPanel projects={projects} notify={notify} />}
        <Section title="模型连接">
          <DefinitionList items={[
            { label: '模型', value: model?.name ?? '—' },
            { label: '路由', value: typeof model?.baseConfigured === 'boolean' ? (model.baseConfigured ? '已配置' : '未配置') : '待确认' },
            { label: '凭证', value: '只由服务端环境变量提供，界面不显示' },
          ]} />
        </Section>
        <Section title="运行">
          <DefinitionList items={[
            { label: '运行时', value: runtimeText(overview?.runtime?.id) },
            { label: '沙箱', value: sandbox ? `${sandbox.id} · ${sandbox.isolation} · ${sandbox.network}` : sandbox === null ? '未配置' : '待确认' },
            { label: '发布器', value: publisher && Object.hasOwn(publisherLabel, publisher) ? publisherLabel[publisher as keyof typeof publisherLabel] : '待确认' },
          ]} />
        </Section>
        <Section title="预算">
          <DefinitionList items={[
            { label: '每名员工每周用量上限', value: formatHours(DEFAULT_EMPLOYEE_BUDGET.weeklyWallMs) },
            { label: '同时进行的工作项', value: `${DEFAULT_EMPLOYEE_BUDGET.maxConcurrentWorkItems} 个` },
            { label: '单个工作项运行上限', value: formatHours(initialBudget().maxWallMs) },
          ]} />
          <p className="v3-tiny">默认值；修改需要确认。</p>
        </Section>
        <Section title="紧急停用">
          <div className="v3-row">
            <div className="v3-grow"><p>{typeof killSwitch !== 'boolean' ? '紧急停用状态待确认。' : killSwitch ? '全局紧急停用已开启。解除后，暂停的工作项仍需单独继续。' : '需要中止执行时，可在这里停用全部员工与沙箱。'}</p><p className="v3-tiny">开启后 1 分钟内停止全部工作项、回收沙箱并拒绝新工作；未确认回收的沙箱会如实显示。</p></div>
            {typeof killSwitch === 'boolean' && <Switch checked={killSwitch} onChange={setRequestedStop} label="紧急停用" />}
          </div>
        </Section>
        <Section title="审计">
          <ListShell state={audit === null ? 'loading' : audit instanceof Error ? 'failed' : audit.length ? 'ready' : 'empty'}
            error={audit instanceof Error ? audit.message : undefined} empty="还没有审计记录。" onRetry={() => { setAudit(null); setAuditRevision((value) => value + 1); }}>
            {Array.isArray(audit) && <ul className="v3-rows">{audit.map((item) => <li key={item.id} className="v3-row"><span className="v3-mono v3-tiny">{item.at.slice(11, 19)}</span><span className="v3-grow">{item.summary}</span><span className="v3-tiny">{item.action}</span></li>)}</ul>}
          </ListShell>
        </Section>
      </div>
      <Dialog open={requestedStop !== null} title={requestedStop ? '紧急停用' : '解除紧急停用'} onClose={() => setRequestedStop(null)} testId="kill-switch-dialog">
        <p>{requestedStop ? '立即停用全部员工、停止在途工作项并回收沙箱。未确认回收的沙箱会保持未完成状态。' : '解除后员工恢复为停用前的状态；已停止的工作项不会自动恢复。'}</p>
        {typeof killSwitch !== 'boolean' && <p role="status">紧急停用状态待确认。</p>}
        <div className="v3-dialog-actions"><Button onClick={() => setRequestedStop(null)}>取消</Button><Button danger kind="primary" disabled={saving || typeof killSwitch !== 'boolean'} onClick={() => void toggle()}>{requestedStop ? '立即停用' : '解除紧急停用'}</Button></div>
      </Dialog>
    </div>
  );
}
