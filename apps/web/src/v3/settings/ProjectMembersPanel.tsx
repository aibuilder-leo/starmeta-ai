import { browserRequestId } from '../../browser-request-id';
import { useEffect, useRef, useState } from 'react';
import type { ProjectRole } from '@starmeta-ai/contracts/rd';
import { rd, RdApiError } from '../http';
import { api } from '../api';
import { roleLabels } from '../copy';
import { Button, Chip, Dialog, ListShell, Section } from '../ui';

export interface MemberProject { id: string; name: string }
interface Member { userId: string; displayName: string; role: ProjectRole; version: number }
interface Roster { version: number; members: Member[] }
interface MemberCandidate { userId: string; displayName: string; alreadyMember: boolean }

type ReadState = { status: 'loading' } | { status: 'ready'; roster: Roster } |
  { status: 'denied' | 'missing' | 'signed_out' | 'failed'; message: string };

type Draft =
  | { kind: 'add'; userId: string; role: ProjectRole }
  | { kind: 'edit'; userId: string; displayName: string; role: ProjectRole }
  | { kind: 'remove'; userId: string; displayName: string; transferToUserId: string };

const readFailure = (error: unknown): ReadState => {
  if (error instanceof RdApiError) {
    if (error.status === 401) return { status: 'signed_out', message: '请登录后查看项目成员。' };
    if (error.status === 403) return { status: 'denied', message: '只有该项目的负责人可以查看和管理成员。' };
    if (error.status === 404) return { status: 'missing', message: '项目不存在或当前账号不可见。' };
  }
  return { status: 'failed', message: '暂时无法读取项目成员。' };
};

export function ProjectMembersPanel({ project, currentUserId, notify, compact = false }: {
  project: MemberProject; currentUserId: string; notify: (message: string) => void; compact?: boolean;
}) {
  if (compact) return <ProjectRoster compact key={currentUserId + '/' + project.id} project={project} currentUserId={currentUserId} notify={notify} />;
  return <Section title="项目成员">
    <ProjectRoster key={currentUserId + '/' + project.id} project={project} currentUserId={currentUserId} notify={notify} />
  </Section>;
}

