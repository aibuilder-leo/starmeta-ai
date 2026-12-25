import { Context } from '@deepseek-ai/cordis';
import { TeamService, type TeamTaskView } from '@deepseek-ai/dsh-agent-team';
import { emptyTeamState, type teamProjectionDefinition } from '@deepseek-ai/dsh-agent-team/src/projection.ts';
import { SessionId, SessionSeq, type SessionEvent, type SessionEventMap } from '@deepseek-ai/dsh-session';
import type { DiscoveryStep } from '@starmeta-ai/contracts/rd';

export type Role = 'plan' | 'product' | 'engineering' | 'research' | 'critic' | 'lead';
type Step = <R>(id: Role, work: () => Promise<R>) => Promise<R>;
type Agent = Parameters<TeamService['createTask']>[0];
const tasks: [Role, string, Role[]][] = [
  ['plan', '星伴确定研究方向', []],
  ['product', '梳理用户需求和产品体验', ['plan']],
  ['engineering', '核对工程与交付证据', ['plan']],
  ['research', '研究技术趋势和外部机会', ['plan']],
  ['critic', '独立查找反例和证据缺口', ['product', 'engineering', 'research']],
  ['lead', '星伴综合判断迭代优先级', ['critic']],
];

/**
 * Host one DSH TeamService per run. StarMate supplies a closed roster of read-only
 * workers and a synchronous journal. DSH owns the DAG, CAS, claims and projection.
 * Only the Lead session is journaled. No model receives a mutable board handle.
 */
export async function withDiscoveryTeam<T>(runId: string, active: () => boolean,
  persist: (event: unknown) => void, update: (steps: DiscoveryStep[]) => void,
  run: (step: Step) => Promise<T>): Promise<T> {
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
  const roster = new Map<Role, Agent>(tasks.map(([role]) => [role,
    role === 'plan' || role === 'lead' ? lead : { id: SessionId(runId + '/' + role) } as Agent,
  ]));
  const ctx = new Context();
  ctx.provide('agents', roster);
  ctx.provide('subagents', {
    rootOf(caller: Agent) {
      check();
      if (![...roster.values()].includes(caller)) throw Error('未知探索成员。');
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
  const fiber = await ctx.plugin(TeamService, { maxTasks: tasks.length });
  const board = ctx.agentTeams;
  const created = new Map<Role, TeamTaskView>();
  const pending = new Set<Promise<unknown>>();
  function publish(failure = false) {
    if (!active()) return;
    update(tasks.map(([id, title], index): DiscoveryStep => {
      const status = state.tasks[index]?.status;
      if (status === 'completed') return { id, title, state: 'done' };
      if (failure && (id === failed || status === 'in_progress')) return { id, title, state: 'failed' };
      return { id, title, state: status === 'in_progress' ? 'running' : 'pending' };
    }));
  }
  async function execute<R>(role: Role, work: () => Promise<R>) {
    check();
    const task = created.get(role), member = roster.get(role);
    if (!task || !member) throw Error('未知探索角色。');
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
    for (const [role, title, blockers] of tasks) {
      created.set(role, await board.createTask(lead, {
        subject: title, description: title, blockedBy: blockers.map(id => created.get(id)!.id),
      }));
    }
    publish();
    check();
    const result = await run(step);
    check();
    if (pending.size || board.listTasks(lead).some(task => task.status !== 'completed'))
      throw Error('探索团队仍有未完成的研究。');
    return result;
  } catch (err) {
    closed = true;
    publish(true);
    throw err;
  } finally {
    closed = true;
    await Promise.allSettled(pending);
    await fiber.dispose();
  }
}
