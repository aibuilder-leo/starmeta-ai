import { useEffect, useState } from 'react';
import { api } from '../api';
import { copy, dutyEventLabels, v3Link } from '../copy';
import { RdApiError } from '../../studio/api';
import type { DutyView } from '../types';
import { ActionButton, Button, Chip, ListShell, Section, Time } from '../ui';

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
  if (duty.spec.kind === 'gitlab_event') {
    const provider = duty.spec.provider ?? 'gitlab';
    const event = duty.spec.event ?? '';
    return `事件：${provider === 'github' ? 'GitHub' : 'GitLab'} ${dutyEventLabels(provider)[event] ?? event}`;
  }
  if (duty.spec.kind === 'alert') return '告警入站地址';
  return '带令牌的入站地址';
}

export function DutyTable({ employeeId, revision = 0, onEdit, onToggle }: {
  employeeId?: string; revision?: number;
  onEdit?: (duty: DutyView) => void; onToggle?: (duty: DutyView) => Promise<void>;
}) {
  const [duties, setDuties] = useState<DutyView[] | null>(null);
  const [error, setError] = useState<string>();
  const [reloading, setReloading] = useState(false);
  const [retry, setRetry] = useState(0);
  const refresh = () => setRetry((value) => value + 1);
  useEffect(() => {
    let cancelled = false;
    setReloading(true);
    setError(undefined);
    api.duties().then((value) => {
      if (cancelled) return;
      setDuties(value.duties);
    }).catch((readError) => {
      if (cancelled) return;
      setDuties(null);
      setError(readError instanceof RdApiError && [403, 404].includes(readError.status)
        ? '当前无法查看值守职责。' : readError instanceof Error ? readError.message : '请求失败');
    }).finally(() => { if (!cancelled) setReloading(false); });
    return () => { cancelled = true; };
  }, [revision, retry]);

  const visible = (duties ?? []).filter((duty) => employeeId === undefined || duty.employeeId === employeeId);
  const state = error !== undefined ? 'failed' : duties === null ? 'loading' : visible.length ? 'ready' : 'empty';
  return (
    <ListShell state={state} error={error} onRetry={refresh} empty={employeeId ? '这名员工还没有值守职责。' : copy.empty.duties} testId="duties">
      <div className="v3-stack" data-testid="duties">
        <Section title="职责">
          <ul className="v3-rows">
            {visible.map((duty) => (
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
                  {onEdit && <Button kind="ghost" disabled={reloading} testId={`duty-edit-${duty.id}`} onClick={() => onEdit(duty)}>编辑</Button>}
                  {onToggle && <ActionButton disabled={reloading || duty.state === 'disabled'} action={() => onToggle(duty)} testId={`duty-toggle-${duty.id}`}>
                    {duty.state === 'enabled' ? '暂停' : duty.state === 'paused' || duty.state === 'auto_paused' ? '恢复' : '启用'}
                  </ActionButton>}
                </div>
              </li>
            ))}
          </ul>
        </Section>
        {!employeeId && <Section title="说明">
          <p className="v3-tiny">员工暂停、离线或本周主动工作时长达到 60 小时上限时职责不触发；错过的定时不补跑；同一外部事件只创建一个工作项。连续失败 3 次自动暂停，由人恢复。</p>
        </Section>}
      </div>
    </ListShell>
  );
}