function ProjectRoster({ project, currentUserId, notify, compact = false }: {
  project: MemberProject; currentUserId: string; notify: (message: string) => void; compact?: boolean;
}) {
  const [read, setRead] = useState<ReadState>({ status: 'loading' });
  const [query,setQuery]=useState('');
  const [candidates, setCandidates] = useState<MemberCandidate[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [inputMode, setInputMode] = useState<'directory' | 'custom'>('custom');
  const [generation, setGeneration] = useState(0);
  const requestKeys = useRef(new Map<string, string>());
  const path = `/api/projects/${encodeURIComponent(project.id)}/members`;

  function reread() {
    setRead({ status: 'loading' });
    setGeneration((value) => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      rd<Roster>(path, { signal: controller.signal }),
      api.projectMemberCandidates(project.id, controller.signal).catch(() => ({ candidates: [] as MemberCandidate[] })),
    ]).then(([roster, directory]) => {
      if (!Array.isArray(roster.members) || !Number.isSafeInteger(roster.version) || !Array.isArray(directory.candidates)) throw new Error('Invalid membership roster');
      if (!controller.signal.aborted) {
        setRead({ status: 'ready', roster });
        setCandidates(directory.candidates);
        if (directory.candidates.length) setInputMode('directory');
      }
    }).catch((error) => {
      if (!controller.signal.aborted) setRead(readFailure(error));
    });
    return () => controller.abort();
  }, [path, generation]);

  function open(next: Draft) {
    setNotice(null);
    setDraft(next);setQuery('');
    setInputMode(next.kind === 'add' && candidates.length ? 'directory' : 'custom');
    requestKeys.current.clear();
  }

  const roster = read.status === 'ready' ? read.roster : null;
  const members = roster?.members ?? [];
  const lastOwner = members.filter(({ role }) => role === 'owner').length === 1;
  const currentTarget = members.find(({ userId }) => userId === draft?.userId.trim());
  const receivers = draft?.kind === 'remove'
    ? members.filter(({ userId, role }) => userId !== draft.userId && role !== 'viewer') : [];
  const recipientUnavailable = draft?.kind === 'remove' && Boolean(draft.transferToUserId) &&
    !receivers.some(({ userId }) => userId === draft.transferToUserId);

  let blocked: string | null = null;
  if (roster && draft) {
    if (draft.kind === 'add' && currentTarget) blocked = '该账号已是项目成员，请在成员列表中更改角色。';
    else if (draft.kind !== 'add' && !currentTarget) blocked = '这位成员已不在最新的项目名单中。';
    else if (currentTarget?.role === 'owner' && lastOwner && (draft.kind === 'remove' || draft.role !== 'owner')) {
      blocked = '请先指定另一位负责人，再移除或调整最后一位负责人。';
    } else if (recipientUnavailable) blocked = '此前选择的接手人已不可用，请重新选择。';
    else if (draft.kind === 'edit' && currentTarget?.role === draft.role) blocked = '角色没有变化。';
  }

  async function save(): Promise<void> {
    if (!draft || !roster || pending || blocked) return;
    const userId = draft.userId.trim();
    if (!userId) return;
    const url = path + '/' + encodeURIComponent(userId);
    const method = draft.kind === 'remove' ? 'DELETE' : 'PUT';
    const body = draft.kind === 'remove'
      ? { expectedVersion: roster.version, ...(draft.transferToUserId ? { transferToUserId: draft.transferToUserId } : {}) }
      : { expectedVersion: roster.version, role: draft.role };
    const fingerprint = JSON.stringify([method, url, body]);
    const key = requestKeys.current.get(fingerprint) ?? browserRequestId();
    requestKeys.current.set(fingerprint, key);
    setPending(true);
    setNotice(null);
    try {
      if (draft.kind === 'remove') {
        const result = await rd<{ transferCount: number; unassignedCount: number }>(url, { method, body, idempotencyKey: key });
        notify(`成员已移除，${result.transferCount} 项已移交，${result.unassignedCount} 项待分配。`);
      } else {
        await rd(url, { method, body, idempotencyKey: key });
        notify(draft.kind === 'add' ? '项目成员已添加。' : '项目成员角色已更新。');
      }
      requestKeys.current.clear();
      setDraft(null);
      reread();
    } catch (error) {
      if (error instanceof RdApiError && error.status === 409) {
        if (error.code === 'idempotency_conflict') requestKeys.current.delete(fingerprint);
        setNotice('成员信息有变化，已保留你的输入。请核对重新读取的成员和角色，再确认提交。');
        reread();
      } else if (error instanceof RdApiError && [401, 403, 404].includes(error.status)) {
        setNotice(error.status === 404 ? '无法找到目标账号或项目。请核对用户 ID 和项目。' : '当前权限有变化，未能提交。');
        reread();
      } else {
        setNotice(error instanceof Error ? error.message : '操作未完成，请重试。');
      }
    } finally { setPending(false); }
  }

  const content = <>
    {read.status === 'loading' && <ListShell state="loading">{null}</ListShell>}
    {read.status === 'failed' && <ListShell state="failed" error={read.message} onRetry={reread}>{null}</ListShell>}
    {(read.status === 'denied' || read.status === 'missing' || read.status === 'signed_out') && <p role="status" className="v3-muted">{read.message}</p>}
    {roster && compact && <>{members.map(member => <div className="task-i" key={member.userId} role="button" tabIndex={0}
      aria-label={'管理成员 ' + member.displayName} onClick={() => open({kind:'edit',userId:member.userId,displayName:member.displayName,role:member.role})}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.currentTarget.click(); } }}>
      <span className="av" style={{background:'#8E8E93'}}>{member.displayName.slice(0,1)}</span><span className="grow">{member.displayName}</span><span className="chip">{roleLabels[member.role]}</span></div>)}
      <div className="acts"><button className="btn" onClick={() => open({kind:'add',userId:'',role:'viewer'})}>邀请成员</button></div></>}
    {roster && !compact && <>
      <div className="v3-hstack">
        <p className="v3-grow v3-wrap">我的用户 ID <span className="v3-mono">{currentUserId}</span></p>
        <Button kind="primary" onClick={() => open({ kind: 'add', userId: '', role: 'member' })}>添加成员</Button>
      </div>
      {members.length === 0 ? <p className="v3-muted">项目还没有成员记录。</p> : <ul className="v3-rows" aria-label="项目成员列表">
        {members.map((member) => <li key={member.userId} className="v3-row">
          <div className="v3-grow v3-wrap">
            <div>{member.displayName}{member.userId === currentUserId && '（我）'}</div>
            <div className="v3-mono v3-tiny">{member.userId}</div>
          </div>
          <Chip>{roleLabels[member.role]}</Chip>
          <div className="v3-work-actions">
            <Button kind="ghost" onClick={() => open({ kind: 'edit', userId: member.userId, displayName: member.displayName, role: member.role })}>更改角色</Button>
            <Button danger kind="ghost" onClick={() => open({ kind: 'remove', userId: member.userId, displayName: member.displayName, transferToUserId: '' })}>移除成员</Button>
          </div>
        </li>)}
      </ul>}
    </>}

    <Dialog open={draft !== null} title={draft?.kind === 'remove' ? '确认移除成员' : draft?.kind === 'edit' ? '更改项目角色' : '添加项目成员'}
      onClose={() => { if (!pending) setDraft(null); }}>
      {draft && <form className="v3-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        {draft.kind === 'add' ? <>
          <p className="v3-tiny">加入后可按角色查看项目已有的任务、报告和交付内容。请先确认对方有权查看这些资料。个人凭据不会共享。</p>
          <fieldset className="v3-member-source" aria-label="添加方式">
            <legend>添加方式</legend>
            <label><input type="radio" name="member-source" checked={inputMode === 'directory'} disabled={pending || candidates.length === 0}
              onChange={() => { setInputMode('directory'); setDraft({ ...draft, userId: '' }); }} />选择团队成员</label>
            <label><input type="radio" name="member-source" checked={inputMode === 'custom'} disabled={pending}
              onChange={() => { setInputMode('custom'); setDraft({ ...draft, userId: '' }); }} />输入自定义 ID</label>
          </fieldset>
          {inputMode==='directory'&&<label>搜索同事<input type="search" autoComplete="off" value={query} onChange={e=>{setQuery(e.target.value);setDraft({...draft,userId:''});}}/></label>}
          {inputMode === 'directory' ? <label>团队成员
            <select aria-label="选择团队成员" value={draft.userId} disabled={pending || candidates.length === 0} onChange={(event) => {
              setDraft({ ...draft, userId: event.target.value });
            }}>
              <option value="">选择团队成员</option>
              {candidates.filter(c=>[c.displayName,c.userId].some(v=>v.toLowerCase().includes(query.trim().toLowerCase()))).map(candidate => <option value={candidate.userId} key={candidate.userId} disabled={candidate.alreadyMember}>
                {candidate.displayName}{candidate.alreadyMember ? '（已是项目成员）' : ''}
              </option>)}
            </select>
          </label> : <label>用户 ID
            <input value={draft.userId} maxLength={160} autoComplete="off" spellCheck={false} disabled={pending}
              onChange={(event) => setDraft({ ...draft, userId: event.target.value })} />
          </label>}
          {candidates.length === 0 && <p className="v3-tiny">团队目录暂未返回成员。你仍可切换到自定义用户 ID，或等待团队目录完成同步。</p>}
        </> : <p className="v3-wrap">{currentTarget?.displayName ?? draft.displayName} <span className="v3-mono v3-tiny">{draft.userId}</span></p>}
        {draft.kind === 'edit' && currentTarget && <p className="v3-tiny">当前角色 {roleLabels[currentTarget.role]}</p>}
        {draft.kind === 'remove' ? <>
          <label>在办工作接手人（可选）
            <select value={draft.transferToUserId} disabled={pending || !roster}
              onChange={(event) => setDraft({ ...draft, transferToUserId: event.target.value })}>
              <option value="">暂不移交，转为待分配</option>
              {recipientUnavailable && <option value={draft.transferToUserId} disabled>原接手人已不可用</option>}
              {receivers.map((member) => <option value={member.userId} key={member.userId}>{member.displayName} · {member.userId}</option>)}
            </select>
          </label>
          {draft.userId === currentUserId && <p className="v3-tiny">移除自己后，你将失去这个项目的访问权限。</p>}
        </> : <>
          <label>项目角色
            <select value={draft.role} disabled={pending}
              onChange={(event) => setDraft({ ...draft, role: event.target.value as ProjectRole })}>
              {(Object.entries(roleLabels) as Array<[ProjectRole, string]>).map(([role, label]) => <option value={role} key={role}>{label}</option>)}
            </select>
          </label>
          {draft.kind === 'edit' && currentTarget?.role !== 'viewer' && draft.role === 'viewer' &&
            <p className="v3-tiny">设为只读后，该成员负责的在办工作会转为待分配。</p>}
        </>}
        {compact && draft.kind === 'edit' && <button type="button" className="btn" disabled={pending}
          onClick={() => open({kind:'remove',userId:draft.userId,displayName:draft.displayName,transferToUserId:''})}>移除成员</button>}
        {notice && <p className="v3-error" role="alert">{notice}</p>}
        {blocked && <p className="v3-muted" role="status">{blocked}</p>}
        {read.status === 'loading' && <p role="status">正在读取最新成员名单…</p>}
        {read.status !== 'ready' && read.status !== 'loading' && <div className="v3-muted" role="status">
          {read.message}{read.status === 'failed' && <Button kind="ghost" onClick={reread}>重新读取</Button>}
        </div>}
        <div className="v3-dialog-actions">
          <Button disabled={pending} onClick={() => setDraft(null)}>取消</Button>
          <Button type="submit" kind="primary" danger={draft.kind === 'remove'}
            disabled={pending || !roster || Boolean(blocked) || !draft.userId.trim()}>
            {pending ? '提交中…' : draft.kind === 'remove' ? '确认移除' : draft.kind === 'add' ? '确认添加' : '确认更改'}
          </Button>
        </div>
      </form>}
    </Dialog>
  </>;
  return compact ? content : <div className="v3-stack">{content}</div>;
}
