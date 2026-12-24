import { z } from 'zod';
import { cleanGalaxyText, snapshot, type IntakeProfile } from './galaxy';
import { writeSnapshot } from './capture';

type Scope = IntakeProfile['galaxy'];
const number = z.int().positive();
const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
const list = z.strictObject({
  url:z.string(), processorId:number, offset:z.int().min(-840).max(840),
  count:z.int().min(0).max(500), scanned:z.int().min(0).max(500),
  rows:z.array(z.strictObject({
    id:number, projectId:number, requirementId:number, processorId:number.nullable(),
    title:z.string().min(1).max(1024), description:z.string().max(2000),
    status:z.string().min(1).max(30), resolution:z.string().max(60),
    priority:z.string().max(2), created:localTime, updated:localTime,
  })).max(500),
});

// The API and browser must apply identical checks to the complete list before replacing any observation.
export function projectSnapshot(scope: Scope, input: unknown, now = Date.now()) {
  const {url,processorId,offset,count,scanned,rows} = list.parse(input);
  if (!scope.watch || processorId !== scope.watch.processorId || url !== scope.origin+'/projectInfo/issue/'+scope.project ||
      count !== scanned || rows.length > count || new Set(rows.map(r=>r.id)).size !== rows.length)
    throw new Error('galaxy_list_incomplete');
  const at = (s: string) => {
    const date = new Date(s.replace(' ','T')+'Z');
    if (date.toISOString().slice(0,19) !== s.replace(' ','T')) throw new Error('galaxy_list_time');
    return new Date(date.getTime()+offset*60000).toISOString();
  };
  const capturedAt = new Date(now).toISOString();
  const issues = rows.map(row => {
    const createdAt = at(row.created), updatedAt = at(row.updated);
    if (String(row.projectId)!==scope.project || String(row.requirementId)!==scope.requirement ||
        updatedAt < createdAt || Date.parse(updatedAt)>now+30000) throw new Error('galaxy_list_scope');
    const ours = row.processorId === processorId;
    return { issue:String(row.id), requirement:scope.requirement, assignee:ours ? scope.assignee : null,
      title:cleanGalaxyText(row.title,300), description:ours ? cleanGalaxyText(row.description,1000) : '',
      priority:row.priority, status:row.status, resolution:row.resolution, createdAt,updatedAt,seenAt:capturedAt };
  });
  const data = snapshot.parse({origin:scope.origin,project:scope.project,processorId,capturedAt,issues});
  if (Buffer.byteLength(JSON.stringify(data)) > 2_000_000) throw new Error('galaxy_list_size');
  return data;
}

export function captureList(scope: Scope, input: unknown, now = Date.now()) {
  if (!scope.snapshotFile || scope.watch?.api) throw new Error('galaxy_snapshot_disabled');
  const data = projectSnapshot(scope,input,now);
  writeSnapshot(scope.snapshotFile,data);
  return data.issues.map(i=>i.issue);
}
