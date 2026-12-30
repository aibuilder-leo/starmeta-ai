import { useState } from 'react';
import type { ProductOutline } from '@starmeta-ai/contracts/rd/browser';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';

const evidence = { symbol: '测试内引用', helper: '测试通过辅助函数引用', route: '路径引用' };

export function SourcePaths({ outline }: { outline: ProductOutline }) {
  const [filter, search] = useState('');
  const [focus, pick] = useState(0);
  const [linked, restrict] = useState(false);
  const { paths, kind, excluded } = outline;
  const service = kind === 'service';
  const rows = paths.map((path, id) => ({ ...path, id, linked: path.steps.filter(s => s.test).length }));
  const query = filter.trim().toLowerCase();
  const matches = rows.filter(row => (!linked || row.linked) && [row.title, row.goal,
    ...row.steps.flatMap(s => [s.title, s.file, s.test?.file, s.test?.title])].join(' ').toLowerCase().includes(query));
  const active = matches.find(row => row.id === focus) ?? matches[0];
  const noun = service ? '接口' : '页面';
  return <section className="wc-panel wc-source" aria-label="产品源码地图">
    <div className="wc-flex wc-source-head">
      <h2>{service ? '后端服务' : '桌面客户端'} · 源码路径</h2>
      <span>{paths.length} 条路径</span><span>{rows.filter(r => r.linked).length} 条路径有测试线索</span>
      <strong>未执行</strong>
    </div>
    <div className="wc-source-layout">
      <div className="wc-source-index">
        <label><WorkspaceIcon name="search" size={15}/><input type="search" aria-label="搜索源码路径" value={filter}
          placeholder={`查找路径、${noun}或测试`} onChange={e => search(e.target.value)}/></label>
        <div className="wc-flex">
          <button className="wc-link" aria-pressed={!linked} onClick={() => restrict(false)}>全部</button>
          <button className="wc-link" aria-pressed={linked} onClick={() => restrict(true)}>有关联测试</button>
        </div>
        <nav aria-label="选择源码路径">
          {matches.map(row => <button key={row.id} aria-pressed={row.id === active?.id} onClick={() => pick(row.id)}>
            <span>{String(row.id + 1).padStart(2, '0')}</span>
            <span><b>{row.title}</b><small>{row.steps.length} 个{noun}{row.linked ? ' · 测试线索' : ''}</small></span>
          </button>)}
        </nav>
      </div>
      <section className="wc-source-flow" aria-label="路径和源码依据">
        {active ? <>
          <h3>{active.title}</h3>
          <p>待验证预期 · {active.goal.replace(/^待(?:核实|验证)[：:]\s*/, '')}</p>
          <ol key={active.id}>
            {active.steps.map((s, i) => <li key={i}>
              <span>{i + 1}</span>
              <div><strong>{s.title}</strong>
                <div><code>{s.file}#{'L' + s.line}</code></div>
                {s.test ? <details>
                  <summary>{s.test.basis ? evidence[s.test.basis] : '历史文件线索'} · {s.test.title}</summary>
                  <code>{s.test.file}#{'L' + s.test.line}</code>
                  {!s.test.basis && <small>旧地图未核实具体用例，建议重新建图。</small>}
                  {s.test.basis === 'route' && <small>仅匹配路径文本，需核对请求方法与断言。</small>}
                </details> : <small>暂未关联测试</small>}
              </div>
            </li>)}
          </ol>
          <p>{service ? '按路由声明展示局部路径，实际前缀和鉴权需另行核对。未请求任何服务。验收需要隔离服务和测试数据。'
            : '按客户端代码和相关测试推断操作顺序。尚未启动应用，需要独立桌面环境核实操作和界面结果。'}</p>
        </> : <p>无匹配路径。<button className="wc-link" onClick={() => { search(''); restrict(false); }}>清除筛选</button></p>}
      </section>
    </div>
    {!!excluded.length && <div className="wc-foot"><span>已排除文档、宣传页或示例</span>{excluded.map(f => <code key={f}>{f}</code>)}</div>}
  </section>;
}
