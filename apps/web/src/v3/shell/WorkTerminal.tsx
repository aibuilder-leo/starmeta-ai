import { useEffect, useRef, useState } from 'react';
import type { V3Session } from '../types';
import { followSandboxOutput, workOutputOf } from '../work/sandbox-output';
import { proofOf, testSummary } from './evidence';

export function currentProgress({ timeline }: V3Session) {
  const boundary = timeline.findLastIndex(e => e.type === 'run.opened' || e.type === 'sandbox.work.bound');
  return timeline.slice(boundary + 1).filter(e =>
    ['agent.action', 'timeline.step', 'verify.finished', 'team.review_started', 'team.review_unavailable'].includes(e.type));
}

export function WorkTerminal({ session }: { session: V3Session }) {
  const { task } = session;
  const source = workOutputOf(session);
  const live = ['understanding', 'running', 'verifying', 'waiting', 'queued'].includes(task.state);
  const proof = proofOf(session);
  const steps = currentProgress(session).slice(-12).map(e => e.summary);
  return <>
    <div className="grp-t">工作沙箱 · 第 {task.deliveryVersion || 1} 版</div>
    {source ? <Output key={JSON.stringify([task.id, task.runId, source.sandbox.id, source.afterSeq])}
      taskId={task.id} sandboxId={source.sandbox.id} afterSeq={source.afterSeq} steps={steps}
      live={live && source.sandbox.state === 'ready'} />
      : <div className="term">{live ? '等待本轮工作沙箱接入…' : '本轮没有工作沙箱输出。'}</div>}
    {proof?.tests?.length ? <div className="tip">独立验证 · {testSummary(proof.tests).text}</div> : null}
  </>;
}

function Output({ taskId, sandboxId, afterSeq, live, steps }: {
  taskId: string; sandboxId: string; afterSeq: number; live: boolean; steps: string[];
}) {
  const [lines, setLines] = useState<string[]>([]);
  const [error, setError] = useState(false);
  const terminal = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current && terminal.current) terminal.current.scrollTop = terminal.current.scrollHeight;
  }, [lines, steps.at(-1)]);
  useEffect(() => {
    const controller = new AbortController();
    setLines([]);
    setError(false);
    void followSandboxOutput(taskId, sandboxId, afterSeq, live, chunks => {
      const next = chunks.flatMap(chunk => chunk.text.split('\n')).filter(Boolean);
      setLines(previous => [...previous, ...next].slice(-200));
    }, controller.signal).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [taskId, sandboxId, afterSeq, live]);
  return <div className="term" role="log" aria-label="工作沙箱输出" aria-live="off" ref={terminal}
    style={{ maxHeight: '60vh', overflow: 'auto', overflowWrap: 'anywhere' }} onScroll={event => {
      const el = event.currentTarget;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    }}>
    {error ? '无法读取本轮工作沙箱输出。' : <>
      {(lines.length ? lines : steps).map((line, i, all) => <div key={i} className="tl"><span className="tm">{i < all.length - 1 ? '✓' : '›'}</span>{line}</div>)}
      {!lines.length && !steps.length && (live ? '等待本轮输出…' : '本轮暂无输出。')}
      {live && <span className="caret" />}
    </>}
  </div>;
}
