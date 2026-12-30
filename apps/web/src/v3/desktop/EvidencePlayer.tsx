import { useEffect, useState } from 'react';
import type { DesktopCase, DesktopCheck, DesktopMap, DesktopProof, DesktopRun, DesktopStep } from '@starmeta-ai/contracts/rd/browser';
import { rdFetch } from '../../rd-transport';
import { Button, Dialog } from '../ui';
import './desktop.css';

export const endpoint = (project: string) => '/api/projects/' + encodeURIComponent(project) + '/desktop';
export const short = (hash: string) => hash.replace(/^sha256:/, '').slice(0, 8);
export const stamp = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false });
export const labels = { reproduced: '已复现', not_reproduced: '未复现', blocked: '受阻', rework: '退回返工', exhausted: '达到返工上限', pass: '独立验收通过' };
const checkLabels = { pass: '通过', fail: '未通过', blocked: '受阻' };
const phase = { map: '地图走查', reproduce: '自主复现', verify: '独立验收', confirm: '反例复查' };

export function Outcome({ result }: { result: DesktopCheck['outcome'] | undefined }) {
  return <span className="sd-tag" data-outcome={result}>{result ? checkLabels[result] : '未执行'}</span>;
}

// Fetch through the same authenticated transport as the work item. Blob URLs
// never hold credentials and must not remain reachable after changing steps.
export function Frame({ project, step }: { project: string; step: DesktopStep }) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let src: string | undefined;
    void rdFetch(endpoint(project) + '/images/' + encodeURIComponent(step.image), { signal: controller.signal })
      .then(async res => {
        if (!res.ok || res.headers.get('content-type')?.split(';')[0] !== 'image/png') throw new Error();
        const image = await res.blob();
        if (!controller.signal.aborted) {
          src = URL.createObjectURL(image);
          setUrl(src);
        }
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => { controller.abort(); if (src) URL.revokeObjectURL(src); };
  }, [project, step.image]);
  return failed ? <span role="alert">截图无法读取，请核对权限或文件完整性</span> :
    url ? <img src={url} alt={step.action + '，' + step.observed} onError={() => setFailed(true)} /> :
      <span role="status">正在读取截图…</span>;
}

function Receipt({ proof, map, run }: { proof: DesktopProof; map: DesktopMap; run?: DesktopRun | undefined }) {
  return <details className="sd-receipt">
    <summary>核对版本与模型回执 · {short(proof.sha)} · DSH {proof.dsh}</summary>
    <dl>
      <dt>地图版本</dt><dd>{map.revision}</dd>
      <dt>实际提交</dt><dd>{proof.sha}</dd>
      <dt>窗口环境</dt><dd>{proof.host} · 插件 {proof.plugin} · Electron {proof.electron} · {proof.arch} · PID {proof.processId}</dd>
      <dt>配置目录摘要</dt><dd>{proof.profile}</dd>
      <dt>客户端摘要</dt><dd>{proof.client}</dd>
      <dt>加载字节摘要</dt><dd>{proof.loaded}</dd>
      <dt>插件响应摘要</dt><dd>{proof.response}</dd>
      <dt>验收时间</dt><dd>{stamp(proof.startedAt)} 至 {stamp(proof.endedAt)}</dd>
      {proof.turn && <>
        <dt>窗口对话</dt><dd>{proof.turn.model} · {proof.turn.marker}</dd>
        <dt>请求编号</dt><dd>{proof.turn.requestId}</dd>
        <dt>会话摘要</dt><dd>{proof.turn.session}</dd>
        <dt>请求摘要</dt><dd>{proof.turn.request}</dd>
        <dt>回复摘要</dt><dd>{proof.turn.reply}</dd>
      </>}
      {(run?.rounds ?? [map.discovery]).map(r => <div className="sd-model" key={r.id}>
        <dt>{{ map: '源码定位', match: '入口匹配', probe: '验收设计', judge: '模型判断' }[r.role]}</dt>
        <dd>{r.summary}<br />{r.model} · 会话 {r.id}
          {r.receipt && <><br />请求编号 {r.receipt.requestId}<br />请求 {r.receipt.request}<br />响应 {r.receipt.response}</>}</dd>
      </div>)}
    </dl>
  </details>;
}

