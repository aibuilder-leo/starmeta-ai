import { useEffect, useState } from 'react';
import { DEFAULT_EMPLOYEE_BUDGET, initialBudget } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode, rdIdentity } from '../../rd-transport';
import { formatHours } from '../MetricsPanel';
import { api } from '../api';
import { copy, publisherLabel, runtimeText } from '../copy';
import type { Overview } from '../types';
import { ActionButton, Button, DefinitionList, Dialog, Section, Switch, Tabs } from '../ui';
import { AuditPanel } from './AuditPanel';
import { KstaffReports } from './KstaffReports';
import { NotificationSettings } from './NotificationSettings';

type SettingsTab = 'account' | 'runtime' | 'kstaff' | 'budget' | 'stop' | 'audit';
const tabs: Array<{ id: SettingsTab; label: string }> = [
  { id: 'account', label: '账号' }, { id: 'runtime', label: '运行' }, { id: 'kstaff', label: 'SkyCoder 报告' }, { id: 'budget', label: '预算' },
  { id: 'stop', label: '紧急停用' }, { id: 'audit', label: '审计' },
];

const isolationLabels: Record<string, string> = {
  'container-shared-kernel': '共享内核容器', 'micro-vm': '微虚拟机', 'simulated-git-worktree': '模拟工作区',
};
const networkLabels: Record<string, string> = { allowlist: '白名单', none: '关闭' };

