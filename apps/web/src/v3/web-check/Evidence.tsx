import { useEffect, useState } from 'react';
import type { WebMap, WebRoute, WebRun, WebWalk } from '@starmeta-ai/contracts/rd/browser';
import { rdFetch } from '../../rd-transport';
import { Dialog } from '../ui';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { states, type Item } from './path-items';

export const short = (s: string) => s.replace(/^sha256:/, '').slice(0, 8);
export const endpoint = (id: string) => '/api/projects/' + encodeURIComponent(id) + '/web-check';
const file = (id: string, hash: string) => endpoint(id) + '/evidence/' + encodeURIComponent(hash);
const at = (stamp: string) => new Date(stamp).toLocaleString('zh-CN', { hour12: false });
export const statuses = { running: '执行中', draft: '待确认', outline: '源码路径', passed: '走查通过', reproduced: '已复现', review: '待审查',
  blocked: '已受阻', stopped: '已停止', failed: '已停止返工' };
const phases = { preview: '候选实拍', discover: '建图', walk: '首次走查', replay: '独立复现', verify: '独立验收' };
const roles = { map: '建图', locate: '定位', repair: '修复', judge: '独立验收' };
const decisions = { checking: '验收中', accepted: '通过', rejected: '退回返工', blocked: '受阻' };
const result = { pass: '通过', blocked: '受阻', fail: '未通过' };
export const outcome = (walk?: WebWalk) => walk ? result[walk.outcome] : '待验证';
export const stepLabels = (route: WebRoute, map: WebMap) => route.actions.map(([key, op, value]) =>
  ({ click: '点击', select: '选择', fill: '输入', enter: '回车' }[op] + ' · ' +
    map.controls.find(c => c.key === key)?.name + (value ? ' → ' + value : '')));
