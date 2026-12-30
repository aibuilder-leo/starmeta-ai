import { useEffect, useState } from 'react';
import type { WebMap, WebRoute, WebRun, WebWalk } from '@starmeta-ai/contracts/rd/browser';
import { rdFetch } from '../../rd-transport';
import { Dialog } from '../ui';

export const short = (s: string) => s.replace(/^sha256:/, '').slice(0, 8);
export const endpoint = (id: string) => '/api/projects/' + encodeURIComponent(id) + '/web-check';
const file = (id: string, hash: string) => endpoint(id) + '/evidence/' + encodeURIComponent(hash);
const at = (stamp: string) => new Date(stamp).toLocaleString('zh-CN', { hour12: false });
export const statuses = { running: '执行中', draft: '待确认', passed: '走查通过', reproduced: '已复现', review: '待审查',
  blocked: '已受阻', stopped: '已停止', failed: '已停止返工' };
const phases = { discover: '建图', walk: '首次走查', replay: '独立复现', verify: '独立验收' };
const roles = { map: '建图', locate: '定位', repair: '修复', judge: '独立验收' };
const decisions = { checking: '验收中', accepted: '通过', rejected: '退回返工', blocked: '受阻' };
const result = { pass: '通过', blocked: '受阻', fail: '未通过' };
export const outcome = (walk?: WebWalk) => walk ? result[walk.outcome] : '待验证';
export const stepLabels = (route: WebRoute, map: WebMap) => route.actions.map(([key, op, value]) =>
  ({ click: '点击', select: '选择', fill: '输入', enter: '回车' }[op] + ' · ' +
    map.controls.find(c => c.key === key)?.name + (value ? ' → ' + value : '')));
export const rules = (route: WebRoute, map: WebMap) => route.expect.map(([key, op, value]) =>
  (key === 'page' ? '页面' : map.controls.find(c => c.key === key)?.name) + ' · ' +
  ({ text: '包含', absent: '不含', content: '结果', value: '值', checked: '勾选', selected: '选项', pressed: '选中', visible: '可见' }[op]) +
  ' ' + (value === 'true' ? '是' : value === 'false' ? '否' : value || '空'));

