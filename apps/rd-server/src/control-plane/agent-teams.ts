import { projectTaskView, taskReady } from '@deepseek-ai/dsh-agent-team/src/task-view.ts';
import { TeamId, TeamTaskId, type TeamTaskSnapshot } from '@deepseek-ai/dsh-agent-team/types';
import type { TeamTask, TeamTaskView } from '@starmeta-ai/contracts/rd';

const status = { todo: 'pending', doing: 'in_progress', done: 'completed' } as const;

/** Rebuild DSH's read model from the authoritative board. No second journal or shared worker filesystem. */
export function agentTeam(rootId: string, board: TeamTask[]) {
  const tasks = board.map((task): TeamTaskSnapshot => ({
    id: TeamTaskId(task.id), revision: task.revision, subject: task.subject, description: task.description,
    status: status[task.state], blockedBy: task.blockedBy.map(TeamTaskId),
    writeScopes: task.writeScopes.map(path => path.replace(/\/(?:\*\*)?$/, '')),
  }));
  const state = { id: TeamId(rootId), tasks, nextTaskNumber: tasks.length + 1 };
  return {
    views: () => board.map((task, index): TeamTaskView => {
      const { ready, writeScopeWarnings } = projectTaskView(state, tasks[index]!);
      return { ...task, ready, writeScopeWarnings };
    }),
    dependenciesDone(id: string) {
      const task = tasks.find(candidate => candidate.id === id);
      return Boolean(task && taskReady(state, task));
    },
  };
}
