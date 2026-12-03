import { useEffect, useState } from 'react';
import { api } from '../api';
import type { ProposalView } from '../types';
import { Button, Chip, DefinitionList, ListShell, Section, Time } from '../ui';

export function ProposalDock({ taskId, version, refresh, notify }: {
  taskId: string; version: number; refresh: () => void; notify: (message: string) => void;
}) {
  const [proposal, setProposal] = useState<ProposalView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    api.proposals().then(({ proposals }) => {
      if (!cancelled) setProposal(proposals.find((item) => item.id === taskId) ?? null);
    }).catch((problem) => {
      if (!cancelled) setError(problem instanceof Error ? problem.message : '提议读取失败');
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [taskId, version, retry]);

  const decide = async (decision: 'accept' | 'reject') => {
    if (!proposal || busy) return;
    setBusy(true);
    try {
      const result = await api.decideProposal(proposal.id, {
        expectedVersion: proposal.version, decision,
        ...(decision === 'reject' ? { note: '影响可接受，不做' } : {}),
      });
      notify(decision === 'accept'
        ? `已开工：${result.session?.publicNumber ?? '新工作项'}`
        : '提案不做，已关闭');
      setProposal(result.proposal);
      refresh();
    } catch (decideError) { notify(decideError instanceof Error ? decideError.message : '操作失败'); }
    finally { setBusy(false); }
  };

  if (loading || error !== undefined) return <ListShell state={loading ? 'loading' : 'failed'} error={error} onRetry={() => setRetry((value) => value + 1)}>{null}</ListShell>;
  if (!proposal || (proposal.state !== 'review' && proposal.state !== 'waiting')) return null;
  return (
    <div className="v3-dock" role="region" aria-label="提议待处理" data-testid="dock">
      <Section title={proposal.report?.title ?? proposal.title}>
        <div className="v3-stack" data-testid={`proposal-${proposal.id}`}>
          <div className="v3-row v3-gap">
            <Chip tone="muted">{proposal.publicNumber}</Chip>
            <Chip tone="warn">提案</Chip>
            {proposal.source.targetRef && <span className="v3-tiny v3-mono">来源：{proposal.source.targetRef}</span>}
            <span className="v3-grow" />
            <Time value={proposal.createdAt} />
          </div>
          <DefinitionList items={[
            { label: '原因', value: proposal.report?.reason ?? '—' },
            { label: '影响范围', value: proposal.report?.impact ?? '—' },
            { label: '要做的事', value: proposal.report?.action ?? '—' },
            { label: '风险', value: proposal.report?.risk || '—' },
            { label: '已做的事', value: proposal.report?.done ?? '没有改代码，也没有发布。' },
          ]} />
          <div className="v3-row v3-gap">
            <Button kind="primary" disabled={busy} onClick={() => void decide('accept')}
              testId={`proposal-accept-${proposal.id}`}>同意，开工</Button>
            <Button disabled={busy} onClick={() => void decide('reject')}
              testId={`proposal-reject-${proposal.id}`}>不做</Button>
          </div>
        </div>
      </Section>
    </div>
  );
}
