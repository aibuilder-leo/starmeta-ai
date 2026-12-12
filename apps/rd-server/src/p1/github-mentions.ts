import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ErrorCodes, GithubMemberBinding, GithubMentionPolicy, RdError, requestHash, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { RepositoryConnections } from '../repositories/connections';
import type { FastifyInstance } from 'fastify';
import type { P1Http, P1HttpOptions } from './http';

const path = '/api/projects/:id/github-mentions';
export const githubMentionRead = path;
export const githubMentionWrites = ['POST ' + path, 'PUT ' + path + '/members/:userId'];
const account = z.object({ id: z.number().int().positive(), type: z.literal('User'), login: z.string().regex(/^[a-z0-9-]{1,39}$/i) });
const pr = z.object({ number: z.number().int().positive() });
const envelope = z.object({
  action: z.literal('created'), repository: z.object({ id: z.number().int().positive(), full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  installation: z.object({ id: z.number().int().positive() }).optional(), sender: account,
  comment: z.object({ user: account, id: z.number().int().positive(), body: z.string().min(1).max(4000), created_at: z.iso.datetime() }),
  issue: pr.extend({ pull_request: z.object({ url: z.string() }) }).optional(), pull_request: pr.optional(),
});
type Rule = { projectId: string; bot: string; since: string; version: number };
type Directory = Pick<RepositoryConnections, 'githubDirectoryUser'|'githubPublisher'>;
const forbidden = (): never => { throw new RdError(ErrorCodes.forbidden, '当前账号未绑定或不可派活'); };

export function registerGithubMentions(app: FastifyInstance, cp: ControlPlane, http: P1Http, directory: Directory) {
  const store = cp.store, db = store.database;
  const read = (project: string) => {
    const rule = db.get<{ enabled: number; bot: string; version: number }>('SELECT enabled,bot,version FROM github_mentions WHERE project_id=?',project);
    const identities = db.all<{ userId: string; login: string | null; name: string }>('SELECT m.user_id AS userId,u.display_name AS name,g.login FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id LEFT JOIN github_members g ON g.project_id=m.project_id AND g.user_id=m.user_id WHERE m.project_id=?', project);
    return { enabled: Boolean(rule?.enabled), bot: rule?.bot ?? '星伴', version: rule?.version ?? 0, identities };
  };
  app.get(path, async req => {
    const project = (req.params as {id:string}).id;
    http.projectOwner(req,project);
    return read(project);
  });
  app.post(path, async req => {
    const project = (req.params as {id:string}).id;
    http.projectOwner(req,project);
    const policy = GithubMentionPolicy.parse(req.body);
    const repo = db.get<{ id: string }>("SELECT provider_repo_id AS id FROM repository_connections WHERE project_id=? AND source IN ('github-app','github-token')",project);
    if (!repo?.id || (policy.enabled && !directory.githubPublisher(project))) throw new RdError(ErrorCodes.not_ready, '需要完整的仓库连接');
    if (read(project).version !== policy.expectedVersion) throw new RdError(ErrorCodes.version_conflict,'请刷新后重试');
    db.run('INSERT OR REPLACE INTO github_mentions VALUES(?,?,?,?,?,?)',project,Number(policy.enabled),policy.bot,policy.expectedVersion+1,repo.id,new Date().toISOString());
    store.audit('github.mentions_changed',project,{});
    return read(project);
  });
  app.put(path + '/members/:userId', async req => {
    const { id: project, userId } = req.params as { id: string; userId: string };
    http.projectOwner(req,project);
    const { login } = GithubMemberBinding.parse(req.body);
    const membership = () => db.get<{ version: number }>('SELECT membership_version AS version FROM projects WHERE id=?', project)?.version;
    const before = membership();
    const verified = login === null ? null : await directory.githubDirectoryUser(project,login);
    http.projectOwner(req,project);
    if (!http.collaborationIdentity(req).active()) return forbidden();
    if (before !== membership()) throw new RdError(ErrorCodes.version_conflict,'项目成员已变更，请刷新后重试');
    if (login === null) db.run('DELETE FROM github_members WHERE project_id=? AND user_id=?',project,userId);
    else {
      if (!verified) return forbidden();
      if (!db.get('SELECT 1 FROM p1_project_members m JOIN auth_directory_emails e ON e.user_id=m.user_id WHERE m.project_id=? AND m.user_id=? AND lower(e.email)=?',project,userId,verified.email)) return forbidden();
      if (db.get('SELECT 1 FROM github_members WHERE project_id=? AND user_id<>? AND (account_id=? OR login=?)',project,userId,verified.account,login))
        throw new RdError(ErrorCodes.conflict,'该账号已有其他绑定');
      db.run('INSERT INTO github_members VALUES(?,?,?,?,?) ON CONFLICT(project_id,user_id) DO UPDATE SET login=excluded.login,account_id=excluded.account_id,email_hash=excluded.email_hash',
        project,userId,login,verified.account,requestHash(verified.email));
    }
    store.audit('github.binding_changed',project,{});
    return read(project);
  });
}

// Two deliveries may race while start/decide is awaiting I/O. The durable
// receipt covers later replays. Concurrent senders must share the same failure too.
const pendingComments = new WeakMap<ControlPlane, Map<string, Promise<{ received: number }>>>();
async function dispatchOnce(cp: ControlPlane, key: string, dispatch: () => Promise<{ received: number }>) {
  let pending = pendingComments.get(cp);
  if (!pending) {
    pending = new Map();
    pendingComments.set(cp, pending);
  }
  const current = pending.get(key);
  if (current) {
    await current;
    return { received: 0 };
  }
  const result = Promise.resolve().then(dispatch);
  pending.set(key, result);
  try { return await result; }
  finally { pending.delete(key); }
}

export async function receiveMention(cp: ControlPlane, options: P1HttpOptions, directory: Directory, event: string, payload: unknown) {
  const { store } = cp, db = store.database;
  const ignored = () => { store.audit('github.ignored','评论不符合派活规则',{}); return { received: 0 }; };
  const parsed = envelope.safeParse(payload);
  if (!parsed.success || !options.start || options.preview) return ignored();
  const { sender,comment,repository,installation,issue,pull_request } = parsed.data;
  const iid = event === 'issue_comment' ? issue?.number : event === 'pull_request_review_comment' ? pull_request?.number : undefined;
  if (!iid || sender.id !== comment.user.id || sender.login !== comment.user.login) return ignored();
  const resolveRule = () => db.all<Rule>(
    'SELECT g.project_id AS projectId,g.bot,g.since,g.version FROM github_mentions g JOIN repository_connections c ON c.project_id=g.project_id AND g.repo_id=c.provider_repo_id ' +
    "WHERE g.enabled=1 AND g.repo_id=? AND lower(c.repository)=lower(?) AND (c.source='github-token' OR (c.source='github-app' AND c.installation_id=?))",
    String(repository.id),repository.full_name,installation?.id ?? null);
  const rules = resolveRule(), rule = rules[0];
  if (rules.length !== 1 || !rule || Date.parse(comment.created_at) < Date.parse(rule.since) || Date.parse(comment.created_at) > Date.now()+60000) return ignored();
  const prefix = '@' + rule.bot;
  const content = comment.body.slice(prefix.length);
  if (!comment.body.startsWith(prefix) || !/^\s+\S/u.test(content) || !content.trim()) return ignored();
  const projectId = rule.projectId;
  const eventKey = requestHash([repository.id,event,comment.id]);
  const authority = () => {
    const candidates = resolveRule();
    const project = store.mustProject(projectId);
    const settings = JSON.parse(project.settings_json) as { codeHostKind?: string; remoteProjectRef?: string };
    if (candidates.length !== 1 || candidates[0]?.projectId !== projectId || candidates[0].version !== rule.version ||
      settings.codeHostKind !== 'github' || settings.remoteProjectRef?.toLowerCase() !== repository.full_name.toLowerCase()) return forbidden();
    const row = db.get<{ subjectId: string; issuer: string; email: string; hash: string }>(
      'SELECT u.id AS subjectId,u.issuer,lower(e.email) AS email,g.email_hash AS hash FROM github_members g JOIN auth_users u ON u.id=g.user_id ' +
      'JOIN auth_directory_emails e ON e.user_id=u.id WHERE g.project_id=? AND g.account_id=? AND g.login=?',projectId,String(sender.id),sender.login);
    if (!row || requestHash(row.email) !== row.hash) return forbidden();
    const caller: CallerContext = { kind:'user',subjectId:row.subjectId,issuer:row.issuer,traceId:randomUUID() };
    options.access.require(caller,'dispatch',{ projectId,kind:'project' });
    return caller;
  };
  let caller: CallerContext;
  try { caller = authority(); } catch { return ignored(); }
  const guard = () => { if (authority().subjectId !== caller.subjectId || store.getSetting('kill_switch')) forbidden(); };
  const starter = options.start;
  return dispatchOnce(cp, eventKey, async () => {
    if (db.get('SELECT 1 FROM github_comments WHERE project_id=? AND event_key=?',projectId,eventKey)) return { received: 0 };
    guard();
    const key = 'github:' + eventKey;
    const url = 'https://github.com/' + repository.full_name + '/pull/' + iid;
    const review = /^review$/iu.test(content.trim());
    const owned = db.get<{ id: string; version: number; delivery: number }>("SELECT t.id,t.version,t.delivery_version AS delivery FROM tasks t JOIN external_ops o ON t.id=o.task_id WHERE t.project_id=? AND o.kind='create_mr' AND o.state='done' AND json_extract(o.result_json,'$.simulated')=0 AND json_extract(o.result_json,'$.iid')=? AND lower(json_extract(o.result_json,'$.url'))=lower(?)",projectId,iid,url);
    let taskId: string;
    if (!review && owned) {
      await cp.decide(owned.id,owned.delivery,{ decision:'reject', expectedVersion:owned.version, comment:content.trim().slice(0,1000) },key,
        { caller, decisions:options.decisions, ...(options.growth ? {growth:options.growth.growth} : {}) });
      taskId = owned.id;
    } else {
      const result = await starter.start(caller, { projectId,requestId:key,goal: (review ? '只读评审 ' : '按 PR 评论处理 ') + url + '\n' + comment.body.slice(0,1500),
        githubComment:{ url,eventKey }, memberEmployeeIds:[],runnerPref:'auto',
        ...(review ? { commandReview:true, workKind:'review',mergeRequestIid:iid,reviewTarget:{ provider:'github',repository:repository.full_name,iid } } : {workKind:'code'}) },key,guard);
      taskId = result.task.id;
    }
    const send = process.env.STARMATE_GITHUB_MENTION_REPLY === '1';
    if (!db.run('INSERT OR IGNORE INTO github_comments VALUES(?,?,?,?)',projectId,eventKey,taskId,send?'unconfirmed':'disabled').changes) return { received:0 };
    if (send) {
      try {
        const publisher = directory.githubPublisher(projectId);
        if (!publisher) return forbidden();
        await publisher.acknowledgeMention(iid,repository.full_name,taskId,guard);
        db.run("UPDATE github_comments SET reply='sent' WHERE project_id=? AND event_key=?",projectId,eventKey);
      } catch { store.audit('github.reply_unconfirmed','回写未确认，禁止自动重发',{taskId}); }
    }
    return { received:1 };
  });
}
