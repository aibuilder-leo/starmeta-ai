import { useEffect, useState } from 'react';
import { api } from '../api';
import { copy, v3Link } from '../copy';
import type { ReleaseView } from '../types';
import { Button, Chip, DefinitionList, InlineError, ListShell, Section, Time, useAction } from '../ui';

const stateLabel: Record<ReleaseView['state'], string> = {
  requested: '已记录，等待触发', triggered: '已触发流水线', unknown: '结果不明，先核对',
  not_triggered: '还没有触发', in_progress: '流水线进行中', succeeded: '流水线成功',
  failed: '流水线失败', conflict: '提交与批准的不一致', ok: '回看正常', anomaly: '回看异常，等你处理',
};

const stateTone = (state: ReleaseView['state']): 'muted' | 'run' | 'ok' | 'warn' | 'err' => {
  if (state === 'ok' || state === 'succeeded') return 'ok';
  if (state === 'failed' || state === 'conflict') return 'err';
  if (state === 'anomaly' || state === 'unknown' || state === 'not_triggered') return 'warn';
  return 'run';
};

/**
 * 非生产发布记录（S4）。只展示平台核对过的目标、提交、流水线观察与回看结论：
 * 没有成功的回看观察时结论只能是“异常”，不会写成“正常”。回滚不在平台能力内。
 */
export function ReleasePage({ id, notify }: { id: string; notify: (message: string) => void }) {
  const [release, setRelease] = useState<ReleaseView | null>(null);
  const [state, setState] = useState<'loading' | 'failed' | 'empty' | 'ready'>('loading');
  const [error, setError] = useState<string | undefined>(undefined);
  const reconcileAction = useAction('核对失败');
  const watchAction = useAction('回看失败');
  const busy = reconcileAction.busy || watchAction.busy;
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    api.release(id).then((value) => {
      if (cancelled) return;
      setRelease(value.release);
      setState('ready');
      setError(undefined);
    }).catch((readError) => {
      if (cancelled) return;
      // 读取失败不显示旧数据。
      setRelease(null);
      setError(readError instanceof Error ? readError.message : '请求失败');
      setState('failed');
    });
    return () => { cancelled = true; };
  }, [id, revision]);

  const reconcile = async () => {
    await reconcileAction.run(async () => {
      const result = await api.reconcileRelease(id);
      notify(`核对结果：${stateLabel[result.release.state]}`);
      refresh();
    });
  };

  const watch = async () => {
    await watchAction.run(async () => {
      // 回看观察由平台从登记系统读取；这里只提交“现在回看”，没有成功观察时记录只能是异常。
      const result = await api.watchRelease(id, { observationIds: [] });
      notify(result.outcome === 'ok' ? '回看正常' : '没有成功的回看观察，发布记录记为异常');
      refresh();
    });
  };

  return (
    <div className="v3-page">
      <header className="v3-page-head">
        <h1>发布记录</h1>
        <span className="v3-muted">非生产发布</span>
      </header>
      <ListShell state={state} error={error} onRetry={refresh} empty={copy.empty.deliveries} testId="release">
        {release && (
          <div className="v3-stack" data-testid="release">
            <Section title="目标与提交">
              <DefinitionList items={[
                { label: '发布环境', value: <><Chip tone="muted">{release.class === 'nonprod' ? '非生产' : '生产'}</Chip> {release.targetName}</> },
                { label: '目标分支', value: <span className="v3-mono">{release.ref || '—'}</span> },
                { label: '提交', value: <span className="v3-mono v3-ellipsis">{release.sha}</span> },
                { label: '流水线编号', value: <span className="v3-mono">{release.pipelineId ?? '—'}</span> },
                { label: '状态', value: <Chip tone={stateTone(release.state)}>{stateLabel[release.state]}</Chip> },
                { label: '回看结论', value: release.outcome === 'pending' ? '还没回看' : release.outcome === 'ok' ? '正常' : '异常（等你处理）' },
                { label: '回看系统', value: release.watchSystemIds.length ? `${release.watchSystemIds.length} 个 · ${release.watchMinutes} 分钟内` : '未配置' },
                { label: '最近更新', value: <Time value={release.updatedAt} /> },
              ]} />
              <div className="v3-row v3-gap">
                <Button kind="primary" disabled={busy} onClick={() => void reconcile()} testId="release-reconcile">重新核对</Button>
                <InlineError message={reconcileAction.error} onRetry={!busy ? reconcile : undefined} onDismiss={reconcileAction.clear} />
                <Button disabled={busy || release.state !== 'succeeded'} onClick={() => void watch()} testId="release-watch">发布后回看</Button>
                <InlineError message={watchAction.error} onRetry={!busy && release.state === 'succeeded' ? watch : undefined} onDismiss={watchAction.clear} />
                <span className="v3-tiny">核对只读回读远端状态，不会重复触发流水线；平台不提供回滚。</span>
              </div>
            </Section>
            <Section title="流水线阶段">
              {release.observed?.stages?.length ? (
                <ul className="v3-rows">{release.observed.stages.map((stage) => (
                  <li key={stage.name} className="v3-row"><span className="v3-grow v3-mono">{stage.name}</span><Chip tone={stage.state === 'success' ? 'ok' : stage.state === 'failed' ? 'err' : 'muted'}>{stage.state}</Chip></li>
                ))}</ul>
              ) : <p className="v3-muted">还没有回读到阶段。</p>}
            </Section>
            <Section title="回看观察">
              {release.watchObservationIds.length ? (
                <ul className="v3-rows">{release.watchObservationIds.map((observationId) => (
                  <li key={observationId} className="v3-row"><span className="v3-mono v3-ellipsis">{observationId}</span></li>
                ))}</ul>
              ) : <p className="v3-muted">没有成功的回看观察：发布记录只能是异常。</p>}
              {release.note && <p className="v3-tiny">{release.note}</p>}
            </Section>
            <Section title="关联工作项">
              <a href={v3Link(`/w/${encodeURIComponent(release.taskId)}`)} className="v3-grow">回到工作项</a>
            </Section>
          </div>
        )}
      </ListShell>
    </div>
  );
}
