import { useEffect, useRef, useState } from 'react';
import { ancillaryIndex, webMapReadiness, type WebCheckView, type WebWalk } from '@starmeta-ai/contracts/rd/browser';
import { post, rd } from '../http';
import { Dialog } from '../ui';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { endpoint, Playback, Receipts, rules, short, Shot, statuses, stepLabels } from './Evidence';
import { SourcePaths } from './SourcePaths';
import { PathGraph } from './PathGraph';
import { coverage, pathItems, states, type Item } from './path-items';
import './product-map.css';

export function ProductMap({ project }: { project: { id: string; name: string } }) {
  const path = endpoint(project.id);
  const [view, update] = useState<WebCheckView>();
  const [record, selectRecord] = useState({ id: '', route: '' });
  const historyId = record.id;
  const history = (id: string, route = '') => {
    if (id === historyId) return;
    update(undefined);
    selectRecord({ id, route });
  };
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
  const panel = useRef<HTMLElement>(null);
  const run = view?.current;
  const busy = run?.status === 'running';
  const map = !run?.outline && !run?.survey && (!run || run.mapRevision === view?.map?.revision) ? view?.map : undefined;
  const survey = run?.survey ?? map;
  const auxiliary = survey?.site && ancillaryIndex(survey.site.entry);
  const api = survey?.preview === 'asgi';
  const host = survey?.preview === 'dsh';
  const preview = webMapReadiness(map?.samples, api);
  const canWalk = (item: Item) => !!item.route && !preview.blocked.has(item.id);
  const hasPaths = !!map && !auxiliary && map.routes.some(r => !preview.blocked.has(r.id));
  const banner = run?.status === 'draft' && preview.blocked.size ? preview : run;
  const blockedEntry = !survey && run?.status === 'blocked' && run.passes.find(p => p.phase === 'discover' && !p.http)?.entry;
  const recorded = map?.sha ?? run?.sha;
  const stale = view?.sha && recorded && view.sha !== recorded;
  const actor = view?.employees.find(e => e.id === (employee || run?.employeeId)) ?? view?.employees[0];
  const totals = view && run && map && !auxiliary && !historyId && view.sha === map.sha
    ? coverage(map, run, view.history) : [];
  const items = survey ? pathItems(survey, run, map) : [];
  const primary = (item: Item) => map && !host ? !!item.route : !item.restricted;
  const query = filter.trim().toLowerCase();
  const filtered = items.filter(r => (state ? state === r.status : query || primary(r)) &&
    [r.title, r.area, r.route?.goal, r.scene?.labels.join(' '), ...r.frames.map(f => f.http?.path)].join(' ').toLowerCase().includes(query));
  const visible = filtered.find(r => r.id === focus) ?? filtered[0];
  const selected = playback && run?.passes.flatMap(p => p.walks).find(w => w.id === playback);
  const active: Item | undefined = selected && visible && selected.route === visible.id && selected.id !== visible.walk?.id
    ? { ...visible, walk: selected, frames: selected.frames, status: selected.outcome === 'pass' ? 'captured' : selected.outcome } : visible;
  const shown = active?.walk && run?.passes.find(p => p.walks.some(w => w.id === active.walk!.id));
  const proposed = shown && run?.candidates.find(c => c.sha === shown.sha);
  const phase = shown && (proposed ? '候选 ' + proposed.attempt + ' · 未合入' :
    shown.phase === 'replay' ? '独立复现' : shown.phase === 'preview' ? api ? '建图实测' : '建图实拍' : '基线走查');
  const enabled = !!view?.enabled && !historyId && !pending && !busy && !!actor;
  const available = filtered.filter(canWalk);
  const statusesInMap = (Object.keys(states) as Item['status'][]).filter(k => items.some(i => i.status === k));
  const identifier = map?.revision ?? (survey ? run?.id : undefined);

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
  useEffect(() => { select([]); play(undefined); pick(record.route); search(''); setState(''); allow(false); track(false); open(undefined); }, [identifier, record]);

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
  return <div className="wc">
    <div className="wc-heading"><div><h2>产品地图</h2>
      <p>{project.name} · {view?.sha ? (view.source === 'github' ? 'GitHub 主干 ' : '登记检出 ') + short(view.sha) : '产品自我走查'}</p></div>
      <div className="wc-flex">
        {view?.current && <select aria-label="历史走查" value={historyId} onChange={e => history(e.target.value)}>
          <option value="">最新记录</option>
          {[view.current, ...view.history].map(r => <option value={r.id} key={r.id}>
            {new Date(r.startedAt).toLocaleString('zh-CN', { hour12: false })} · {statuses[r.status]}</option>)}
        </select>}
        {historyId ? <button onClick={() => history('')}>回到最新</button> :
          busy ? <button disabled={pending} onClick={() => void apply('stop')}>停止本次运行</button> :
          <><button className={!hasPaths ? 'wc-primary' : ''} disabled={!enabled} onClick={() => open('discover')}>{survey || run?.outline ? '重新建图' : '自动建图'}</button>
            {hasPaths && <button className="wc-primary" disabled={!enabled || !selection.length} onClick={() => open('run')}>
              走查所选路径{selection.length ? ' · ' + selection.length : ''}</button>}</>}
      </div>
    </div>
    {error && <div className="wc-bar" role="alert">{error}<button onClick={() => refresh(i => i + 1)}>刷新</button></div>}
    {!view && !error && <p className="wc-bar" role="status">正在核对仓库、执行员工和当前提交…</p>}
    {view?.reason && <div className="wc-bar" role="status">{view.reason}
      <button disabled={pending} onClick={() => { update(undefined); refresh(i => i + 1); }}>重新检查</button></div>}
    {view?.follow && !historyId && <div className="wc-bar" role="status">
      <b>变更复查中</b> 只读 · 还可复查 {view.follow.remaining} 个新提交 ·
      {new Date(view.follow.until).toLocaleTimeString('zh-CN')} 到期
      <button disabled={pending} onClick={() => void apply('unfollow')}>关闭变更复查</button>
    </div>}
    {run && banner && <div className="wc-bar" role="status">{run.triggeredBy && <span>变更触发</span>}<b data-state={auxiliary ? 'restricted' : banner.status}>{auxiliary ? '历史辅助页面' : statuses[banner.status]}</b>
      {auxiliary ? '该记录仅涉及文档、宣传页或示例，不能代表产品功能。请重新建图。' : banner.message}
      <code title={run.sha}>基线 {short(run.sha)}</code>{view?.sha && view.sha !== run.sha && <span>历史提交</span>}</div>}
    {totals.some(t => t.run.id !== run?.id) && <details className="wc-scope wc-coverage" key={run?.id}>
      <summary><strong>同版累计通过 {totals.filter(t => t.passed).length} / {map?.routes.length}</strong>
        {run?.status === 'passed' && <span>本次通过 {totals.filter(t => t.run.id === run.id && t.passed).length} 条</span>}
        <span>按路径查看记录</span>
      </summary>
      <p>统计最近 8 条记录内同一提交、地图和环境的走查。每条路径以最近一次为准。下方地图仅显示本次结果。</p>
      {totals.map(({ route, run: batch, passed }) => <div key={route.id} className="wc-row">
        <code>{route.id.toUpperCase()}</code><span>{route.title}</span>
        <b data-state={passed ? 'pass' : batch.status}>{passed ? '通过' : batch.status === 'passed' ? '未核实' : statuses[batch.status]}</b>
        <span>{new Date(batch.startedAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
        {batch.id === run?.id ? <span>本次</span> : <button className="wc-link" aria-label={'查看 ' + route.id.toUpperCase() + ' 的走查记录'}
          onClick={() => history(batch.id, route.id)}>查看记录</button>}
      </div>)}
    </details>}
    {stale && <p className="wc-bar">这是旧版地图，请只参考与当前提交一致的实测结果。如果入口有变化，请重新建图。</p>}
    {survey && (api || host) && <div className="wc-runtime">
      <div><strong>{api ? '后端接口' : 'Web 客户端'}</strong>
        <span>{api ? 'FastAPI · OpenAPI 3' : 'DSH Web · Chromium'}</span></div>
      <p>{api ? <>已读取 {survey.http?.operations} 条接口路径，识别 {survey.controls.length} 个可测操作。请求只访问当前提交启动的服务，使用临时数据库和测试身份。未验证外部依赖和远端同步。</> :
        <>从当前提交构建，使用空白配置。{map && <>{items.filter(canWalk).length} 条可走查，{items.filter(i => i.status === 'observed').length} 项仅观察。已实拍的页面可逐步回放。</>}本次仅验证 Web 功能，未启动原生桌面客户端。</>}</p>
    </div>}
    {survey?.site && <div className="wc-scope">
      <strong>本次仅走查 Web 子页面</strong> <code>{survey.site.entry}</code>
      <p>{survey.site.template && '页面含未替换的模板字段。'}{survey.site.unbuilt.length > 0 && <>还有页面需要构建或缺少离线脚本，本次未覆盖 {survey.site.unbuilt.join('、')}。</>}未启动原生客户端。</p>
    </div>}
    {blockedEntry && <details className="wc-scope"><summary>查看受阻时的页面实拍</summary>
      <Shot project={project.id} address={blockedEntry} label="受阻时的入口实拍"/></details>}
    {run?.outline && <SourcePaths key={run.id} outline={run.outline}/>}
    {view && !survey && !run?.outline && !view.reason && <div className="wc-panel wc-empty"><WorkspaceIcon name="compass" size={36}/>
      <h3>{busy ? '正在构建第一张地图' : run?.status === 'blocked' ? '当前入口未能完成建图' : '从仓库和测试发现用户路径'}</h3>
      <p>从当前提交识别产品入口。Web 客户端保留浏览器实拍，后端服务保留请求与响应摘要。仅识别到源码的路径单独标明未执行。</p>
      <div><span>1 读取当前提交</span><span>2 识别产品入口</span><span>3 确认路径与预期</span></div></div>}
    {survey && <div className="wc-grid">
      <section className="wc-panel wc-board" aria-label="产品地图">
        <div className="wc-head">
          <div className="wc-flex">
            <h2>{map ? api ? '接口路径' : '用户路径' : api ? '接口观察' : '页面观察'} <code>{map ? map.routes.length : items.filter(primary).length}</code></h2>
            <button className="wc-link" onClick={() => open('sources')}><WorkspaceIcon name="analyze" size={15}/>建图依据</button>
            <div className="wc-switch">{(['tree', 'list'] as const).map(k =>
              <button key={k} onClick={() => display(k)} aria-pressed={mode === k}>
                <WorkspaceIcon name={k === 'tree' ? 'review' : 'menu'} size={15}/>{k === 'tree' ? '地图' : '列表'}</button>)}</div>
          </div>
          <div className="wc-toolbar">
            <button className="wc-link" aria-pressed={!state} onClick={() => { setState(''); search(''); }}>概览</button>
            {statusesInMap.map(k => <button key={k} className="wc-legend" data-state={k} aria-pressed={k === state}
              onClick={() => { setState(k === state ? '' : k); search(''); }}>
              {api && k === 'captured' ? '已实测' : states[k]} {items.filter(i => i.status === k).length}</button>)}
            <label><WorkspaceIcon name="search" size={14}/><input type="search" value={filter} aria-label="搜索路径"
              placeholder="搜索路径" onChange={e => search(e.target.value)}/></label>
          </div>
        </div>
        <PathGraph project={project} items={filtered} active={active} tree={mode === 'tree'} selectable={item => enabled && !auxiliary && canWalk(item)}
          selection={selection} onSelect={select} onFocus={id => {
            pick(id); play(undefined);
            if (panel.current && panel.current.offsetWidth >= (panel.current.parentElement?.clientWidth ?? Infinity) - 2)
              panel.current.scrollIntoView({ block: 'nearest' });
          }}/>
        <div className="wc-foot">
          <span><WorkspaceIcon name="review" size={15}/><code title={recorded}>{short(recorded ?? '')}</code>
            {map ? '· 地图 ' + short(map.revision) : api ? '· 接口实测' : '· 浏览器实拍'}</span>
          {hasPaths && !historyId ? <button className="wc-link" disabled={!enabled || !selection.length && !available.length}
            onClick={() => select(selection.length ? [] : available.slice(0, 5).map(r => r.id))}>
            {selection.length ? '取消选择' : available.length > 5 ? '选前 5 条' : '选择全部'}</button> :
            <small>{survey.controls.length} 个{api ? '操作' : '控件'}</small>}
        </div>
      </section>
      <section className="wc-panel wc-detail" aria-label="路径详情" ref={panel}>
        {active ? <><Playback key={active.id + (active.walk?.id ?? '')} map={map} project={project.id} item={active} phase={phase}/>
          <div className="wc-detail-actions">
            <button className="wc-link" onClick={() => document.getElementById('wc-evidence')?.scrollIntoView({ block: 'start' })}>
              <WorkspaceIcon name="note" size={15}/>验证证据</button>
            {canWalk(active) && !historyId && !auxiliary && <button disabled={!enabled} onClick={() => { select([active.id]); open('run'); }}>走查这条路径</button>}
          </div></> : <p>选择路径查看操作与证据。</p>}
      </section>
    </div>}
    {run && <Receipts run={run} onWalk={show}/>}
    <Dialog open={!!sheet} title={sheet === 'sources' ? '建图依据' : sheet === 'run' ? '确认走查范围' : '自动生成产品地图'}
      size="md" onClose={() => open(undefined)}>
      <div className="wc wc-confirm">
        {sheet === 'sources' && survey ? <>
          {map ? <>
            <p>本版收录 {map.routes.length} 条候选路径。{preview.blocked.size > 0 && `其中 ${preview.blocked.size} 条受阻，只能回看。`}模型原始建议可能包含未采纳项。</p>
            <details><summary>查看模型原始建议</summary><p>{map.discovery.summary}</p></details>
          </> : <p>当前仅展示入口观察，尚未得到可执行的模型路径。</p>}
          <code>{survey.preview} · {survey.http?.path ?? survey.site?.entry ?? survey.entryPath} · {recorded}</code>
          {api ? <>
            <h3>隔离服务实测</h3>
            <p>本次读取 {survey.http?.operations} 条接口路径。按声明的参数和临时数据约束选出 {survey.controls.length} 项操作。</p>
            {survey.http?.coverage && <div className="wc-counts">
              <span><b>{survey.http.coverage.selected}</b>可生成请求</span>
              <span><b>{survey.http.coverage.restricted}</b>受限或已排除</span>
              <span><b>{survey.http.coverage.inputs}</b>需要更多参数</span>
              <span><b>{survey.http.coverage.other}</b>其他未覆盖</span>
            </div>}
            <p>仅对下列操作生成候选。只有带回执的请求实际执行过，声明数量不代表验证数量。</p>
            {survey.controls.map(c => <code key={c.key}>{c.api?.method} {c.api?.path}</code>)}
          </> : <><h3>实拍来源</h3><p>隔离浏览器 · {survey.controls.length} 个控件 · {survey.scenes?.length ?? 0} 次有效导航</p></>}
          {survey.scenes?.map(s => <p key={s.via}>{[s.via, ...s.aliases ?? []].map(key => survey.controls.find(c => c.key === key)?.name).join(' / ')} → {s.title}
            {s.next?.map(n => <span key={n.key}><br/>{n.frame.action}</span>)}</p>)}
          {!api && <><h3>受限入口</h3><p>{[...new Set(survey.controls.filter(c => c.blocked).map(c => c.name))].join('、') || '未识别到受限入口'}</p></>}
          {!!survey.hints?.length && <>
            <h3>测试线索 · 未执行</h3>
            {survey.hints.map((h, i) => <div key={i}>{h.title}<br/><code>{h.file}:{h.line}</code></div>)}
          </>}
          <details><summary>仓库依据 · {survey.sources.length} 个文件</summary>
            {survey.sources.map(s => <div key={s}><code>{s}</code></div>)}</details>
        </> : <>
          <strong>{project.name} · {short(view?.sha ?? '')}</strong>
          <p>每次执行都在无外网、无业务凭证的独立沙箱中启动当前提交。模型只接收经过筛选的操作、实测结果和源码信息。</p>
          {sheet === 'discover' && <>
            <p>优先查找可运行的产品。支持的客户端会从源码构建 Web 端，使用空白配置。不会启动原生桌面应用。</p>
            <p>Web 路径在独立浏览器中逐步实拍。后端路径从运行中的 OpenAPI 声明发现，可以在临时库中创建、查询和删除本次生成的测试记录。</p>
            <p>模型最多整理 10 条候选。建图不改代码。只有源码线索、缺少运行依赖或没有实测证据的路径不计入验收。</p>
          </>}
          <label>执行员工 <select value={actor?.id ?? ''} disabled={sheet === 'run'} onChange={e => assign(e.target.value)}>
            {view?.employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label>
          {sheet === 'run' && map && <>
            {api && <p>只对隔离服务发起下列请求。记录限于临时数据库，运行结束后销毁。远端同步和外部系统不在验收范围内。</p>}
            {host && <p>仅覆盖 DSH Web 客户端，使用空白配置。不会操作本机桌面应用或业务账号。</p>}
            {map.site && <p>走查范围仅限 <code>{map.site.entry}</code>，不包含其他应用或桌面客户端。</p>}
            <p>请逐条核对动作与预期。重复出现差异也可能是预期有误，确认产品约定后再允许修复。</p>
            {selection.map(id => map.routes.find(r => r.id === id)).map(r => r &&
              <div className="wc-rule" key={r.id}><strong>{r.title}</strong><p>{stepLabels(r, map).join(' → ')}</p>
                <p>{r.goal} · {rules(r, map).join('、')}</p></div>)}
            <label><input type="checkbox" disabled={!actor?.repair} checked={repair} onChange={e => allow(e.target.checked)}/>
              同一反例复现两次后，允许生成修复补丁和最多两次自动返工</label>
            <label><input type="checkbox" checked={follow} onChange={e => track(e.target.checked)}/>
              检测到更新时只读复查所选路径，每 5 分钟检查一次，1 小时内最多 3 个新提交</label>
            <p>每次运行最多 30 分钟、18 次模型调用。新计划、退出登录或撤销授权将停止复查。</p>
            {api && repair && map?.routes.some(r => selection.includes(r.id) &&
              r.actions.some(([key]) => map.controls.find(c => c.key === key)?.api?.crossPage)) &&
              <p>独立验收会对选中的资源列表追加一次第二页查询，每页一条，核对记录标识和总数。</p>}
            <p>修复后会在全新沙箱运行候选提交，独立验收只看操作证据和确认的预期。验收通过后仍需人工审查，不会自动合入或部署。</p>
          </>}
          <div className="wc-flex"><button onClick={() => open(undefined)}>取消</button>
            <button className="wc-primary" disabled={!enabled} onClick={() => void apply(sheet === 'run' ? 'run' : 'discover')}>
              {sheet === 'run' ? '确认并开始走查' : '开始建图'}</button></div>
        </>}
      </div>
    </Dialog>
  </div>;
}
