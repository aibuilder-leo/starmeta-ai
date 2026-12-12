import { useEffect, useState } from 'react';
import type { RepositoryConnectionView } from '@starmeta-ai/contracts/rd/browser';
import { oidcMode } from '../../rd-transport';
import { api } from '../api';
import { Button, InlineError, Section, Switch, useAction } from '../ui';

export function useRepositorySource(projectId: string, active = true) {
  const [loaded, setLoaded] = useState<{ projectId: string; value: RepositoryConnectionView | null }>();
  const connection = loaded?.projectId === projectId ? loaded.value : undefined;
  const action = useAction('更新 GitHub 接收设置失败');
  const enabled = connection?.github?.enabled === true;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const refresh = async () => {
      const { connection } = await api.repositoryConnection(projectId, controller.signal);
      if (!controller.signal.aborted) setLoaded({ projectId, value: connection });
    };
    void refresh().catch(() => undefined);
    const interval = enabled ? window.setInterval(() => { void refresh().catch(() => undefined); }, 20_000) : undefined;
    return () => { controller.abort(); if (interval !== undefined) window.clearInterval(interval); };
  }, [active, enabled, projectId]);
  const toggle = () => {
    if (action.busy || !connection?.github) return;
    void action.run(async () => {
      await api.setGithubSource(projectId, !enabled);
      setLoaded({ projectId, value: (await api.repositoryConnection(projectId)).connection });
    });
  };
  return { connection, action, toggle };
}

export function RepositorySource({ projectId, canManage, onDraft }: {
  projectId: string; canManage: boolean; onDraft?: (text: string) => void;
}) {
  const { connection, action, toggle } = useRepositorySource(projectId);
  if (!connection) return null;
  if (connection.checkoutOnly) return <Section title="GitHub 个人检出">
    <a href={connection.url} target="_blank" rel="noreferrer">{connection.repository}</a>
    <p className="v3-muted">已用本人权限检出基线。未保存令牌，未开启自动接收或发布。</p>
  </Section>;
  const source = connection.github;
  return <Section title={source ? 'GitHub 来源' : 'Ezone 仓库'} actions={
    source && canManage ? <Switch label="自动接收 GitHub Issue 和 PR" checked={source.enabled} onChange={toggle} /> : undefined}>
    <a href={connection.url} target="_blank" rel="noreferrer">{connection.repository}</a>
    {!source && <p className="v3-muted">已通过 Git HTTPS 检出仓库。Ezone 评审发布待接入。</p>}
    {source && <>
      <p className="v3-muted">{source.enabled ? '自动检查新建 Issue 和 PR。' : '开启后接收新建 Issue 和 PR。'}</p>
      {source.enabled && source.pollFailed && <p role="status" className="v3-muted">GitHub 同步失败，请检查连接和仓库读取权限。</p>}
      {!source.events.length && source.enabled && <p className="v3-tiny">等待首条 GitHub 事件。</p>}
      {source.events.length > 0 && <ul className="v3-rows" aria-label="GitHub 事件">
        {source.events.map(event => <li key={event.kind + ':' + event.number} className="v3-row">
          <div className="v3-grow">
            <a href={event.url} target="_blank" rel="noreferrer">{event.kind === 'issue' ? 'Issue' : 'PR'} #{event.number} · {event.title}</a>
            <small className="v3-tiny"> · {event.actor}</small>
          </div>
          {onDraft && (event.kind === 'issue' || !oidcMode) &&
            <Button onClick={() => onDraft((event.kind === 'issue' ? '处理 GitHub Issue ' : '评审 GitHub PR ') + event.url)}>起草工作项</Button>}
        </li>)}
      </ul>}
      <InlineError message={action.error} onDismiss={action.clear} />
    </>}
  </Section>;
}
