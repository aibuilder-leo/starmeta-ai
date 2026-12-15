import { useEffect, useRef, useState } from 'react';
import { parsePatch } from './diff';
import { DiffView } from './DiffView';
import { api } from '../api';
import { followSandboxOutput, workOutputOf } from './sandbox-output';
import { copy } from '../copy';
import type { SandboxDiffView, SandboxOutputPage, V3Session } from '../types';
import { Button, Dot, Segmented, Time } from '../ui';
import { ObservationEvidencePanel } from './ObservationEvidencePanel';

export interface SandboxFocus { view: 'terminal' | 'files'; path?: string; nonce: number }

export function SandboxPanel({ session, focus }: { session: V3Session; focus?: SandboxFocus | undefined }) {
  const source = workOutputOf(session);
  return <SandboxContent key={JSON.stringify([session.task.id, session.task.runId, source?.sandbox.id, source?.afterSeq])}
    session={session} focus={focus} source={source} />;
}

function SandboxContent({ session, focus, source }: {
  session: V3Session; focus?: SandboxFocus; source: ReturnType<typeof workOutputOf>;
}) {
  const sandboxes = session.session.sandboxes;
  const [sandboxId, setSandboxId] = useState(source?.sandbox.id ?? '');
  const [view, setView] = useState<'terminal' | 'files' | 'browser'>('terminal');
  const [output, setOutput] = useState<SandboxOutputPage['chunks']>([]);
  const [truncated, setTruncated] = useState(false);
  const [diff, setDiff] = useState<SandboxDiffView | null>(null);
  const [observations, setObservations] = useState<Array<{ id: string; systemId: string; url: string; capturedAt: string; text: string }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [stick, setStick] = useState(true);
  const [unseen, setUnseen] = useState(false);
  const [diffOpenOverride, setDiffOpenOverride] = useState<{ open: boolean; nonce: number }>();
  const sandbox = sandboxes.find((item) => item.id === sandboxId);
  const afterSeq = sandboxId === source?.sandbox.id ? source.afterSeq : 0;
  const live = sandbox?.state === 'ready' && ['running', 'understanding', 'verifying', 'waiting', 'queued'].includes(session.task.state);
  const analysis = session.task.workKind === 'analysis';

  useEffect(() => { if (focus) setView(focus.view); }, [focus]);
  useEffect(() => {
    if (!focus?.path || view !== 'files' || !diff) return;
    document.getElementById(diffAnchor(focus.path))?.scrollIntoView({ block: 'start' });
  }, [focus, view, diff]);
  useEffect(() => { setUnseen(false); setStick(true); }, [sandboxId]);

  // 首次加载 + SSE 续读：只追加 seq 更大的分片，不从头重复拉取（复核 F8）。
  useEffect(() => {
    if (!sandboxId) return;
    const controller = new AbortController();
    setOutput([]); setTruncated(false);
    setError(null);
    void followSandboxOutput(session.task.id, sandboxId, afterSeq, live, (chunks, omitted) => {
      setOutput(previous => [...previous, ...chunks]);
      if (omitted) setTruncated(true);
      if (chunks.length) setUnseen(true);
    }, controller.signal).catch((readError) => {
      if (controller.signal.aborted) return;
      setOutput([]);
      setError(readError instanceof Error ? readError.message : '读取失败');
    });
    return () => controller.abort();
  }, [sandboxId, session.task.id, afterSeq, live]);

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
        <span className="v3-mono">{sandbox.purpose === 'verify' ? '验证沙箱' : sandbox.id === source?.sandbox.id ? '本轮工作沙箱' : '历史工作沙箱'}</span>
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
            <TerminalBlocks output={output} />
            {output.length === 0 && <div className="v3-term-line v3-muted">还没有输出。</div>}
            {truncated && <div className="v3-term-line v3-term-note">中间已省略较早输出。</div>}
            {live && <span className="v3-cursor" aria-hidden="true" />}
          </div>
          {unseen && !stick && <Button kind="ghost" onClick={() => { setStick(true); setUnseen(false); }}>有新输出 ↓</Button>}
        </div>
      )}
      {view === 'files' && (
        <div className="v3-diff" data-testid="diff">
          {(diff?.files ?? []).length === 0 && <div className="v3-empty">相对基线还没有文件改动。</div>}
          {(diff?.files ?? []).length > 1 && (
            <div className="v3-hstack v3-diff-toolbar">
              <span className="v3-tiny v3-grow">{diff!.files.length} 个改动文件</span>
              <Button kind="ghost" onClick={() => setDiffOpenOverride({ open: true, nonce: Date.now() })}>全部展开</Button>
              <Button kind="ghost" onClick={() => setDiffOpenOverride({ open: false, nonce: Date.now() })}>全部折叠</Button>
            </div>
          )}
          {(() => {
            const parsed = new Map(parsePatch(diff?.patch ?? '').map((file) => [file.path, file]));
            return (diff?.files ?? []).map((file) => <DiffView key={file.path} id={diffAnchor(file.path)} active={focus?.path === file.path}
              openOverride={diffOpenOverride}
              file={parsed.get(file.path) ?? { path: file.path, rows: [], additions: file.additions, deletions: file.deletions }}
              binary={file.binary} stats={file} />);
          })()}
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

export const diffAnchor = (path: string) => 'v3-diff-' + encodeURIComponent(path);

type Chunk = SandboxOutputPage['chunks'][number];
const failedOutput = /STARMATE_RESULT passed=\d+ failed=[1-9]|exit(?:ed with)? code[: ]+[1-9]|退出码 [1-9]/i;

/** 终端按命令分块（T17）：块头显示命令与输出行数；默认只展开最后一块；疑似失败的块头标红；可复制本块。 */
function TerminalBlocks({ output }: { output: Chunk[] }) {
  const blocks: Array<{ key: string; command: string | null; lines: Chunk[] }> = [];
  for (const chunk of output) {
    if (chunk.stream === 'cmd' || !blocks.length) blocks.push({ key: `${chunk.sandboxId}-${chunk.seq}`, command: chunk.stream === 'cmd' ? chunk.text.replace(/^\$ /, '') : null, lines: [] });
    if (chunk.stream !== 'cmd') blocks[blocks.length - 1]!.lines.push(chunk);
  }
  return <>{blocks.map((block, index) => <TerminalBlock key={block.key} block={block} last={index === blocks.length - 1} />)}</>;
}

function TerminalBlock({ block, last }: { block: { command: string | null; lines: Chunk[] }; last: boolean }) {
  const [open, setOpen] = useState(last);
  useEffect(() => { if (last) setOpen(true); }, [last]);
  const failed = block.lines.some((line) => failedOutput.test(line.text));
  const copyBlock = () => { void navigator.clipboard?.writeText([block.command ? '$ ' + block.command : '', ...block.lines.map((line) => line.text)].filter(Boolean).join('\n')); };
  return <div className={`v3-term-block${failed ? ' v3-term-block-failed' : ''}`} data-testid="terminal-block">
    {block.command !== null && <div className="v3-term-block-head">
      <button type="button" className="v3-term-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className="v3-term-line v3-term-cmd"><span className="v3-term-prompt">$</span> {block.command}</span>
      </button>
      <span className="v3-term-meta">{failed ? '失败 · ' : ''}{block.lines.length} 行</span>
      <button type="button" className="v3-term-copy" onClick={copyBlock}>复制本块</button>
    </div>}
    {(open || block.command === null) && block.lines.map((chunk) => (
      <div key={`${chunk.sandboxId}-${chunk.seq}`} className={`v3-term-line v3-term-${chunk.stream}`}>{chunk.text}</div>
    ))}
  </div>;
}
