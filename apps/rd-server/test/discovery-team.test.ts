import { expect, it, vi } from 'vitest';
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session';
import { emptyTeamState, teamProjectionDefinition } from '@deepseek-ai/dsh-agent-team/src/projection.ts';
import { DiscoveryStep } from '@starmeta-ai/contracts/rd';
import { withDiscoveryTeam, type Role } from '../src/discovery/team';

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { resolve, promise };
}

function journal() {
  const events: SessionEvent[] = [];
  const views: DiscoveryStep[][] = [];
  return {
    events, views,
    persist: (e: unknown) => { events.push(e as SessionEvent); },
    update: (steps: DiscoveryStep[]) => { views.push(DiscoveryStep.array().parse(steps)); },
  };
}

const assignments = [
  {role:'product',question:'用户在哪一步反复输入？'},
  {role:'engineering',question:'哪段代码处理重复请求？'},
  {role:'research',question:'行业里有哪些可验证的做法？'},
] as const;

it('only starts the selected worker, records its brief and releases the session before the next run', async () => {
  const {persist,update,views,events}=journal();
  const signals:AbortSignal[]=[];
  for (const selected of [assignments[1],assignments[0]]) {
    events.length=views.length=0;
    await withDiscoveryTeam('round-'+selected.role,()=>true,persist,update,async (step,assign,signal)=>{
      signals.push(signal);
      await step('plan',async()=>true);
      expect(views.at(-1)?.map(s=>s.id)).toEqual(['plan']);
      await assign([selected]);
      await step(selected.role,async()=>expect(signal.aborted).toBe(false));
      await step('critic',async()=>true);
      await step('lead',async()=>true);
    });
    const board=views.at(-1)!;
    expect(board.map(s=>s.id)).toEqual(['plan',selected.role,'critic','lead']);
    expect(board[1]?.title).toContain(selected.question);
    expect(board.every(s=>s.state==='done')).toBe(true);
    expect(signals.at(-1)?.aborted).toBe(true);
    const replay=events.reduce((state,event)=>teamProjectionDefinition.apply(state,event),emptyTeamState(SessionId('round-'+selected.role)));
    expect(replay.tasks.map(t=>t.ownerName)).toEqual(['lead',selected.role,'critic','lead']);
    expect(replay.tasks[2]?.blockedBy).toEqual([replay.tasks[1]?.id]);
  }
  expect(signals[0]).not.toBe(signals[1]);
});

it('projects a replayable native DSH board with parallel reviewers and one planning and synthesis lead', async () => {
  const { persist, update, views, events } = journal();
  const result = await withDiscoveryTeam('run1', () => true, persist, update, async (step,assign) => {
    await step('plan', async () => 'scope');
    await assign(assignments);
    const gate = barrier();
    const group = (['product','engineering','research'] as const).map(role =>
      step(role, async () => { if (role === 'research') gate.resolve(); await gate.promise; return role; }));
    const evidence = await Promise.all(group);
    const checked = await step('critic', async () => evidence.join(','));
    return step('lead', async () => 'report ' + checked);
  });
  expect(result).toBe('report product,engineering,research');
  expect(views[0]?.every(s => s.state === 'pending')).toBe(true);
  expect(views.some(v => v.filter(s => s.state === 'running').length === 3)).toBe(true);
  expect(views.at(-1)?.filter(s => s.state === 'done')).toHaveLength(6);
  const replay = events.reduce((state, event) => teamProjectionDefinition.apply(state, event), emptyTeamState(SessionId('run1')));
  expect(replay.failure).toBeUndefined();
  expect(replay.enabled).toBe(true);
  expect(replay.tasks).toHaveLength(6);
  expect(replay.tasks.every(t => t.status === 'completed')).toBe(true);
  expect(replay.tasks.map(t => t.ownerName)).toEqual(['lead','product','engineering','research','critic','lead']);
  expect(replay.tasks[4]!.blockedBy).toEqual(replay.tasks.slice(1,4).map(t => t.id));
  expect(replay.tasks[5]!.blockedBy).toEqual([replay.tasks[4]!.id]);
});

it('blocks premature or stale claims and rejects unknown roles and incomplete reports', async () => {
  const { persist, update } = journal();
  const invoke = (role: Role) => withDiscoveryTeam('run2', () => true, persist, update, async (step,assign) => {
    await step('plan', async () => true);
    await assign(assignments);
    return step(role, forbidden);
  });
  const forbidden = vi.fn(async () => 'should never run');
  await expect(invoke('critic')).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' });
  await expect(invoke('plan')).rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' });
  await expect(invoke('unknown' as Role)).rejects.toThrow('角色');
  expect(forbidden).not.toHaveBeenCalled();
  await expect(withDiscoveryTeam('run2', () => true, persist, update, async () => 'partial')).rejects.toThrow('未完成');
});

it('stops on journal failure before running the claimed model', async () => {
  const { persist, update } = journal();
  const worker = vi.fn(async () => 'not run');
  await expect(withDiscoveryTeam('run3', () => true, e => {
    const event = e as SessionEvent;
    if (event.type === 'team/task' && event.data.task.status === 'in_progress') throw Error('cannot commit');
    persist(event);
  }, update, step => step('plan', worker))).rejects.toThrow('cannot commit');
  expect(worker).not.toHaveBeenCalled();
});

it('does not publish, journal or return a result after permissions are revoked', async () => {
  const { persist, update, views, events } = journal();
  let active = true, count = 0, shown = 0;
  await expect(withDiscoveryTeam('run4', () => active, persist, update, step =>
    step('plan', async () => {
      active = false;
      count = events.length;
      shown = views.length;
      return 'private';
    }))).rejects.toThrow('授权');
  expect(events).toHaveLength(count);
  expect(views).toHaveLength(shown);
});

it('drains concurrent work on failure and never reports a late sibling as completed', async () => {
  const { persist, update, views, events } = journal();
  const left = barrier(), right = barrier();
  let finished = false;
  let teamSignal:AbortSignal|undefined;
  const job = withDiscoveryTeam('run5', () => true, persist, update, async (step,assign,signal) => {
    teamSignal=signal;
    await step('plan', async () => true);
    await assign(assignments);
    await Promise.all([
      step('product', async () => { left.resolve(); await right.promise; finished = true; }),
      step('research', async () => { await left.promise; throw Error('no evidence'); }),
    ]);
  });
  await left.promise;
  await vi.waitFor(() => expect(views.at(-1)?.find(s => s.id === 'research')?.state).toBe('failed'));
  expect(teamSignal?.aborted).toBe(true);
  const committed = events.length;
  right.resolve();
  await expect(job).rejects.toThrow('no evidence');
  expect(finished).toBe(true);
  expect(events).toHaveLength(committed);
  expect(views.at(-1)?.filter(s => s.state === 'done').map(s => s.id)).toEqual(['plan']);
});

it('a failed claim stops writes queued by other branches', async () => {
  const { persist, update } = journal();
  const worker = vi.fn(async () => 'not run');
  let attempts = 0;
  await expect(withDiscoveryTeam('run6', () => true, e => {
    const event = e as SessionEvent;
    if (event.type === 'team/task' && event.data.task.status === 'in_progress' && event.data.task.ownerName !== 'lead') {
      if (++attempts === 1) throw Error('journal unavailable');
    }
    persist(event);
  }, update, async (step,assign) => {
    await step('plan', async () => true);
    await assign(assignments);
    await Promise.all([step('product',worker),step('engineering',worker),step('research',worker)]);
  })).rejects.toThrow('journal unavailable');
  expect(attempts).toBe(1);
  expect(worker).not.toHaveBeenCalled();
});
