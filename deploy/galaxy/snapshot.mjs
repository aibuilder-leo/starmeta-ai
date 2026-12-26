// Executed from /app in the *previous* control image, both online (inspect) and offline (snapshot).
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

function state(core = '/data/starmate.sqlite', chats = '/data/starmate-chats.sqlite') {
  const db = new DatabaseSync(core, {readOnly:true});
  const chat = new DatabaseSync(chats, {readOnly:true});
  try {
    const count = (query, source=db) => source.prepare('SELECT COUNT(*) n FROM '+query).get().n;
    const busy = {
      tasks:count("tasks WHERE stopping=1 OR state NOT IN ('failed','cancelled','done','review','closed','partial')"),
      runs:count("runs r JOIN tasks t ON r.task_id=t.id WHERE r.ended_at IS NULL AND t.state!='review'"),
      attempts:count("attempts WHERE status NOT IN ('exited','stopped','lost','failed','cancelled')"),
      handles:count("execution_handles WHERE state NOT IN ('succeeded','failed','stopped_confirmed')"),
      sandboxes:count("sandboxes WHERE state!='released' OR released_at IS NULL"),
      locks:count("projects WHERE write_lock_holder_task_id IS NOT NULL OR write_lock_attempt_id IS NOT NULL"),
      starts:count("p1_start_operations WHERE state NOT IN ('failed','succeeded')"),
      rework:count("p1_rework_commands WHERE state NOT IN ('failed','succeeded')"),
      groups:count("chat_group_messages WHERE state NOT IN ('posted','failed')"),
      outbox:count("outbox WHERE state NOT IN ('sent','failed_final')"),
      wps:count("wps_receipts WHERE status='processing'",chat),
      cards:count("chat_task_cards WHERE state='proposed' AND start_request_id IS NOT NULL",chat),
      turns:count("chat_turns WHERE state NOT IN ('failed','completed','cancelled','stopped','interrupted')",chat),
    };
    const schema=db.prepare('SELECT max(version) n FROM schema_migrations').get().n;
    // This guard also runs in the previous image, before the v20 tables exist.
    const trials=[];
    if (schema>=20) {
      busy.trials=count("p1_trial_runs WHERE state='running'");
      busy.trialLeases=count("p1_trial_leases WHERE released_at IS NULL");
      trials.push(count('p1_trial_runs'),count('p1_trial_actions'),count('p1_trial_receipts'));
    }
    const savedImage=db.prepare("SELECT json_extract(value_json,'$.sandbox.image') image FROM settings WHERE key='platform.runtime.integrations'").get()?.image;
    const rows=db.prepare('SELECT id,state,stopping,delivery_version FROM tasks ORDER BY id').all();
    const pending=chat.prepare("SELECT id,at,expires_at,body FROM wps_minutes WHERE kind='meeting' AND state='proposed' ORDER BY id").all();
    const cutoff=chat.prepare('SELECT at FROM wps_minutes_since WHERE only_row=1').get()?.at;
    const intake=count("sqlite_master WHERE type='table' AND name='intake_bindings'") ? [
      db.prepare('SELECT id,version,enabled,rule_json,armed_at FROM intake_bindings ORDER BY id').all(),
      db.prepare('SELECT binding,issue,round,task_id FROM intake_claims ORDER BY binding,issue,round').all(),
      db.prepare("SELECT binding,event_key,kind FROM intake_events WHERE object_key='auto_switch' ORDER BY rowid").all(),
    ] : [];
    const signature=createHash('sha256').update(JSON.stringify([schema,rows,cutoff,pending,intake,savedImage,...trials])).digest('hex');
    return {busy,schema,tasks:rows.length,signature,savedImage};
  } finally {db.close();chat.close();}
}

async function snapshot(root,expected) {
  const receipt=root+'/receipt.json';
  if (existsSync(receipt)) {
    const prior=JSON.parse(readFileSync(receipt,'utf8'));
    if (prior.signature!==expected || prior.drill!==true) throw Error('backup receipt mismatch');
    return;
  }
  const verify = data => {
    if (data.signature!==expected || Object.values(data.busy).some(Boolean)) throw Error('work changed or busy');
  };
  const before=state();
  verify(before);
  mkdirSync(root,{recursive:true,mode:0o700});
  const dir=mkdtempSync(root+'/pair-');
  const file='starmate-'+new Date().toISOString().slice(0,10)+'.sqlite';
  const {snapshotDatabases}=await import('./apps/rd-server/src/backup.ts');
  const db=new DatabaseSync('/data/starmate.sqlite',{readOnly:true});
  let manifest;
  try {manifest=snapshotDatabases({raw:db},'/data',dir,file);} finally {db.close();}
  if (manifest.format!=='pair-v2'||manifest.integrity!=='ok'||manifest.chat.integrity!=='ok') throw Error('backup failed');
  verify(state(dir+'/'+manifest.file,dir+'/'+manifest.chat.file));
  const drill=JSON.parse(execFileSync('node',['--disable-warning=ExperimentalWarning','--import','tsx',
    'apps/rd-server/scripts/backup-drill.ts','--dir',dir,'--file',file],{encoding:'utf8',stdio:['ignore','pipe','ignore']}));
  if (!drill.ok || drill.chatIntegrity!=='ok' || drill.integrity!=='ok'||drill.counts.tasks!==before.tasks) throw Error('restore drill failed');
  verify(state());
  writeFileSync(dir+'/receipt.json',JSON.stringify({dir,file,createdAt:manifest.createdAt,drill:true,signature:expected}),
    {flag:'wx',mode:0o600});
  renameSync(dir+'/receipt.json',receipt);
}

if (process.argv[1]==='status') {
  const {STARMATE_P1_PUBLIC_ORIGIN:origin,STARMATE_P1_WRITABLE_IMAGE:mode,STARMATE_RUNTIME:runtime}=process.env;
  const pod = ['API_URL','SANDBOX_IMAGE','SANDBOX_NAMESPACE','SANDBOX_SERVICE_ACCOUNT','SANDBOX_NODE_SELECTOR']
    .every(name=>!!process.env['STARMATE_K8S_'+name]) && !!(process.env.STARMATE_K8S_TOKEN_FILE || process.env.STARMATE_K8S_TOKEN);
  process.stdout.write(JSON.stringify({...state(),origin,mode,runtime,pod,
    registered:!!process.env.STARMATE_INTAKE_FILE,ezone:process.env.STARMATE_EZONE_ORIGIN}));
} else if (process.argv[1]==='snapshot' && /^\/data\/backups\/galaxy-[a-f0-9]{12}-g\d+$/.test(process.argv[2])) {
  await snapshot(process.argv[2],process.argv[3]);
  process.stdout.write('pair backup verified\n');
} else { throw Error('invalid snapshot invocation'); }
