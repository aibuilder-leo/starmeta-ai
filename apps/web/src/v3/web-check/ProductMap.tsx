import { useEffect, useRef, useState } from 'react';
import type { WebCheckView, WebMap, WebRoute, WebWalk } from '@starmeta-ai/contracts/rd/browser';
import { post, rd } from '../http';
import { Dialog } from '../ui';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { endpoint, outcome, Playback, Receipts, rules, short, Shot, statuses, stepLabels } from './Evidence';
import './product-map.css';

function group(route: WebRoute, map: WebMap) {
  const controls = route.actions.map(([key]) => map.controls.find(c => c.key === key)!);
  return controls.find(c => c.group)?.group || controls.find(c => c.role === 'combobox')?.name ||
    controls.find(c => c.role === 'textbox')?.name || (controls[0]?.role === 'link' ? '页面导航' : '交互入口');
}

export function ProductMap({ project }: { project: { id: string; name: string } }) {
  const path = endpoint(project.id);
  const [view, update] = useState<WebCheckView>();
  const [historyId, history] = useState('');
  const [retry, refresh] = useState(0);
  const [error, alert] = useState('');
  const [pending, submit] = useState(false);
  const [employee, assign] = useState('');
  const [selection, select] = useState<string[]>([]);
  const [mode, display] = useState<'tree' | 'list'>('tree');
  const [filter, search] = useState('');
  const [state, setState] = useState('');
  const [follow, track] = useState(false);
  const [focus, pick] = useState('');
  const [playback, play] = useState<string>();
  const [repair, allow] = useState(false);
  const [sheet, open] = useState<'discover' | 'run' | 'sources'>();
  const panel = useRef<HTMLDivElement>(null);
  const run = view?.current;
  const busy = run?.status === 'running';
  const map = view?.map;
  const stale = !!view?.sha && !!map && view.sha !== map.sha;
  const actor = view?.employees.find(e => e.id === (employee || run?.employeeId)) ?? view?.employees[0];
  const walks = run?.mapRevision === map?.revision ? run?.passes.flatMap(p => p.walks) ?? [] : [];
  const walkFor = (id: string) => walks.findLast(w => w.route === id && !w.variant);
  const routes = map?.routes.filter(r => (!state || state === (walkFor(r.id)?.outcome ?? 'unseen')) &&
    (r.title + r.goal).toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
  const active = routes.find(r => r.id === focus) ?? routes[0];
  const sample = active && (walks.find(w => w.route === active.id && w.id === playback) ?? walkFor(active.id));
  const shown = sample && run?.passes.find(p => p.walks.some(w => w.id === sample.id));
  const proposed = shown && run?.candidates.find(c => c.sha === shown.sha);
  const enabled = view?.enabled && !historyId && !pending && !busy && !!actor;

  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    let timer: number | undefined;
    void rd<WebCheckView>(path + (historyId ? '?run=' + encodeURIComponent(historyId) : ''), { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        update(data); alert('');
        if (data.current?.status === 'running' || data.follow) {
          timer = window.setTimeout(() => refresh(i => i + 1), data.current?.status === 'running' ? 3000 : 60000);
        }
      }).catch(e => { if (!controller.signal.aborted) { update(undefined); alert(e.message); } });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, historyId, retry, pending]);
  useEffect(() => { select([]); play(undefined); pick(''); search(''); setState(''); allow(false); track(false); open(undefined); }, [map?.revision, historyId]);

  const apply = async (action: 'discover' | 'run' | 'stop' | 'unfollow') => {
    if (pending || !view) return;
    submit(true); alert('');
    try {
      const data = await post<WebCheckView>(path, action === 'unfollow' ? { action, runId: view.follow?.runId } :
        action === 'stop' ? { action, runId: run?.id } :
        { action, employeeId: actor?.id, sha: view.sha, confirmed: true, ...(action === 'run' ? {
          scope: selection, follow: follow || undefined, repair: !!actor?.repair && repair, revision: map?.revision } : {}) }, true);
      update(data); open(undefined); play(undefined); allow(false); track(false);
    } catch (e) { alert((e as Error).message); open(undefined); }
    finally { submit(false); }
  };
  const show = (walk: WebWalk) => {
    search(''); setState(''); pick(walk.route); play(walk.id);
    panel.current?.scrollIntoView({ block: 'nearest' });
  };
  const art = (r: WebRoute) => {
    const walk = walkFor(r.id);
    return <div key={r.id} className="wc-path" data-active={active?.id === r.id}>
      <input type="checkbox" checked={selection.includes(r.id)} aria-label={'走查 ' + r.title} disabled={!enabled || selection.length >= 5 && !selection.includes(r.id)}
        onChange={e => select(e.target.checked ? [...selection, r.id] : selection.filter(id => id !== r.id))}/>
      <button onClick={() => { pick(r.id); play(undefined); }} aria-pressed={r.id === active?.id}>
        <strong>{r.title}</strong>
        <small><span data-state={walk?.outcome}>{outcome(walk)}</span> · {r.actions.length} 步</small>
      </button>
    </div>;
  };
  const summary = <div className="wc-flex">
    <h2>用户路径 <code>{map?.routes.length ?? 0}</code></h2>
    <button onClick={() => open('sources')}>建图依据</button>
    <div className="wc-switch">{(['tree', 'list'] as const).map(k =>
      <button key={k} onClick={() => display(k)} aria-pressed={mode === k}>{k === 'tree' ? '地图' : '列表'}</button>)}</div>
  </div>;
  return <div className="wc">
    <div className="wc-heading"><div><h2>产品地图</h2>
      <p>{project.name} · {view?.sha ? (view.source === 'github' ? 'GitHub 主干 ' : '登记检出 ') + short(view.sha) : 'Web 自我走查'}</p></div>
      <div className="wc-flex">
        {view?.current && <select aria-label="历史走查" value={historyId} onChange={e => history(e.target.value)}>
          <option value="">最新记录</option>
          {[view.current, ...view.history].map(r => <option value={r.id} key={r.id}>
            {new Date(r.startedAt).toLocaleString('zh-CN', { hour12: false })} · {statuses[r.status]}</option>)}
        </select>}
        {historyId ? <button onClick={() => history('')}>回到最新</button> :
          busy ? <button disabled={pending} onClick={() => void apply('stop')}>停止本次运行</button> :
          <><button disabled={!enabled} onClick={() => open('discover')}>{map ? '重新建图' : '自动建图'}</button>
            {map && <button className="wc-primary" disabled={!enabled || !selection.length} onClick={() => open('run')}>
              走查所选路径{selection.length ? ' · ' + selection.length : ''}</button>}</>}
      </div>
    </div>
    {error && <div className="wc-bar" role="alert">{error}<button onClick={() => refresh(i => i + 1)}>刷新</button></div>}
    {view?.reason && <p className="wc-bar" role="status">{view.reason}</p>}
    {view?.follow && !historyId && <div className="wc-bar" role="status">
      <b>变更复查中</b> 只读 · 还可复查 {view.follow.remaining} 个新提交 ·
      {new Date(view.follow.until).toLocaleTimeString('zh-CN')} 到期
      <button disabled={pending} onClick={() => void apply('unfollow')}>关闭变更复查</button>
    </div>}
    {run && <div className="wc-bar" role="status">{run.triggeredBy && <span>变更触发</span>}<b data-state={run.status}>{statuses[run.status]}</b>{run.message}
      <code title={run.sha}>基线 {short(run.sha)}</code>{view?.sha && view.sha !== run.sha && <span>历史提交</span>}</div>}
    {stale && <p className="wc-bar">这是旧版地图，请只参考与当前提交一致的实测结果。如果页面入口有变化，请重新建图。</p>}
    {view && !map && <div className="wc-panel wc-empty"><WorkspaceIcon name="compass" size={36}/>
      <h3>{busy ? '正在构建第一张地图' : '从仓库和隔离预览发现用户路径'}</h3>
      <p>从已有测试推断入口，启动真实浏览器识别交互，再由模型整理路径。建图不会派发修复任务。</p>
      <div><span>1 读取当前提交</span><span>2 实拍入口</span><span>3 确认路径与预期</span></div></div>}
    {map && <div className="wc-grid">
      <div className="wc-panel">
        <div className="wc-head">{summary}
          <div className="wc-flex"><input type="search" value={filter} aria-label="搜索路径" placeholder="搜索路径" onChange={e => search(e.target.value)}/>
            <select aria-label="按结果筛选" value={state} onChange={e => setState(e.target.value)}>
              <option value="">全部状态</option><option value="unseen">待验证</option><option value="pass">通过</option>
              <option value="fail">未通过</option><option value="blocked">受阻</option></select>
            <button disabled={!enabled} onClick={() => select(selection.length ? [] : routes.slice(0, 5).map(r => r.id))}>
              {selection.length ? '取消选择' : routes.length > 5 ? '选前 5 条' : '选择全部'}</button>
            <small>{map.controls.filter(c => c.blocked).length} 个入口受限</small></div></div>
        <div className={'wc-' + mode}>
          {!routes.length && <p>没有匹配的路径</p>}
          {mode === 'list' ? routes.map(art) : [...new Set(routes.map(r => group(r, map)))].map(name => {
            const nodes = routes.filter(r => group(r, map) === name);
            const image = nodes.map(r => walkFor(r.id)?.frames.at(-1)?.image).find(Boolean);
            return <div className="wc-branch" key={name}>
              <div className="wc-root">
                <Shot project={project.id} address={image ?? map.entry} label={image ? name + '实拍' : '建图首屏'}/>
                <strong>{name}</strong><small>{nodes.length}</small>
              </div>
              <div className="wc-nodes">{nodes.map(art)}</div>
            </div>;
          })}
        </div>
        <div className="wc-foot"><code>地图 {short(map.revision)} · 基线 {short(map.sha)}</code>
          <small>本次实测 {new Set(walks.filter(w => w.outcome !== 'blocked').map(w => w.route)).size} / {map.routes.length}</small></div>
      </div>
      <div className="wc-panel wc-detail" ref={panel}>
        {shown && <div className="wc-flex"><small>
          {proposed ? '候选 ' + proposed.attempt + ' · 尚未合入' : shown.phase === 'replay' ? '独立复现' : '基线走查'}
          {sample?.variant ? ' · 变体' : ''}</small><code title={shown.sha}>{short(shown.sha)}</code></div>}
        {active && <><Playback key={sample?.id ?? active.id} map={map} project={project.id} route={active} walk={sample}/>
          <button disabled={!enabled} onClick={() => { select([active.id]); open('run'); }}>走查这条路径</button></>}
      </div>
    </div>}
    {run && <Receipts run={run} onWalk={show}/>}
    <Dialog open={!!sheet} title={sheet === 'sources' ? '建图依据' : sheet === 'run' ? '确认走查范围' : '自动生成产品地图'}
      size="md" onClose={() => open(undefined)}>
      <div className="wc wc-confirm">
        {sheet === 'sources' && map ? <>
          <p>{map.discovery.summary}</p>
          <code>{map.preview} · {map.entryPath} · {map.sha}</code>
          <h3>受限入口</h3><p>{map.controls.filter(c => c.blocked).map(c => c.name).join('、') || '未识别到受限入口'}</p>
          <h3>仓库依据</h3>{map.sources.map(s => <div key={s}><code>{s}</code></div>)}
        </> : <>
          <strong>{project.name} · {short(view?.sha ?? '')}</strong>
          <p>只在无外网、无业务凭证的独立沙箱中运行仓库预览。浏览器拦截写请求，模型只接收筛选后的页面和源码信息。</p>
          <label>执行员工 <select value={actor?.id ?? ''} disabled={sheet === 'run'} onChange={e => assign(e.target.value)}>
            {view?.employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label>
          {sheet === 'run' && map && <>
            <p>请逐条核对动作与预期。只有确认的路径才会执行。</p>
            {selection.map(id => map.routes.find(r => r.id === id)).map(r => r &&
              <div className="wc-rule" key={r.id}><strong>{r.title}</strong><p>{stepLabels(r, map).join(' → ')}</p>
                <p>{r.goal} · {rules(r, map).join('、')}</p></div>)}
            <label><input type="checkbox" disabled={!actor?.repair} checked={repair} onChange={e => allow(e.target.checked)}/>
              同一反例复现两次后，允许生成修复补丁和最多两次自动返工</label>
            <label><input type="checkbox" checked={follow} onChange={e => track(e.target.checked)}/>
              检测到更新时只读复查所选路径，每 5 分钟检查一次，1 小时内最多 3 个新提交</label>
            <p>每次运行最多 30 分钟、18 次模型调用。新计划、退出登录或撤销授权将停止复查。</p>
            <p>验收会换一个独立环境和全新会话，重新打开页面操作。验收通过后仍需人工审查，不会自动合入或部署。</p>
          </>}
          <div className="wc-flex"><button onClick={() => open(undefined)}>取消</button>
            <button className="wc-primary" disabled={!enabled} onClick={() => void apply(sheet === 'run' ? 'run' : 'discover')}>
              {sheet === 'run' ? '确认并开始走查' : '开始建图'}</button></div>
        </>}
      </div>
    </Dialog>
  </div>;
}
