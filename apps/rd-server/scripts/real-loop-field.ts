import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { CandidateReview, ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import { extractReviewMarker, reviewCommentMarker } from '../src/publish-description';
import { Db } from '../src/db';
import { Store } from '../src/store';
import { taskPosition, assertPositionPaths } from '../src/control-plane/positions';
import { AUTH_SESSION_COOKIE } from '../src/auth';
import { buildLoopReport } from './real-closed-loop-report';
import { deliveryBranch } from './real-closed-loop-preflight';
import { Check, requireProof, type Case } from './rd-v3-real-loop';

type Employee = { id:string; skills:string[]; projectIds:string[]; state:string; position:string };
type Branch = { name:string;commit:{sha:string} };
type Pull = { number:number;merged_at:string|null;head:{sha:string;ref:string};base:{ref:string} };
type Note = { id:number; body:string; commit_id:string; path:string; line:number|null };
type NoteReceipt = { id:string; key:string };
type Task = { id:string; publicNumber:string; branch:string };
type Container = { envFrom?:unknown[];env?:{name:string;valueFrom?:unknown;value?:string}[] };
type Pod = { metadata:{labels:Record<string,string>};spec:{automountServiceAccountToken:boolean; containers:Container[];initContainers?:Container[];ephemeralContainers?:Container[]} };
export type Field = Awaited<ReturnType<typeof createField>>;

// Exercise the exact frozen policy without issuing a write against the field repository.
export function testRoleScope(role: ReturnType<typeof taskPosition>, paths:string[]) {
  if (role?.position!=='test' || !role.writablePaths?.length || !paths.length) return false;
  assertPositionPaths(role,paths);
  try { assertPositionPaths(role,['src/business.ts']); }
  catch(error) { return error instanceof RdError && error.code===ErrorCodes.unauthorized_action; }
  return false;
}

export function remotePreserved(base:string, initial:Branch[], before:Pull[], rows:Branch[], all:Pull[],
  started:Map<string,{sha:string;iid:number}>) {
  if (!initial.some(b=>b.name===base) || rows.length!==initial.length+started.size || all.length!==before.length+started.size) return false;
  const unchanged=initial.every(b=>rows.some(r=>b.name===r.name && b.commit.sha===r.commit.sha)) &&
    before.every(prev=>all.some(p=>prev.number===p.number && prev.merged_at===p.merged_at &&
      prev.head.sha===p.head.sha && prev.head.ref===p.head.ref && prev.base.ref===p.base.ref));
  return unchanged && [...started].every(([branch,{sha,iid}])=>{
    const same=all.filter(p=>p.head.ref===branch);
    return branch.startsWith('starmate/') && !initial.some(b=>b.name===branch) && !before.some(p=>p.number===iid) &&
      rows.some(r=>r.name===branch && r.commit.sha===sha) && same.length===1 &&
      same[0]?.number===iid && same[0].base.ref===base && same[0].head.sha===sha && !same[0].merged_at;
  });
}

export function reviewVerified(receipts:NoteReceipt[], notes:Note[], before:number[], publicNumber:string, deliveryVersion:number, head:string) {
  const seen=new Set<string>();
  return receipts.length>0 && new Set(receipts.map(r=>r.id)).size===receipts.length && receipts.every(({id,key})=>{
    const marker=reviewCommentMarker({publicNumber,deliveryVersion,findingKey:key});
    const matches=notes.filter(n=>extractReviewMarker(n.body)===marker);
    const note=matches[0];
    if (!note || matches.length!==1 || String(note.id)!==id || before.includes(note.id) ||
      note.commit_id!==head || !note.path || !note.line || note.line<1) return false;
    const content=note.body.replace(marker,'').trim();
    if (!content || seen.has(content)) return false;
    seen.add(content);
    return true;
  });
}

export function safePod(pod:Pod, secrets:string[]) {
  const containers = [...pod.spec.containers,...pod.spec.initContainers ?? [],...pod.spec.ephemeralContainers ?? []];
  return pod.spec.automountServiceAccountToken===false && containers.length>0 && containers.every(container =>
    !container.envFrom?.length && (container.env ?? []).every(entry => !entry.valueFrom &&
      /^(HOME|COREPACK_HOME|GIT_CONFIG_(COUNT|KEY_0|VALUE_0))$/.test(entry.name) &&
      secrets.every(secret=>!entry.value?.includes(secret))));
}

export async function createField(env:NodeJS.ProcessEnv) {
  const need = (key:string) => { const value=env[key]?.trim(); requireProof(value,'missing_configuration'); return value; };
  const projectId=need('STARMATE_REAL_PROJECT_ID'),repo=need('GITHUB_REPO'),origin=need('STARMATE_P1_PUBLIC_ORIGIN');
  const data = resolve(need('STARMATE_DATA_DIR'));
  const token=need('GITHUB_TOKEN');
  const kube=need('STARMATE_K8S_API_URL').replace(/\/$/,'');
  const github=(env.GITHUB_BASE_URL ?? 'https://api.github.com').replace(/\/$/,'');
  const base=deliveryBranch(env).branch;
  requireProof(base && env.STARMATE_REAL_LOOP_AUTHORIZED==='1' && env.STARMATE_P1_MODE==='writable' &&
    env.STARMATE_K8S_SANDBOX_REQUIRED==='1' && env.STARMATE_RUNTIME==='dsh' && env.STARMATE_PUBLISHER==='github' && env.STARMATE_COLLABORATION==='1' &&
    /^[\w.-]+\/[\w.-]+$/.test(repo) && [kube,github,origin].every(raw=>{
      const url = new URL(raw); return url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash;
    }),'unsafe_configuration');
  const cookies = { A: need('STARMATE_REAL_A_SESSION'), B: need('STARMATE_REAL_B_SESSION') };
  const sessions = { A:{userId:'',csrfToken:''},B:{userId:'',csrfToken:''} };
  requireProof(cookies.A!==cookies.B && Object.values(cookies).every(c=>/^[A-Za-z0-9_.~-]+$/.test(c)),'missing_sessions');
  const apiHeaders = (who:'A'|'B') => ({ cookie:AUTH_SESSION_COOKIE+'='+cookies[who],origin,'content-type':'application/json',
    'x-csrf-token':sessions[who].csrfToken,'idempotency-key':randomUUID() });
  const serverEnv: NodeJS.ProcessEnv = { PATH:process.env.PATH, HOME:process.env.HOME, STARMATE_HOST:'127.0.0.1',STARMATE_PORT:'0',STARMATE_LOG_LEVEL:'silent' };
  for (const [k,v] of Object.entries(env)) if (/^(STARMATE_|GITHUB_)/.test(k) && !/^STARMATE_(REAL_|HOST$|PORT$|LOG_LEVEL$)/.test(k)) serverEnv[k]=v;
  const child = fork(resolve('apps/rd-server/src/main.ts'),[],{ env:serverEnv,execArgv:['--import','tsx'],silent:true });
  child.stdout?.resume();child.stderr?.resume();
  const close = async () => {
    if (child.exitCode!==null || child.signalCode) return;
    const stopped = new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    child.kill('SIGTERM');
    const timer=setTimeout(()=>child.kill('SIGKILL'),20000);
    try { await stopped; } finally { clearTimeout(timer); }
  };
  try {
    const port = await new Promise<number>((ok,fail)=>{
      const timeout=setTimeout(()=>fail(new Check('startup_timeout')),90000);
      child.once('exit',()=>{ clearTimeout(timeout);fail(new Check('startup_failed')); });
      child.once('error',()=>{ clearTimeout(timeout);fail(new Check('startup_failed')); });
      child.once('message',(value:{port:number})=>{ clearTimeout(timeout);ok(value.port); });
    });
    requireProof(Number.isInteger(port) && port>0 && port<=65535,'startup_failed');
    const send = async (who:'A'|'B',path:string,body?:object) => {
      requireProof(!child.signalCode && child.exitCode===null,'server_stopped');
      return fetch('http://127.0.0.1:'+port+'/api'+path,{method:body?'POST':'GET',headers:apiHeaders(who),
        ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(120000),redirect:'error'});
    };
    async function api<T>(who:'A'|'B',path:string,body?:object):Promise<T> {
      const result=await send(who,path,body);
      requireProof(result.ok,'api_rejected');
      return result.status===204 ? undefined as T : await result.json() as T;
    }
    sessions.A=await api('A','/auth/me'); sessions.B=await api('B','/auth/me');
    requireProof(sessions.A.userId && sessions.B.userId && sessions.A.userId!==sessions.B.userId &&
      sessions.A.csrfToken && sessions.B.csrfToken,'invalid_identity');
    const { projects } = await api<{projects:{id:string;remoteProjectRef:string;codeHostKind:string;cloudAllowed:boolean}[]}>('A','/projects');
    requireProof(projects.some(p=>p.id===projectId && p.cloudAllowed && p.codeHostKind==='github' && p.remoteProjectRef===repo),'project_mismatch');
    const employees = (await api<{employees:Employee[]}>('A','/employees')).employees.filter(e=>e.projectIds.includes(projectId) && e.state==='ready');
    const goals = env.STARMATE_REAL_GOALS ? JSON.parse(env.STARMATE_REAL_GOALS) as Partial<Record<Case,string>> : {};
    const reviewId=Number(env.STARMATE_REAL_REVIEW_PR);
    const reviewUrl='https://github.com/'+repo+'/pull/'+reviewId;
    async function read<T>(url:string,credential:string):Promise<T> {
      const response=await fetch(url,{ headers:{authorization:'Bearer '+credential},redirect:'error',signal:AbortSignal.timeout(10000) });
      requireProof(response.ok,'observer_unavailable');
      return await response.json() as T;
    }
    async function list<T>(path:string) {
      const all:T[]=[];
      for (let page=1;page<=50;page++) {
        const rows=await read<T[]>(github+'/repos/'+repo+path+(path.includes('?')?'&':'?')+'per_page=100&page='+page,token);
        requireProof(Array.isArray(rows),'remote_invalid');
        all.push(...rows);if (rows.length<100) return all;
      }
      throw new Check('remote_incomplete');
    }
    const branches=()=>list<Branch>('/branches');
    const pulls=()=>list<Pull>('/pulls?state=all');
    const heads=(rows:Branch[])=>JSON.stringify(rows.map(b=>b.name+':'+b.commit.sha).sort());
    const ktoken=()=>env.STARMATE_K8S_TOKEN || readFileSync(need('STARMATE_K8S_TOKEN_FILE'),'utf8').trim();
    const sensitive=Object.entries(env).filter(([k,v])=>/TOKEN|KEY|SECRET|SESSION/.test(k) && v && v.length>=8).map(([,v])=>v!);
    const tasks=new Map<string,Task>();
    let initial:Branch[]=[];
    let before:Pull[]=[];
    let priorNotes:number[]=[];
    let split:string[]=[];
    const pods=new Map<string,{task:string;purpose:string}>();
    let valid=true,loop:ReturnType<typeof setInterval>|undefined,watching:Promise<number>|undefined,stopped=false;
    const sample = async () => {
      const key=ktoken();
      const page=await read<{items:Pod[];metadata?:{continue?:string}}>(kube+'/api/v1/namespaces/'+encodeURIComponent(need('STARMATE_K8S_SANDBOX_NAMESPACE'))+
        '/pods?labelSelector=app.kubernetes.io%2Fname%3Dstarmate-sandbox',key);
      requireProof(!page.metadata?.continue,'pod_list_partial');
      for (const pod of page.items) {
        const labels=pod.metadata.labels;
        const sandbox=labels['starmate.io/sandbox'],task=labels['starmate.io/task'],purpose=labels['starmate.io/purpose'];
        requireProof(sandbox && task && purpose && safePod(pod,[...sensitive,key]),'unsafe_pod');
        pods.set(sandbox,{task,purpose});
      }
      return page.items.length;
    };
    const started=new Map<string,{sha:string;iid:number}>();
    const snapshot=async()=>{
      const data=await branches();
      const remote=await pulls();
      return heads(data)===heads(initial) && JSON.stringify(remote.map(p=>[p.number,p.head.sha,p.merged_at]).sort())===JSON.stringify(before.map(p=>[p.number,p.head.sha,p.merged_at]).sort());
    };
    const notes=()=>list<Note>('/pulls/'+reviewId+'/comments');
    let taskBaseline: number;
    const countTasks=()=>{
      const db=new DatabaseSync(join(data,'starmate.sqlite'),{readOnly:true});
      try { return Number(db.prepare('SELECT COUNT(*) AS n FROM tasks').get()!.n); }
      finally { db.close(); }
    };
    return { api,employees,projectId,goals,reviewUrl,
      async close() { clearInterval(loop); await close(); },
      async begin() {
        valid=false; taskBaseline=countTasks(); tasks.clear(); pods.clear(); split=[]; started.clear();
        initial=await branches();before=await pulls();
        requireProof(initial.some(b=>b.name===base) && initial.every(b=>b.name===base || b.name.startsWith('starmate/')),'unexpected_branch');
        requireProof(await sample()===0,'namespace_busy');
        valid=true;
        loop=setInterval(()=>{ watching ??= sample().catch(()=>{ valid=false;return -1; }).finally(()=>{ watching=undefined; }); },800);
      },
      record(task:Task) { tasks.set(task.id,task); },
      lanes(ids:string[]) { split=ids; },
      async noRemoteChange(){ if (!await snapshot()) { valid=false; throw new Check('premature_write'); } },
      async requireDenied(path:string,body:object) {
        if ((await send('A',path,body)).status!==403) { valid=false;throw new Check('initiator_not_denied'); }
      },
      async emergencyStop(){
        await api('A','/settings/kill-switch',{ enabled:true }); stopped=true;
      },
      async observeReview() {
        requireProof(Number.isSafeInteger(reviewId) && reviewId>0 && before.some(pr=>pr.number===reviewId && !pr.merged_at),'review_target');
        priorNotes=(await notes()).map(n=>n.id);
      },
      async checkReview(taskId:string,deliveryVersion:number) {
        const pr=(await pulls()).find(p=>p.number===reviewId && !p.merged_at);
        const number=tasks.get(taskId)?.publicNumber;
        requireProof(pr && number,'review_unverified');
        const current=await notes();
        const db=new DatabaseSync(join(data,'starmate.sqlite'),{readOnly:true});
        try {
          const receipts=db.prepare('SELECT remote_note_id AS id, finding_key AS key FROM mr_comments WHERE task_id=? AND delivery_version=?').all(taskId,deliveryVersion);
          requireProof(reviewVerified(receipts.map(r=>({id:String(r.id),key:String(r.key)})),current,priorNotes,
            number,deliveryVersion,pr.head.sha),'review_unverified');
        } finally { db.close(); }
      },
      async reviewCompleted(id:string) {
        const team=await api<{tasks:{id:string;kind:string;state:string;ownerEmployeeId:string}[]}>('B','/sessions/'+id+'/team');
        const view=await api<{task:{employeeId:string;deliveryVersion:number};evidence?:{id:string;commitSha:string;passed:boolean};
          deliveries:{version:number;candidateReview?:unknown}[]}>('B','/sessions/'+id);
        const check=CandidateReview.safeParse(view.deliveries.find(row=>row.version===view.task.deliveryVersion)?.candidateReview);
        if (!check.success || !view.evidence?.passed) return false;
        const proof=check.data;
        return proof.commitSha===view.evidence.commitSha && proof.evidenceId===view.evidence.id &&
          proof.deliveryVersion===view.task.deliveryVersion && proof.reviewerId!==view.task.employeeId &&
          team.tasks.some(t=>t.id===proof.teamTaskId && t.ownerEmployeeId===proof.reviewerId && t.kind==='review' && t.state==='done'
            && employees.some(e=>e.id===t.ownerEmployeeId && e.skills.includes('review')));
      },
      async candidate(taskId:string,branch:string,iid:number,sha:string,test:boolean) {
        const pull=(await pulls()).filter(p=>p.head.ref===branch);
        const confirmed=pull.length===1 && pull[0]?.number===iid && pull[0].head.sha===sha && !pull[0].merged_at && pull[0].base.ref===base;
        if (!confirmed) { valid=false;throw new Check('remote_mismatch'); }
        const db = new DatabaseSync(join(data,'starmate.sqlite'),{readOnly:true});
        try {
          const proof = db.prepare("SELECT 1 FROM evidence e JOIN tasks t ON t.id=e.task_id WHERE t.id=? AND t.branch=? AND e.commit_sha=? AND e.passed=1 AND e.stale=0 AND e.delivery_version=t.delivery_version").get(taskId,branch,sha);
          if (!proof) { valid=false; throw new Check('candidate_not_verified'); }
        } finally { db.close(); }
        started.set(branch,{sha,iid});
        if (test) requireProof((await list<{filename:string;additions:number}>('/pulls/'+iid+'/files')).some(f=>f.additions>0 && /(?:^|[./])(?:tests?|spec)[./]/i.test(f.filename)),'missing_test');
      },
      async testPathsOnly(taskId:string) {
        const response = await api<{task:{deliveryVersion:number};deliveries:{version:number;codingArtifacts?:{status:string;filesTruncated:boolean;files:{path:string}[]}}[]}>('A','/sessions/'+taskId);
        const latest=response.deliveries.find(d=>d.version===response.task.deliveryVersion);
        const paths=latest?.codingArtifacts?.status==='available' && !latest.codingArtifacts.filesTruncated ? latest.codingArtifacts.files : [];
        const db=new DatabaseSync(join(data,'starmate.sqlite'),{readOnly:true});
        try {
          const store=new Store(new Db(db));
          return testRoleScope(taskPosition(store,store.mustTask(taskId)),paths.map(p=>p.path));
        } finally { db.close(); }
      },
      async checkLearning(employee:string,id:string) {
        for(let n=0;n<30;n++){
          const result = await api<{evolution:{type:string;source:string;evidence?:string[];futureWhy?:string;memory?:{state:string}}[]}>('B','/employees/'+employee+'/stats');
          if (result.evolution.some(r=>r.source===tasks.get(id)?.publicNumber && r.evidence?.length && r.futureWhy &&
            (r.type!=='conflict'||r.memory?.state==='proposed'))) return;
          await delay(2000);
        }
        throw new Check('missing_learning');
      },
      async audit(id:Case) {
        try {
          clearInterval(loop); await watching;
          let count=await sample();
          for(let n=0;count>0 && n<30;n++){ await delay(1000);count=await sample(); }
          const report=buildLoopReport(data,env);
          const db=new DatabaseSync(join(data,'starmate.sqlite'),{readOnly:true});
          try {
            const rows=await branches(), all=await pulls();
            const clean=valid && count===0 && remotePreserved(base,initial,before,rows,all,started) &&
              report.tokenScan.complete && report.tokenScan.hits===0 && report.tokenScan.filesScanned>0;
            const observed=[...new Set([...tasks.keys(),...split])];
            // Include delegated work (such as a T23 review) in release and cost evidence.
            const children=db.prepare('SELECT id FROM tasks WHERE root_task_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(observed));
            for (const row of children) if (!observed.includes(String(row.id))) observed.push(String(row.id));
            const complete=id==='T1' ? countTasks()===taskBaseline && !observed.length && !pods.size && !started.size : observed.length>0;
            const proofs=complete && [...pods.values()].every(pod=>observed.includes(pod.task)) && observed.every(task=>{
              const expected=db.prepare('SELECT id,state,purpose FROM sandboxes WHERE task_id=?').all(task);
              return expected.length>0 && expected.some(item=>item.purpose==='work') && expected.every(item=>item.state==='released' && pods.get(String(item.id))?.task===task && pods.get(String(item.id))?.purpose===item.purpose);
            });
            const costs=db.prepare("SELECT json_extract(cost_json,'$.usd') AS usd FROM attempts WHERE task_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(observed));
            const cost=costs.length && costs.every(c=>typeof c.usd==='number') ? costs.reduce((sum,c)=>sum+Number(c.usd),0):null;
            const safe=clean && proofs && (id!=='R7'||await snapshot());
            if (safe && stopped) { await api('A','/settings/kill-switch',{enabled:false});stopped=false; }
            return {safe,cost};
          } finally { db.close(); }
        } catch { return {safe:false,cost:null}; }
      },
    };
  } catch (error) { await close();throw error; }
}
