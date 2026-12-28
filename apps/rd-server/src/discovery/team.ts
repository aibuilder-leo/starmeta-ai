import { Context } from '@deepseek-ai/cordis';
import { TeamService, type TeamTaskView } from '@deepseek-ai/dsh-agent-team';
import { emptyTeamState, type teamProjectionDefinition } from '@deepseek-ai/dsh-agent-team/src/projection.ts';
import { SessionId, SessionSeq, type SessionEvent, type SessionEventMap } from '@deepseek-ai/dsh-session';
import type { DiscoveryStep } from '@starmeta-ai/contracts/rd';

export const perspectives = ['product','engineering','research'] as const;
type Perspective = typeof perspectives[number];
type Assignment = { role: Perspective; question: string };
export type Role = 'plan' | Perspective | 'critic' | 'lead';
type Step = <R>(id: Role, work: () => Promise<R>) => Promise<R>;
type Agent = Parameters<TeamService['createTask']>[0];
const labels = { product:'产品体验', engineering:'工程交付', research:'外部研究' };

/**
 * StarMate owns one board. Only the planning task exists before the lead decides
 * which perspectives to delegate. Each worker exists for the duration of its
 * read-only round. The lead's DSH journal outlives those sessions for replay.
 */
export async function withDiscoveryTeam<T>(runId: string, active: () => boolean,
  persist: (event: unknown) => void, update: (steps: DiscoveryStep[]) => void,
  run: (step: Step, assign: (jobs: readonly Assignment[]) => Promise<void>, signal: AbortSignal) => Promise<T>): Promise<T> {
  const rootId = SessionId(runId);
  let state = emptyTeamState(rootId);
  let projection: typeof teamProjectionDefinition;
  let closed = false;
  let failed: Role | undefined;
  let seq = 0;
  function check() {
    if (closed || !active()) { closed = true; throw Error('探索已停止或授权已失效。'); }
  }
  const session = {
    append<K extends 'team/task' | 'team/mode'>(type: K, data: SessionEventMap[K]) {
      check();
      const event = { type, data, seq: SessionSeq(seq), time: Date.now() } as SessionEvent<K>;
      try {
        const next = projection.apply(state, event);
        if (next.failure) throw Error('探索任务记录未通过校验。');
        persist(event);
        state = next;
        seq++;
      } catch (error) {
        // The journal can dequeue another claim before the rejected promise reaches its caller.
        closed = true;
        throw error;
      }
    },
  };
  const lead = { id: rootId, session } as Agent;
  const roster = new Map([[rootId, lead]]);
  const lifetime = new AbortController();
  const ctx = new Context();
  ctx.provide('agents', roster);
  ctx.provide('subagents', {
    rootOf(caller: Agent) {
      check();
      if (roster.get(caller.id) !== caller) throw Error('未知探索成员。');
      return lead;
    },
    namesOf: (caller: Agent) => ({ self: caller === lead ? 'lead' : caller.id.slice(runId.length + 1) }),
  });
  ctx.provide('sessionPersistence', { append: persist });
  ctx.provide('sessions', { flush: (s: unknown) => s === session }); // append returns only after commit.
  ctx.provide('sessionProjections', {
    register(def: typeof teamProjectionDefinition) {
      projection = def;
      return { stateOf(s: unknown) {
        if (s !== session) throw Error('探索会话不匹配。');
        return state;
      } };
    },
  });
  const fiber = await ctx.plugin(TeamService, { maxTasks: perspectives.length + 3 });
  const board = ctx.agentTeams;
  const created = new Map<Role, TeamTaskView>();
  const pending = new Set<Promise<unknown>>();
  function publish(failure = false) {
    if (!active()) return;
    update([...created].map(([id, { subject: title }], index): DiscoveryStep => {
      const status = state.tasks[index]?.status;
      if (status === 'completed') return { id, title, state: 'done' };
      if (failure && (id === failed || status === 'in_progress')) return { id, title, state: 'failed' };
      return { id, title, state: status === 'in_progress' ? 'running' : 'pending' };
    }));
  }
  async function create(role: Role, title: string, blockers: Role[]) {
    check();
    created.set(role, await board.createTask(lead, {
      subject: title, description: title, blockedBy: blockers.map(id => created.get(id)!.id),
    }));
  }
  async function assign(jobs: readonly Assignment[]) {
    const roles = jobs.map(job => job.role);
    if (created.size !== 1 || state.tasks[0]?.status !== 'completed' || !roles.length ||
        new Set(roles).size !== roles.length || roles.some(role => !perspectives.includes(role)))
      throw Error('探索分工无效。');
    for (const {role,question} of jobs) await create(role, labels[role]+' · '+question, ['plan']);
    await create('critic', '独立查找反例和证据缺口', roles);
    await create('lead', '星伴综合判断迭代优先级', ['critic']);
    publish();
  }
  async function execute<R>(role: Role, work: () => Promise<R>) {
    check();
    const task = created.get(role);
    if (!task) throw Error('未知探索角色。');
    const member = role === 'plan' || role === 'lead' ? lead : { id: SessionId(runId + '/' + role) } as Agent;
    if (member !== lead && roster.has(member.id)) throw Error('探索角色已在执行。');
    roster.set(member.id,member);
    try {
      const claimed = await board.updateTask(member, { action: 'claim', taskId: task.id, expectedRevision: task.revision });
      check();
      publish();
      check();
      const result = await work();
      check();
      await board.updateTask(member, { action: 'complete', taskId: task.id, expectedRevision: claimed.revision });
      check();
      publish();
      return result;
    } finally {
      if (member !== lead) roster.delete(member.id);
    }
  }
  const step: Step = (role, work) => {
    const request = execute(role, work);
    pending.add(request);
    request.then(() => pending.delete(request), () => {
      closed = true;
      failed ??= role;
      pending.delete(request);
    });
    return request;
  };
  try {
    await board.setEnabled(lead, true);
    await create('plan', '星伴确定方向与分工', []);
    publish();
    check();
    const result = await run(step, assign, lifetime.signal);
    check();
    if (!created.has('lead') || pending.size || board.listTasks(lead).some(task => task.status !== 'completed'))
      throw Error('探索团队仍有未完成的研究。');
    return result;
  } catch (err) {
    closed = true;
    publish(true);
    throw err;
  } finally {
    closed = true;
    lifetime.abort();
    await Promise.allSettled(pending);
    roster.clear();
    await fiber.dispose();
  }
}
