import { useEffect, useState } from 'react';
import { GROUP_USER_LIMIT, GroupInviteChoices, type GroupPerson } from '@starmeta-ai/contracts/rd/browser';
import { rd } from '../http';
import { Av, meColor } from './parts';
import './group-people.css';

type Props = { projectId: string; selected: GroupPerson[]; onChange: (people: GroupPerson[]) => void };

/** The creator is added by the server. Only an explicit choice can add another person. */
export function GroupPeople({ projectId, selected, onChange }: Props) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<GroupInviteChoices>();
  const [search, setSearch] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const term = query.trim();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setFailed(false);
    setResult(undefined);
    const read = async () => {
      try {
        const params = new URLSearchParams({ projectId });
        if (term) params.set('query', term);
        const choices = GroupInviteChoices.parse(await rd('/api/groups/invitees?' + params.toString(), { signal }));
        if (choices.projectId !== projectId) throw Error('project_changed');
        if (signal.aborted) return;
        setResult(choices);
        if (choices.more || choices.members.length > 6) setSearch(true);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    };
    const timer = setTimeout(() => void read(), term ? 180 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [projectId, term, retry]);

  const picked = new Set(selected.map(person => person.userId));
  const available = (result?.members ?? []).filter(person => !picked.has(person.userId));
  const rows = [...selected, ...available];
  const full = picked.size + 1 >= GROUP_USER_LIMIT;
  return <section className="group-people" aria-label="项目同事">
    <div className="grp-t">项目同事 <span>{selected.length ? '已选 ' + selected.length + ' 人' : '你已在群内'}</span></div>
    {search && <input type="search" aria-label="搜索项目同事" placeholder="输入同事姓名" autoComplete="off" maxLength={320}
      value={query} onChange={event => setQuery(event.target.value)} />}
    {rows.length > 0 && <div className="group-choices">
      {rows.map(person => {
        const checked = picked.has(person.userId);
        const name = person.displayName;
        const same = rows.some(other => other.displayName === name && other.userId !== person.userId);
        const label = same ? name + ' · ' + person.userId.slice(-6) : name;
        return <label key={person.userId} className="pick">
          <Av name={name} color={meColor} /><span className="grow">{label}</span>
          <input type="checkbox" aria-label={label} checked={checked} disabled={full && !checked}
            onChange={() => onChange(checked ? selected.filter(u => u.userId !== person.userId) : [...selected, person])} />
        </label>;
      })}
    </div>}
    {failed ? <div className="mention-guide" role="alert">暂时无法读取本项目同事，已选人员保留。
      <button type="button" className="btn sm" onClick={() => setRetry(r => r + 1)}>重试</button></div>
      : <div className="group-search-note" role="status">{!result ? '正在查找同事…'
        : full ? '已达到 ' + GROUP_USER_LIMIT + ' 人上限，含你自己。'
        : result.more ? '只显示前 ' + GROUP_USER_LIMIT + ' 位，输入姓名继续查找。'
        : term && !result.members.length ? '没有同名的项目同事，试试其他姓名。'
        : !rows.length ? '项目里暂时只有你，可以先邀请数字员工。' : ''}</div>}
  </section>;
}
