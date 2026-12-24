import type { CSSProperties } from 'react';
import { Portrait } from './Portrait';
import { WorkspaceIcon } from './WorkspaceIcon';
import { elapsed, when, type Person, type Activity } from './team-activity';

interface Props {
  crew: Person[]; events: Activity[]; index: number;
  playing: boolean; history: boolean; finished: boolean;
  seek(index: number): void; toggle(): void; resume(): void; filter(id: string): void;
}

export function TeamTracks({ crew, events, index, playing, history, finished, seek, toggle, resume, filter }: Props) {
  const start = events[0]?.time ?? 0;
  const count = events.length;
  const current = events[index];
  // The slider advances by event. Coincident reports must keep distinct positions on every track.
  const position = (event: Activity) => 100 * event.index / Math.max(1, count - 1);
  const marks = count < 5 ? events : [0, .25, .5, .75, 1].map(tick => events[Math.round((count - 1) * tick)]!);
  const left = current ? position(current) : 0;
  return <section className="tr-box tr-tracks" aria-label="协作时间线">
    <header><h3><WorkspaceIcon name="history"/>协作时间线</h3>
      <div className="tr-controls">
        <button type="button" disabled={index <= 0} aria-label="上一条事件" onClick={() => seek(index - 1)}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M2 2h1.5v12H2zM14 2 5 8l9 6Z"/></svg>
        </button>
        <button type="button" disabled={count < 2} aria-label={playing ? '暂停回放' : '播放事件'} onClick={toggle}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d={playing ? 'M3 2h4v12H3zM9 2h4v12H9z' : 'M3 1 15 8 3 15Z'}/></svg>
        </button>
        <button type="button" disabled={index < 0 || index + 1 >= count} aria-label="下一条事件" onClick={() => seek(index + 1)}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M12.5 2H14v12h-1.5zM2 2 11 8l-9 6Z"/></svg>
        </button>
        <output>{index + 1} / {count}</output>
        {history && <button type="button" onClick={resume}>{finished ? '最新' : '实时'}</button>}
      </div>
    </header>
    {current ? <div className="tr-timing">
      <div className="tr-ruler">
        {marks.map(event => <time key={event.id} dateTime={event.at}>#{event.index + 1}<span> · +{elapsed(event.time - start)}</span></time>)}
        <input type="range" min={0} max={Math.max(0, count - 1)} value={index} aria-label="逐条浏览协作事件"
          aria-valuetext={when(current.at) + ' ' + current.title} onChange={e => seek(e.currentTarget.valueAsNumber)}/>
      </div>
      <div className="tr-rows">
        {crew.map((p, row) => {
          const points = events.filter(e => e.person === p || e.recipient === p);
          const first = points[0], last = points.at(-1);
          return <div className="tr-row" key={p.id} style={{ '--hue': p.tint } as CSSProperties}>
            <button type="button" className="tr-axis" onClick={() => filter(p.id)}><Portrait color={p.tint} large={false} variant={row}/><span>{p.name}</span></button>
            <div>
              {first && last && first !== last && <i className="tr-span" style={{ left: position(first) + '%', width: position(last) - position(first) + '%' }}/>}
              {points.map(e => {
                const to = e.recipient ? crew.indexOf(e.recipient) - row : 0;
                const x = position(e);
                return <div className="tr-mark" key={e.id} data-later={e.index > index} data-now={e === current} style={{ left: x + '%' }}>
                  {to !== 0 && e.person === p && <i className="tr-arrow" data-up={to < 0} style={{ height: `calc(${Math.abs(to)} * var(--row))` }}/>}
                  <button type="button" title={when(e.at) + ' · ' + e.title + ' · ' + e.text.slice(0, 80)} tabIndex={-1}
                    aria-label={p.name + ' · 事件 ' + (e.index + 1)} onClick={() => seek(e.index)}/>
                </div>;
              })}
            </div>
          </div>;
        })}
        <div className="tr-cursor" style={{ left: left + '%' }}/>
      </div>
    </div> : <div className="tr-empty">暂无可回放的事件</div>}
  </section>;
}
