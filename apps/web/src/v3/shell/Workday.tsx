import { markdownText } from '../Markdown';
import { agentName } from './parts';
import type { V3SessionCard } from '../types';
import { shellLink } from './route';

const labels: Record<string,string> = {
  queued:'排队中', understanding:'梳理需求', waiting:'待确认', running:'执行中', verifying:'验证中', review:'待审阅',
  done:'已完成', failed:'执行失败', stopped:'已停止', cancelled:'已取消', partial:'部分完成', paused:'已暂停',
};

export function Today() {
  const now = new Date();
  const day = now.toLocaleDateString('zh-CN', { month:'long', day:'numeric', weekday:'long' });
  return <time className="today" dateTime={now.toISOString()}>{day}</time>;
}

export function Activity({items,project}:{items:V3SessionCard[];project:string|undefined}){
  const shown=items.slice(0,8);
  if (!project) return <div className="empty">选择项目后，可在这里查看 SkyCoder 的工作。</div>;
  return <section className="work-activity" aria-label="项目进展">
    <div className="project-line"><b>{project}</b></div>
    {!shown.length && <p>暂无工作记录。整理好需求后，SkyCoder 的计划和执行进度会显示在这里。</p>}
    {shown.map(item=>{
      const pending = ['waiting','review','failed','partial'].includes(item.state);
      const time=Date.parse(item.updatedAt??'');
      return <article key={item.id}>
        <header><span className={pending?'needs':item.state==='done'?'finished':''}>{labels[item.state]??item.state}</span>
          <small>{item.publicNumber}</small>
          {Number.isFinite(time) && <time dateTime={item.updatedAt}>{new Date(time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})}</time>}
        </header>
        <a className="activity-title" href={shellLink('/g/'+encodeURIComponent(item.id))}>{markdownText(item.title)}</a>
        <div><span>{agentName(item.employeeName || '待分派')} · {item.workKind==='review'?'代码评审':item.workKind==='analysis'?'分析报告':item.workKind==='code'?'开发任务':'工作项'}</span>
          <a href={shellLink('/brief/'+encodeURIComponent(item.id))} aria-label={'回放 '+item.publicNumber}>回放 <span aria-hidden="true">↗</span></a>
        </div>
      </article>;
    })}
  </section>;
}
