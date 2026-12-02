import { useEffect, useState } from 'react';
import { api } from '../api';
import { v3Link } from '../copy';
import type { ProposalView } from '../types';
import { Button, Chip, DefinitionList, ListShell, Section, Time } from '../ui';

/**
 * 提议（S3，FR-6.26–6.28）：平台起草的固定结构 + 人决定。提案本身不改代码、不发布；
 * “同意，开工”生成独立的开发工作项，“不做”关闭提案。
 */
export function ProposalsPage({ onChanged, notify }: { onChanged: () => void; notify: (message: string) => void }) {
  const [proposals, setProposals] = useState<ProposalView[] | null>(null);
  const [state, setState] = useState<'loading' | 'failed' | 'empty' | 'ready'>('loading');
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => { setRevision((value) => value + 1); onChanged(); };

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    api.proposals().then((value) => {
      if (cancelled) return;
      setProposals(value.proposals);
      setState(value.proposals.length ? 'ready' : 'empty');
      setError(undefined);
    }).catch((readError) => {
      if (cancelled) return;
      setProposals(null);
      setError(readError instanceof Error ? readError.message : '请求失败');
      setState('failed');
    });
    return () => { cancelled = true; };
  }, [revision]);

  const decide = async (proposal: ProposalView, decision: 'accept' | 'reject') => {
    setBusy(proposal.id);
    try {
      const result = await api.decideProposal(proposal.id, {
        expectedVersion: proposal.version, decision,
        ...(decision === 'reject' ? { note: '影响可接受，不做' } : {}),
      });
      notify(decision === 'accept'
        ? `已开工：${result.session?.publicNumber ?? '新工作项'}`
        : '提案不做，已关闭');
      refresh();
    } catch (decideError) { notify(decideError instanceof Error ? decideError.message : '操作失败'); }
    finally { setBusy(null); }
  };

  return (
    <div className="v3-page">
      <header className="v3-page-head"><h1>提议</h1><span className="v3-muted">等你决定</span></header>
      <ListShell state={state} error={error} onRetry={refresh} empty="没有待处理的提案" testId="proposals">
        <div className="v3-stack" data-testid="proposals">
          {(proposals ?? []).map((proposal) => (
            <Section key={proposal.id} title={proposal.report?.title ?? proposal.title}>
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
                  <Button kind="primary" disabled={busy === proposal.id} onClick={() => void decide(proposal, 'accept')}
                    testId={`proposal-accept-${proposal.id}`}>同意，开工</Button>
                  <Button disabled={busy === proposal.id} onClick={() => void decide(proposal, 'reject')}
                    testId={`proposal-reject-${proposal.id}`}>不做</Button>
                  <a className="v3-btn v3-btn-ghost" href={v3Link(`/w/${encodeURIComponent(proposal.id)}`)}>查看工作项</a>
                </div>
              </div>
            </Section>
          ))}
        </div>
      </ListShell>
    </div>
  );
}