type PlayerProps = { map: DesktopMap; proof: DesktopProof; previous?: DesktopProof | undefined; run?: DesktopRun | undefined; initial?: DesktopCase | undefined };

export function EvidencePlayer({ map, proof, run, previous, initial }: PlayerProps) {
  const checks = map.routes.flatMap(route => proof.checks.filter(check => check.id === route.id));
  const [selected, setSelected] = useState<DesktopCase>(initial ?? checks[0]!.id);
  const [index, setIndex] = useState(0);
  const [playing, play] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [compare, setCompare] = useState(false);
  const check = checks.find(c => c.id === selected) ?? checks[0]!;
  const route = map.routes.find(r => r.id === check.id)!;
  const step = check.steps[index];
  const reference = previous?.checks.find(c => c.id === check.id)?.steps[index];
  const last = index === check.steps.length - 1;
  const count = checks.reduce((sum, c) => sum + c.steps.length, 0);
  const move = (i: number) => { play(false); setIndex(i); };
  useEffect(() => {
    if (!playing) return;
    if (!step || last) { play(false); return; }
    const timer = window.setTimeout(() => setIndex(i => i + 1), 2100);
    return () => window.clearTimeout(timer);
  }, [playing, step, last]);

  function picture(item: DesktopStep, forProof: DesktopProof) {
    return <figure>
      {compare && reference && <figcaption>{phase[forProof.phase]} · {short(forProof.sha)}</figcaption>}
      <Frame project={map.projectId} step={item} key={item.image} />
      {compare && reference && <figcaption>{item.observed}</figcaption>}
    </figure>;
  }
  const pictures = <div className="sd-screen" data-split={Boolean(compare && reference)}>
    {compare && reference && previous && picture(reference, previous)}
    {step && picture(step, proof)}
  </div>;
  return <div className="sd-player">
    <aside aria-label="操作路径">
      <div className="sd-overline">{phase[proof.phase]} · {checks.length} 条路径 · {count} 步</div>
      {checks.map(c => <button type="button" key={c.id} aria-pressed={check.id === c.id} onClick={() => {
        setSelected(c.id); move(0); setCompare(false);
      }}>
        <span><small>{c.id}</small> <Outcome result={c.outcome} /></span>
        <strong>{map.routes.find(r => r.id === c.id)?.title}</strong>
        <span>{c.steps.length} 步 · {c.actual}</span>
      </button>)}
      <details><summary>前置条件和源码</summary>{route.prerequisite}<code>{route.source}</code></details>
    </aside>
    <section aria-label="桌面操作实录">
      <div className="sd-controls">
        <strong>{check.id} · {route.title}</strong>
        <div>
          {reference && <Button kind="ghost" onClick={() => setCompare(!compare)}>{compare ? '退出对比' : '与上一版对比'}</Button>}
          {step && <Button onClick={() => setZoom(true)}>放大截图</Button>}
        </div>
      </div>
      {step ? <>
        {pictures}
        <div className="sd-scrub">
          <Button onClick={() => { if (last) setIndex(0); play(!playing); }} disabled={check.steps.length < 2}>{playing ? '暂停' : last ? '重播' : '播放'}</Button>
          <div className="sd-steps">{check.steps.map((s, i) =>
            <button key={i} type="button" aria-label={`第 ${i + 1} 步，${s.action}`} title={s.action}
              aria-pressed={index === i} data-past={i < index} onClick={() => move(i)}>{i + 1}</button>)}</div>
          <Button disabled={index === 0} onClick={() => move(index - 1)}>上一步</Button>
          <Button disabled={last} onClick={() => move(index + 1)}>下一步</Button>
        </div>
        <div aria-live="polite" className="sd-observe">
          <strong>{index + 1}/{check.steps.length} · {step.action}</strong>
          <span>{step.observed}</span>
          <small title={step.image}>{stamp(step.at)} · PNG · {short(step.image)}</small>
        </div>
        <Dialog open={zoom} title={step.action} onClose={() => setZoom(false)} size="lg" testId="desktop-zoom">{pictures}</Dialog>
      </> : <div role="alert" className="v3-error">{check.actual}</div>}
      <div className="sd-expected"><b>预期</b> {route.expected}</div>
      <Receipt proof={proof} map={map} run={run} />
    </section>
  </div>;
}