export function SettingsPage({ overview, onChanged, notify }: {
  overview: Overview | null; onChanged: () => void; notify: (message: string) => void;
}) {
  const [tab, setTab] = useState<SettingsTab>('account');
  const [account, setAccount] = useState('正在读取…');
  const [canStop, setCanStop] = useState(!oidcMode);
  const [admin, setAdmin] = useState(!oidcMode);
  const canReport = admin && !overview?.preview;
  const [requestedStop, setRequestedStop] = useState<boolean | null>(null);
  const model = overview?.model ?? overview?.connections?.model;
  const publisher = overview?.publisher ?? overview?.connections?.publisher;
  const sandbox = overview?.sandbox;
  const killSwitch = overview?.killSwitch ?? overview?.connections?.killSwitch;

  useEffect(() => {
    let cancelled = false;
    rdIdentity().then(identity => {
      if (cancelled) return;
      setAccount(identity?.displayName ?? '本机工作区');
      setAdmin(!oidcMode || Boolean(identity?.platformAdmin));
      if (oidcMode) setCanStop(Boolean(identity?.platformAdmin && identity.features?.killSwitch));
    })
      .catch(() => { if (!cancelled) setAccount('账号信息暂不可用'); });
    return () => { cancelled = true; };
  }, []);

  const toggle = async () => {
    if (requestedStop === null || typeof killSwitch !== 'boolean') return;
    if (requestedStop === killSwitch) { setRequestedStop(null); return; }

    await api.setKillSwitch(requestedStop);
    notify(requestedStop ? '已紧急停用：1 分钟内停止全部员工与沙箱' : '已解除紧急停用；暂停的工作项需要单独继续');
    setRequestedStop(null);
    onChanged();
  };

  return (
    <div className="v3-page">
      <header className="v3-page-head"><h1>设置</h1>{overview?.runtime?.simulated && <span className="v3-muted">{copy.simulated}</span>}</header>
      <Tabs tabs={tabs.filter(option => option.id !== 'kstaff' || canReport)} value={tab} onChange={setTab} />
      <div className="v3-stack" role="tabpanel" aria-label={tabs.find(option => option.id === tab)?.label}>
        {tab === 'account' && <>
          <Section title="账号"><DefinitionList items={[{ label: '当前账号', value: account }]} /></Section>
          {!overview?.preview && <NotificationSettings />}
        </>}
        {tab === 'kstaff' && canReport && <KstaffReports />}
        {tab === 'runtime' && <>
          <Section title="模型连接">
            <DefinitionList items={[
              { label: '当前模型', value: overview?.runtime?.simulated ? '模拟运行' : model?.name ?? '待确认' },
              { label: '路由配置', value: overview?.runtime?.simulated ? '本地模拟' : typeof model?.baseConfigured === 'boolean' ? (model.baseConfigured ? '已配置' : '未配置') : '待确认' },
              { label: '思考等级', value: overview?.runtime?.id === 'dsh' ? '模型默认' : '—' },
              { label: '凭证配置', value: '部署管理员在服务端管理' },
            ]} />
          </Section>
          <Section title="运行">
            <DefinitionList items={[
              { label: '运行时', value: runtimeText(overview?.runtime?.id) },
              { label: '工作项沙箱', value: sandbox ? (sandbox.version === 'pod-v1' ? 'Kubernetes Pod' : sandbox.id) : sandbox === null ? '未配置' : '待确认' },
              ...(sandbox ? [
                { label: '隔离方式', value: isolationLabels[sandbox.isolation] ?? sandbox.isolation },
                { label: '出网策略', value: networkLabels[sandbox.network] ?? sandbox.network },
              ] : []),
              { label: '发布器', value: publisher && Object.hasOwn(publisherLabel, publisher) ? publisherLabel[publisher as keyof typeof publisherLabel] : '待确认' },
            ]} />
          </Section>
        </>}
        {tab === 'budget' && <Section title="预算">
          <DefinitionList items={[
            { label: '每名员工每周用量上限', value: formatHours(DEFAULT_EMPLOYEE_BUDGET.weeklyWallMs) },
            { label: '同时进行的工作项', value: `${DEFAULT_EMPLOYEE_BUDGET.maxConcurrentWorkItems} 个` },
            { label: '单个工作项运行上限', value: formatHours(initialBudget().maxWallMs) },
          ]} />
          <p className="v3-tiny">默认值；修改需要确认。</p>
        </Section>}
        {tab === 'stop' && <Section title="紧急停用">
          <div className="v3-hstack">
            <div className="v3-grow"><p>{typeof killSwitch !== 'boolean' ? '紧急停用状态待确认。' : killSwitch ? '全局紧急停用已开启。' : '全局紧急停用已关闭。'}</p>
              {canStop ? <p className="v3-tiny">开启后 1 分钟内停止全部工作项、回收沙箱并拒绝新工作；未确认回收的沙箱会如实显示。</p>
                : <p className="v3-tiny">只有平台管理员可以开启或解除紧急停用。</p>}
            </div>
            {canStop && typeof killSwitch === 'boolean' && <Switch checked={killSwitch} onChange={setRequestedStop} label="紧急停用" />}
          </div>
        </Section>}
        {tab === 'audit' && !overview && <p role="status">正在读取项目权限…</p>}
        {tab === 'audit' && overview && (overview.preview ? <Section title="审计"><p className="v3-muted">预发快照不提供审计记录。</p></Section>
          : <AuditPanel key={JSON.stringify((overview.projects ?? []).map(project => project.id).sort())} />)}
      </div>
      <Dialog open={requestedStop !== null} title={requestedStop ? '紧急停用' : '解除紧急停用'} onClose={() => setRequestedStop(null)} testId="kill-switch-dialog">
        <p>{requestedStop ? '立即停用全部员工、停止在途工作项并回收沙箱。未确认回收的沙箱会保持未完成状态。' : '解除后员工恢复为停用前的状态；已停止的工作项不会自动恢复。'}</p>
        {typeof killSwitch !== 'boolean' && <p role="status">紧急停用状态待确认。</p>}
        <div className="v3-dialog-actions"><Button onClick={() => setRequestedStop(null)}>取消</Button><ActionButton danger kind="primary" disabled={typeof killSwitch !== 'boolean'} action={toggle}>{requestedStop ? '立即停用' : '解除紧急停用'}</ActionButton></div>
      </Dialog>
    </div>
  );
}