export const rules = (route: WebRoute, map: WebMap) => route.expect.map(([key, op, value]) =>
  (key === 'page' ? '页面' : map.controls.find(c => c.key === key)?.name) + ' · ' +
  ({ section: '定位并看到标题', text: '包含', absent: '不含', content: '结果', results: '结果数', value: '值', checked: '勾选', selected: '选项', pressed: '选中', visible: '可见' }[op]) +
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

const two = (n: number) => String(n).padStart(2, '0');

export function Playback({ project, item, map, phase }: { project: string; item: Item; map?: WebMap; phase?: string }) {
  const { frames, route, walk, restricted, scene } = item;
  const [page, show] = useState(frames.length - 1);
  const [playing, play] = useState(false);
  const [zoom, expand] = useState(false);
  const index = Math.min(page, frames.length - 1);
  const frame = frames[index]!;
  const go = (n: number) => { play(false); show(n); };
  useEffect(() => {
    if (!playing) return;
    const handle = window.setTimeout(() => {
      if (index < frames.length - 1) show(index + 1);
      else play(false);
    }, 1650);
    return () => window.clearTimeout(handle);
  }, [playing, index, frames.length]);
  const player = <>
    {frames.length > 1 && <div className="wc-track">
      <span>{two(index + 1)} <small>/ {two(frames.length)}</small></span>
      <div role="group" aria-label="回放步骤">
        {frames.map((f, i) => <button key={i} data-complete={i < index} aria-current={i === index ? 'step' : undefined}
          title={f.action} aria-label={'画面 ' + (i + 1) + ' ' + f.action} onClick={() => go(i)}/>)}
      </div>
      <button disabled={!index} aria-label="上一步" onClick={() => go(index - 1)}><WorkspaceIcon name="chevron" size={16}/></button>
      <button className="wc-play" aria-label={playing ? '暂停回放' : '播放步骤'}
        onClick={() => { if (!playing && index === frames.length - 1) show(0); play(!playing); }}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
          <path d={playing ? 'M3 2h3v12H3zM10 2h3v12h-3z' : 'M4 2v12l10-6z'}/></svg>
      </button>
      <button disabled={index === frames.length - 1} aria-label="下一步" onClick={() => go(index + 1)}><WorkspaceIcon name="chevron" size={16}/></button>
    </div>}
    <div className="wc-action" aria-live="polite">
      <strong>{frame.action}</strong>
      {frame.state && <p>{frame.state}</p>}
      {frame.observations.map((o, n) => <div data-state={o.ok ? 'pass' : 'fail'} key={n}>
        {o.ok ? '✓' : '×'} {o.check} · {o.actual || '空'}{!o.ok && <span>（预期 {o.expected || '空'}）</span>}</div>)}
      {!walk && !scene && !restricted && route && <p>仅有入口实拍，重新建图可补拍候选步骤。</p>}
    </div>
  </>;
  return <>
    <div className="wc-flex wc-meta">
      {route && <code>{route.id.toUpperCase()}</code>}
      <small title={item.area}>{item.area}</small>
      <span data-state={item.status} className="wc-label">{states[item.status]}</span>
    </div>
    <h3>{item.title}</h3>
    <button className="wc-picture" aria-label="放大浏览器实拍" onClick={() => expand(true)}>
      <Shot project={project} address={frame.image} label={frame.action}/>
      <b><svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.5" aria-hidden>
        <path d="M9 7l5-5m-5 0h5v5M7 9l-5 5m0-5v5h5"/></svg></b>
    </button>
    {player}
    {walk?.note && <p role="alert">{walk.note}</p>}
    <div className="wc-rule">
      {route && map ? <><strong><WorkspaceIcon name="goal" size={16}/>验收标准</strong><p>{route.goal}</p>
        <details><summary>操作与断言 · {route.actions.length} 步</summary>
          <ol>{stepLabels(route, map).map((s, n) => <li key={n}>{s}</li>)}</ol><p>{rules(route, map).join('、')}</p>
        </details></> : restricted ?
        <><strong><WorkspaceIcon name="shield" size={16}/>受限入口</strong>
          <p>仅记录所在页面，没有点击这个控件。外部链接、写入、下载和身份操作均不进入自动走查。</p></> :
        <><strong><WorkspaceIcon name="compass" size={16}/>浏览器观察</strong>
          {scene && index === 1 && scene.labels.length > 0 && <p>{scene.labels.slice(0, 3).join(' · ')}</p>}
          <p>尚未生成可独立核对的预期。仅保留现场，不计入走查结论。</p></>}
      <small title={frame.image}>{phase ?? (route && walk ? '建图实拍' : '隔离预览')} · {at(frame.at)} · {short(frame.image)}</small>
    </div>
    <Dialog open={zoom} title={item.title} onClose={() => expand(false)} size="lg">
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
  return <section id="wc-evidence" className="wc-panel wc-receipts">
    <div className="wc-flex"><h3>执行记录</h3><span>{at(run.startedAt)}</span></div>
    {run.candidates.map(c => <div className="wc-row" key={c.sha}>
      <strong>第 {c.attempt} 版修改 · {decisions[c.status]}</strong>
      <code title={c.sha}>{short(c.sha)}</code><span>{c.files.join('、')}</span><Patch project={run.projectId} address={c.patch}/>
    </div>)}
    {run.passes.map(p => <div key={p.id} className="wc-row">
      <strong>{phases[p.phase]}</strong><code title={p.sha}>{short(p.sha)}</code>
      <span title={p.sandbox}>{p.browser}</span>{p.startupRetries && <span>启动重试 {p.startupRetries} 次</span>}{p.walks.map(w => <button key={w.id} disabled={!run.mapRevision} data-state={p.phase === 'preview' && w.outcome === 'pass' ? 'captured' : w.outcome} onClick={() => onWalk(w)}>
        {w.route.toUpperCase()}{w.variant ? ' 变体' : ''} · {p.phase === 'preview' ? (w.outcome === 'pass' ? '实拍' : w.outcome === 'fail' ? '差异' : '受阻') : outcome(w)}</button>)}
    </div>)}
    <details><summary>模型回执与运行版本 · {run.calls.length} 份回执</summary>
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
