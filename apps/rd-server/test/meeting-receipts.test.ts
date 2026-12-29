import {expect,it} from 'vitest';
import {tempServer,removeTestDir} from './helpers';
import {deliveryReceipt,recordDeliverySignal} from '../src/chat/meeting-receipts';

it('binds merge and release receipts to a subscribed repository, published candidate and exact revision',async()=>{
  const server=tempServer({backgroundTasks:false});
  try{
    await server.ready;
    const store=server.cp.store,db=store.database;
    const taskId='meeting-build',projectId='prj_demo',base='a'.repeat(40),sha='b'.repeat(40),merged='c'.repeat(40);
    const start=new Date().toISOString(),at=new Date(Date.now()+5000).toISOString();
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
      created_at,updated_at,delivery_version) VALUES (?,'W-201','验证','提交','employee',?,'review',?,'trace','{}',?,?,1)`,
      taskId,projectId,taskId,start,start);
    db.run(`INSERT INTO repository_connections(project_id,actor,operation_key,request_digest,source,repository,remote,provider_repo_id,installation_id)
      VALUES(?,'owner','key','digest','github-app','org/work','https://github.com/org/work','11',7)`,projectId);
    const proof=store.insertEvidence({taskId,deliveryVersion:1,planVersionId:'plan',commitSha:sha,baseSha:base,
      tests:[],rangeCheck:'pass',checks:[],replayCmd:'test',passed:true});
    store.putArtifact({taskId,deliveryVersion:1,evidenceId:proof.id,kind:'coding_delivery',path:'patch',sha256:sha,baseSha:base,
      data:{mr:{iid:3,sha,simulated:false}}});
    const receipt=()=>deliveryReceipt(db,projectId,taskId);
    expect(receipt()).toMatchObject({sha,number:3,tests:'unknown',merge:'unknown',releases:[]});
    const repository={id:11,full_name:'org/work'},installation={id:7};
    const pr={repository,installation,action:'closed',pull_request:{merged:true,number:3,merged_at:at,merge_commit_sha:merged,
      head:{sha},base:{ref:store.mustProject(projectId).base_branch}}};
    expect(recordDeliverySignal(db,'pull_request',pr)).toBe(0);
    db.run('INSERT INTO github_source_subscriptions(project_id,enabled,enabled_since,cursor_at) VALUES(?,1,?,?)',projectId,start,start);
    expect(recordDeliverySignal(db,'pull_request',{...pr,installation:{id:8}})).toBe(0);
    const deploy={repository,installation,deployment:{id:9,sha:merged,environment:'staging'},deployment_status:{id:10,created_at:at,state:'success'}};
    expect(recordDeliverySignal(db,'deployment_status',deploy)).toBe(1);
    expect(receipt()?.releases).toEqual([]);
    expect(recordDeliverySignal(db,'pull_request',pr)).toBe(1);
    expect(recordDeliverySignal(db,'deployment_status',deploy)).toBe(0);
    expect(receipt()).toMatchObject({merge:'merged',releases:[{environment:'staging',state:'success'}]});
    db.run('UPDATE tasks SET delivery_version=2 WHERE id=?',taskId);
    expect(receipt()).toBeUndefined();
  }finally{await server.release();removeTestDir(server.dir);}
});
