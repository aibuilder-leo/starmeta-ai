import { useEffect, useRef, useState } from 'react';
import { api, openSandboxStream } from '../api';
import { copy } from '../copy';
import type { SandboxDiffView, SandboxOutputPage, V3Session } from '../types';
import { Button, Dot, Segmented, Time } from '../ui';
import { ObservationEvidencePanel } from './ObservationEvidencePanel';

export function SandboxPanel({ session }: { session: V3Session }) {
  const sandboxes = session.session.sandboxes;
  const [sandboxId, setSandboxId] = useState(sandboxes[0]?.id ?? '');
  const [view, setView] = useState<'terminal' | 'files' | 'browser'>('terminal');
  const [output, setOutput] = useState<SandboxOutputPage['chunks']>([]);
  const [stats, setStats] = useState<SandboxOutputPage['stats'] | null>(null);
  const [diff, setDiff] = useState<SandboxDiffView | null>(null);
  const [observations, setObservations] = useState<Array<{ id: string; systemId: string; url: string; capturedAt: string; text: string }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [stick, setStick] = useState(true);
  const [unseen, setUnseen] = useState(false);
  const sandbox = sandboxes.find((item) => item.id === sandboxId) ?? sandboxes[0];
  const analysis = session.task.workKind === 'analysis';

  useEffect(() => { setSandboxId(sandboxes[0]?.id ?? ''); }, [sandboxes]);
  useEffect(() => { setOutput([]); setStats(null); setUnseen(false); setStick(true); }, [sandboxId]);

  // 首次加载 + SSE 续读：只追加 seq 更大的分片，不从头重复拉取（复核 F8）。
  useEffect(() => {
    if (!sandbox) return;
    const controller = new AbortController();
    setError(null);
    api.sandboxOutput(session.task.id, sandbox.id, 0).then((page) => {
      if (controller.signal.aborted) return;
      setOutput(page.chunks);
      setStats(page.stats);
    }).catch((readError) => {
      if (controller.signal.aborted) return;
      setOutput([]); setStats(null);
      setError(readError instanceof Error ? readError.message : '读取失败');
    });
    openSandboxStream(session.task.id, sandbox.id, 0, (chunk) => {
      setOutput((previous) => previous.some((item) => item.seq === chunk.seq) ? previous : [...previous, chunk]);
      setUnseen(true);
    }, controller.signal);
    return () => controller.abort();
  }, [sandbox, session.task.id]);

  useEffect(() => {
    if (!sandbox || view !== 'files') return;
    let cancelled = false;
    api.sandboxDiff(session.task.id, sandbox.id).then((value) => { if (!cancelled) setDiff(value); })
      .catch((readError) => { if (!cancelled) { setDiff(null); setError(readError instanceof Error ? readError.message : '读取失败'); } });
    return () => { cancelled = true; };
  }, [sandbox, session.task.id, view]);

  useEffect(() => {
    if (!analysis || view !== 'browser' || session.p1Features?.observations) return;
    let cancelled = false;
    api.observations(session.task.id).then((value) => { if (!cancelled) setObservations(value.observations); })
      .catch(() => { if (!cancelled) setObservations([]); });
    return () => { cancelled = true; };
  }, [analysis, session.task.id, view, session.p1Features?.observations]);

  useEffect(() => {
    if (stick && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      setUnseen(false);
    }
  }, [output, stick]);

  if (!sandbox && analysis && session.p1Features?.observations) return <ObservationEvidencePanel taskId={session.task.id} projectId={session.task.projectId ?? null} refreshKey={session.task.version} />;
  if (!sandbox) {
    return <div className="v3-empty">{session.task.workKind === 'release' ? '发布类工作项通过流水线接口触发，不在沙箱里执行。' : copy.empty.sandbox}</div>;
  }

  const options: Array<{ id: 'terminal' | 'files' | 'browser'; label: string }> = analysis
    ? [{ id: 'terminal', label: '终端' }, { id: 'browser', label: '浏览器' }]
    : [{ id: 'terminal', label: '终端' }, { id: 'files', label: '文件改动' }];

  return (
    <div className="v3-sandbox" data-testid="sandbox-panel">
      <div className="v3-sandbox-head">
        <Dot tone={sandbox.state === 'ready' ? 'run' : sandbox.state === 'released' ? 'muted' : 'warn'} />
        <span className="v3-mono">{sandbox.id.slice(0, 14)}</span>
        <span className="v3-muted">{sandbox.state === 'ready' ? '运行中' : sandbox.state === 'released' ? '留存记录' : sandbox.state === 'release_unconfirmed' ? '回收未确认' : '已停止'}</span>
        {sandboxes.length > 1 && (
          <select className="v3-select" aria-label="切换沙箱" value={sandbox.id} onChange={(event) => setSandboxId(event.target.value)}>
            {sandboxes.map((item) => <option key={item.id} value={item.id}>{item.label} {item.id.slice(0, 8)}</option>)}
          </select>
        )}
        <span className="v3-grow" />
        <Segmented options={options} value={view} onChange={setView} testId="sandbox-view" />
      </div>
      {error && <div className="v3-error" role="alert">读取失败：{error}</div>}
      {view === 'terminal' && (
        <div className="v3-terminal-wrap">
          <div className="v3-terminal" ref={scrollRef} data-testid="terminal" onScroll={(event) => {
            const element = event.currentTarget;
            const nextStick = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
            setStick(nextStick);
            if (nextStick) setUnseen(false);
          }}>
            {output.map((chunk) => (
              <div key={`${chunk.sandboxId}-${chunk.seq}`} className={`v3-term-line v3-term-${chunk.stream}`}>
                {chunk.stream === 'cmd' ? <><span className="v3-term-prompt">$</span> {chunk.text.replace(/^\$ /, '')}</> : chunk.text}
              </div>
            ))}
            {output.length === 0 && <div className="v3-term-line v3-muted">还没有输出。</div>}
            {stats?.truncated && <div className="v3-term-line v3-term-note">中间已省略较早输出；完整输出保留在留存记录里。</div>}
            {sandbox.state === 'ready' && <span className="v3-cursor" aria-hidden="true" />}
          </div>
          {unseen && !stick && <Button kind="ghost" onClick={() => { setStick(true); setUnseen(false); }}>有新输出 ↓</Button>}
        </div>
      )}
      {view === 'files' && (
        <div className="v3-diff" data-testid="diff">
          {(diff?.files ?? []).length === 0 && <div className="v3-empty">相对基线还没有文件改动。</div>}
          {(diff?.files ?? []).map((file) => (
            <div key={file.path} className="v3-diff-file">
              <div className="v3-diff-head"><span className="v3-mono">{file.path}</span><span className="v3-tiny">+{file.additions} −{file.deletions}{file.binary ? '（二进制）' : ''}</span></div>
              <pre className="v3-diff-body">{filePatch(diff?.patch ?? '', file.path)}</pre>
            </div>
          ))}
          {diff?.truncated && <p className="v3-tiny">改动较大，已截断。</p>}
        </div>
      )}
      {view === 'browser' && session.p1Features?.observations && <div className="v3-browser" data-testid="browser">
        <ObservationEvidencePanel taskId={session.task.id} projectId={session.task.projectId ?? null} refreshKey={session.task.version} />
      </div>}
      {view === 'browser' && !session.p1Features?.observations && (
        <div className="v3-browser" data-testid="browser">
          {observations === null ? <div className="v3-skeleton" aria-busy="true"><span /><span /></div>
            : observations.length === 0 ? <div className="v3-empty">还没有读取过页面。</div>
              : observations.map((observation) => (
                <div key={observation.id} className="v3-browser-shot">
                  <div className="v3-browser-bar"><span className="v3-mono v3-ellipsis">{observation.url}</span><Time value={observation.capturedAt} /></div>
                  <pre className="v3-browser-text">{observation.text.slice(0, 4000)}</pre>
                </div>
              ))}
          <p className="v3-note">{copy.browserNote}</p>
        </div>
      )}
      <p className="v3-note v3-sandbox-note">{copy.sandboxNote}</p>
    </div>
  );
}

/** 从 unified diff 里取出单个文件的片段（复核 F9：不再对整份补丁做行首过滤）。 */
function filePatch(patch: string, path: string): string {
  const blocks = patch.split(/^diff --git /m).slice(1);
  const block = blocks.find((item) => item.includes(` a/${path} `) || item.includes(` b/${path}`));
  if (!block) return '';
  return block.split('\n').filter((line, index) => index === 0 || !line.startsWith('index ') && !line.startsWith('---') && !line.startsWith('+++')).slice(0, 200).join('\n');
}
