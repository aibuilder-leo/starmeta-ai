import type { V3Employee, V3SessionCard } from '../types';
import { EmpAv } from './parts';
import { shellLink } from './route';

const labels: Record<string,string> = {
  queued:'排队中', understanding:'梳理需求', waiting:'待确认', running:'执行中', verifying:'验证中', review:'待审阅',
  done:'已完成', failed:'执行失败', stopped:'已停止', cancelled:'已取消', partial:'部分完成', paused:'已暂停',
};

export function Spark(){
  return <svg aria-hidden="true" width="44" height="44" viewBox="0 0 48 48">
    <path fill="currentColor" d="M22 2C24 17 27 21 42 23 27 25 24 29 22 44 19 29 16 25 2 23 16 21 19 17 22 2Z"/>
    <path fill="#75cdb2" d="M22 2V23H2C16 21 19 17 22 2ZM22 44V23H42C27 25 24 29 22 44ZM39 1Q40 8 47 9 40 10 39 17 38 10 31 9 38 8 39 1"/>
  </svg>;
}

export function Team({employees,projectId}:{employees:V3Employee[];projectId:string|undefined}){
  const ready=employees.filter(e=>e.state==='ready' && projectId && (e.projectIds?.includes(projectId) || e.projectId===projectId));
  if (!ready.length) return null;
  return <section className="work-team" aria-label="项目员工">
    <h2>可以一起工作的员工</h2>
    <div>{ready.map(e=><a key={e.id} href={shellLink('/dm/'+encodeURIComponent(e.id))} title={e.responsibility ?? e.name}>
      <EmpAv employee={e} lg/><span><b>{e.name}</b><small>{e.positionName || e.templateName || e.skillLabel}</small></span>
    </a>)}</div>
  </section>;
}

export function Activity({items,project}:{items:V3SessionCard[];project:string|undefined}){
  const shown=items.slice(0,8);
  if (!project) return <div className="empty">选择项目后，可在这里查看员工的工作。</div>;
  return <section className="work-activity" aria-label="项目进展">
    <div className="project-line"><b>{project}</b></div>
    {!shown.length && <p>暂无工作记录。整理好需求后，员工的计划和执行进度会显示在这里。</p>}
    {shown.map(item=>{
      const pending = ['waiting','review','failed','partial'].includes(item.state);
      const time=Date.parse(item.updatedAt??'');
      return <article key={item.id}>
        <header><span className={pending?'needs':item.state==='done'?'finished':''}>{labels[item.state]??item.state}</span>
          <small>{item.publicNumber}</small>
          {Number.isFinite(time) && <time dateTime={item.updatedAt}>{new Date(time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})}</time>}
        </header>
        <a className="activity-title" href={shellLink('/g/'+encodeURIComponent(item.id))}>{item.title}</a>
        <div><span>{item.employeeName || '待分派'} · {item.workKind==='review'?'代码评审':item.workKind==='analysis'?'分析报告':item.workKind==='code'?'开发任务':'工作项'}</span>
          <a href={shellLink('/brief/'+encodeURIComponent(item.id))} aria-label={'回放 '+item.publicNumber}>回放 <span aria-hidden="true">↗</span></a>
        </div>
      </article>;
    })}
  </section>;
}