export function Shot({ project, address, label }: { project: string; address: string; label: string }) {
  const [frame, set] = useState<{ address: string; url?: string }>();
  useEffect(() => {
    let url: string | undefined;
    const controller = new AbortController();
    void rdFetch(file(project, address), { signal: controller.signal }).then(async res => {
      if (!res.ok || res.headers.get('content-type')?.split(';')[0] !== 'image/jpeg') throw Error();
      const blob = await res.blob();
      if (!controller.signal.aborted) { url = URL.createObjectURL(blob); set({ address, url }); }
    }).catch(() => { if (!controller.signal.aborted) set({ address }); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [project, address]);
  return frame?.address !== address ? <span>正在读取画面…</span> : frame.url ?
    <img src={frame.url} alt={label}/> : <span role="alert">无法读取证据</span>;
}

export function Playback({ project, map, route, walk }: { project: string; map: WebMap; route: WebRoute; walk?: WebWalk }) {
  const frames = walk?.frames ?? [{ at: map.at, action: '建图时的入口实拍', image: map.entry, observations: [] }];
  const [page, show] = useState(frames.length - 1);
  const [playing, play] = useState(false);
  const [zoom, expand] = useState(false);
  const index = Math.min(page, frames.length - 1);
  const frame = frames[index]!;
  useEffect(() => {
    if (!playing) return;
    const handle = window.setTimeout(() => {
      if (index < frames.length - 1) show(index + 1);
      else play(false);
    }, 1500);
    return () => window.clearTimeout(handle);
  }, [playing, index, frames.length]);
  const player = <>
    <div className="wc-track">
      <span>{index + 1} / {frames.length}</span>
      <input aria-label="回放步骤" type="range" min={0} max={frames.length - 1} value={index}
        disabled={frames.length === 1} onChange={e => { play(false); show(Number(e.target.value)); }}/>
      <button disabled={!index} aria-label="上一步" onClick={() => { play(false); show(index - 1); }}>‹</button>
      <button disabled={frames.length === 1} aria-label={playing ? '暂停回放' : '播放步骤'}
        onClick={() => { if (!playing && index === frames.length - 1) show(0); play(!playing); }}>{playing ? 'Ⅱ' : '▶'}</button>
      <button aria-label="下一步" disabled={index === frames.length - 1} onClick={() => { play(false); show(index + 1); }}>›</button>
    </div>
    <strong className="wc-action">{frame.action}</strong>
  </>;
  return <>
    <div className="wc-flex"><code>{route.id.toUpperCase()}</code><span data-state={walk?.outcome}>{outcome(walk)}</span></div>
    <h3>{route.title}</h3>
    <button className="wc-picture" aria-label="放大浏览器实拍" onClick={() => expand(true)}>
      <Shot project={project} address={frame.image} label={frame.action}/><b>↗</b>
    </button>
    {player}
    {walk?.note && <div role="alert">{walk.note}</div>}
    <div className="wc-rule"><strong>验收标准</strong><p>{route.goal}</p>
      {walk ? frames.at(-1)?.observations.map((o, n) =>
        <div data-state={o.ok ? 'pass' : 'fail'} key={n}>{o.ok ? '✓' : '×'} {o.check} · {o.actual || '空'}
          {!o.ok && <div>预期 {o.expected || '空'}</div>}</div>) :
        <><ol>{stepLabels(route, map).map((s, n) => <li key={n}>{s}</li>)}</ol><p>{rules(route, map).join('、')}</p></>}
    </div>
    <small title={frame.image}>{at(frame.at)} · SHA-256 {short(frame.image)}</small>
    <Dialog open={zoom} title={route.title} onClose={() => expand(false)} size="lg">
      <div className="wc wc-zoom"><Shot project={project} address={frame.image} label={frame.action}/>{player}
        <code>{frame.image}</code></div>
    </Dialog>
  </>;
}

function Patch({ project, address }: { project: string; address: string }) {
  const [error, fail] = useState(false);
  const download = async () => {
    fail(false);
    try {
      const res = await rdFetch(file(project, address));
      if (!res.ok || !res.headers.get('content-type')?.includes('octet-stream')) throw Error();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await res.blob()); a.download = 'web-' + short(address) + '.patch'; a.click();
      window.setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch { fail(true); }
  };
  return <><button onClick={() => void download()}>下载补丁</button>{error && <span role="alert">没能下载补丁，请重试。</span>}</>;
}

export function Receipts({ run, onWalk }: { run: WebRun; onWalk: (walk: WebWalk) => void }) {
  return <section className="wc-panel wc-receipts">
    <div className="wc-flex"><h3>执行记录</h3><span>{at(run.startedAt)}</span></div>
    {run.candidates.map(c => <div className="wc-row" key={c.sha}>
      <strong>第 {c.attempt} 版修改 · {decisions[c.status]}</strong>
      <code title={c.sha}>{short(c.sha)}</code><span>{c.files.join('、')}</span><Patch project={run.projectId} address={c.patch}/>
    </div>)}
    {run.passes.map(p => <div key={p.id} className="wc-row">
      <strong>{phases[p.phase]}</strong><code title={p.sha}>{short(p.sha)}</code>
      <span title={p.sandbox}>{p.browser}</span>{p.walks.map(w => <button key={w.id} data-state={w.outcome} onClick={() => onWalk(w)}>
        {w.route.toUpperCase()}{w.variant ? ' 变体' : ''} · {outcome(w)}</button>)}
    </div>)}
    <details><summary>模型回执与运行版本 · {run.calls.length} 次调用</summary>
      <p>运行 {run.id} · 员工 {run.employeeId} / {run.employeeRevision} · 环境 {run.environment}</p>
      {run.worker && <p>浏览器镜像 {run.worker}</p>}
      {run.triggeredBy && <p>变更复查授权来自运行 {run.triggeredBy}</p>}
      {run.passes.map(p => <div key={p.id} className="wc-call"><strong>{phases[p.phase]} · {p.browser}</strong>
        <p>{at(p.startedAt)} 至 {at(p.endedAt)} · 拦截写入 {p.walks.reduce((n, w) => n + w.denied, 0)} 次</p>
        <p>隔离环境 {p.sandbox}</p><p>提交 {p.sha}</p><code>检出包 {p.snapshot}</code></div>)}
      {run.calls.map(c => <div key={c.id} className="wc-call"><strong>{roles[c.role]} · {c.receipt.model}</strong>
        <p>{c.summary}</p><small>会话 {c.id} · 请求 {c.receipt.requestId} · {at(c.at)}</small>
        <p>{c.usage ? '输入 ' + c.usage.input + ' / 输出 ' + c.usage.output + ' 词元' : '未返回用量'} · {c.usage?.costMilli == null ? '无计价回执' : c.usage.costMilli + ' 毫'}</p>
        <code>响应 {c.receipt.response}</code></div>)}
    </details>
  </section>;
}
