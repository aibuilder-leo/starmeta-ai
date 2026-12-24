import { randomUUID } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { cleanGalaxyText, privateJson, type IntakeProfile } from './galaxy';

type Scope = IntakeProfile['galaxy'];
const input = z.strictObject({ url:z.url().max(2000), text:z.string().max(120000),
  offset:z.int().min(-840).max(840) });
const stamp = /[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}/g;

// Only a rendered Galaxy issue detail is a source. Never infer identity or state from a description/comment.
export function visibleDetail(scope: Scope, raw: unknown) {
  const { url,text,offset } = input.parse(raw);
  const parsed = new URL(url);
  const path = /^\/projectInfo\/issue\/(\d+)(?:\/(\d+))?\/?$/.exec(parsed.pathname);
  if (parsed.origin !== scope.origin || parsed.username || parsed.password || path?.[1] !== scope.project) return;
  const value = '\n'+text.replace(/\r/g,'');
  const heads = [...value.matchAll(/\n#([1-9]\d{0,18})\n复制链接\n([^\n]+)\n状态[:：]\s*([^\n]+?)解决结果[:：]\s*([^\n]*)\n/g)];
  const head = heads[0];
  if (heads.length !== 1 || !head || (path[2] && path[2] !== head[1])) return;
  const body = value.slice(head.index+head[0].length);
  const top = body.split(/描述[:：]/)[0]!;
  const req = top.match(/关联需求[:：]\s*([1-9]\d{0,18})-/)?.[1];
  if (req !== scope.requirement) return;
  const tail = body.split(/\n发布\s*\n发现方式\s*[:：]/);
  if (tail.length !== 2) return;
  const panel = tail[1]!;
  const assignment = [...panel.matchAll(/优先级\s*[:：]\s*(P\d)\s*经办人\s*[:：]\s*([^\n]*)\n解决人\s*[:：]/g)];
  if (assignment.length !== 1) return;
  const assignee = assignment[0]![2]?.split('·').at(-1)?.trim();
  const created = top.match(stamp)?.[0];
  const log = tail[0]!.split(/附件[:：]/).at(-1)?.split('问题动态').at(-1);
  const updated = log?.match(stamp)?.[0];
  if (!created || !updated || !assignee) return;
  const at = (s: string) => new Date(Date.parse(s.replace(' ','T')+'Z')+offset*60000).toISOString();
  const description = body.split(/描述[:：]/)[1]?.split(/附件[:：]/)[0]?.trim().slice(0,2000) ?? '';
  return { issue:head[1]!,requirement:req,title:cleanGalaxyText(head[2]!,300),status:head[3]!.trim(),
    resolution:head[4]!.trim(),priority:assignment[0]![1]!,assignee:assignee === scope.assignee ? assignee : null,
    description:assignee === scope.assignee ? cleanGalaxyText(description,1000) : '',createdAt:at(created),updatedAt:at(updated) };
}

type Seen = NonNullable<ReturnType<typeof visibleDetail>> & { seenAt:string };

// Native messages arrive one page at a time. Never extend another tab's observation on a later capture.
export function capture(scope: Scope, pages: unknown[], now = Date.now()) {
  if (scope.watch || !scope.snapshotFile) throw new Error('watch_requires_complete_list');
  const stamp = new Date(now).toISOString();
  const file = scope.snapshotFile;
  const issues = new Map<string, Seen>();
  try {
    const old = privateJson(file) as {origin:string;project:string;issues:Seen[]};
    if (old.origin !== scope.origin || old.project !== scope.project) throw new Error('different_scope');
    for (const item of old.issues) if (item.requirement === scope.requirement &&
      Date.parse(item.seenAt) > now - scope.maxAgeMinutes*60000) issues.set(item.issue,item);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const seen = [];
  for (const page of pages) {
    const detail = visibleDetail(scope,page);
    if (!detail || Date.parse(detail.updatedAt) > now+30000) continue;
    const old = issues.get(detail.issue);
    if (old && old.updatedAt > detail.updatedAt) continue;
    issues.set(detail.issue,{ ...detail,seenAt:stamp });
    seen.push(detail.issue);
  }
  if (!seen.length) return seen;
  const snapshot = { origin:scope.origin,project:scope.project,capturedAt:stamp,issues:[...issues.values()] };
  writeSnapshot(file,snapshot);
  return seen;
}

export function writeSnapshot(file: string, snapshot: unknown) {
  const tmp = file + '.' + randomUUID();
  try {
    writeFileSync(tmp,JSON.stringify(snapshot),{flag:'wx',mode:0o600});
    renameSync(tmp,file);
  } finally { try { unlinkSync(tmp); } catch { /* Already published. */ } }
}
