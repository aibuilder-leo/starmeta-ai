import { useEffect, useState } from 'react';
import { rd } from '../../http';
import { api } from '../../api';
import type { ReleaseView } from '../../types';
import { shellLink } from '../route';

const labels = { requested: '等待触发', triggered: '已触发', unknown: '待核对', not_triggered: '未触发', in_progress: '运行中',
  succeeded: '已成功', failed: '失败', conflict: '有冲突', ok: '观察正常', anomaly: '有异常' };

export function ProjectReleases({ projectId, select }: { projectId: string; select: (release: ReleaseView) => void }) {
  const [items, setItems] = useState<ReleaseView[]>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    setFailed(false);
    void rd<{ releases: ReleaseView[] }>('/api/projects/' + encodeURIComponent(projectId) + '/releases', { signal: abort.signal })
      .then(value => setItems(value.releases)).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [projectId, attempt]);
  if (failed) return <p role="alert" className="tiny" style={{ color: 'var(--err)' }}>发布记录读取失败 <button className="btn sm" onClick={() => setAttempt(n => n + 1)}>重试</button></p>;
  if (!items?.length) return <div className="empty" role="status">{items ? '这个项目还没有发布记录。' : '正在读取…'}</div>;
  return <><div className="grp-t">发布记录 <span>最近 {items.length} 次</span></div>
    {items.map(item => <button type="button" className="task-i" key={item.id} onClick={() => select(item)}>
      <span className="mono">{item.sha.slice(0, 8)}</span><span className="grow">{item.targetName} · {item.ref}</span>
      <span className="chip">{labels[item.state]}</span><time className="tiny">{new Date(item.createdAt).toLocaleString('zh-CN')}</time></button>)}</>;
}

export function ReleaseDetail({ release, back }: { release: ReleaseView; back: () => void }) {
  const [updated, setUpdated] = useState(release);
  const [message, setMessage] = useState('');
  const reload = () => void api.release(release.id).then(({ release: value }) => { setUpdated(value); setMessage(''); })
    .catch(() => setMessage('状态读取失败，请重试。'));
  return <div className="pb"><button className="back" onClick={back}>‹ 发布记录</button>
    <div className="grp-t">{updated.targetName} <span>{labels[updated.state]}</span></div>
    <div className="fi"><b>{updated.ref}</b><p className="mono">{updated.sha.slice(0, 12)}</p>
      <a href={shellLink('/g/' + encodeURIComponent(updated.taskId))}>查看工作项与关联变更 ›</a></div>
    <div className="grp-t">流水线 <span>{updated.pipelineId ?? '尚无编号'}</span></div>
    {updated.observed?.stages.map((stage, index) => <div className="fi" key={index}>{stage.name} · {stage.state}</div>)}
    <p>{updated.note || '暂无观察记录'}</p><div className="tip">如需回滚，请在流水线核实目标环境和上一稳定提交，由有权限的发布人处理。</div>
    <button className="btn sm" onClick={reload}>刷新状态</button>{message && <p role="alert">{message}</p>}</div>;
}
