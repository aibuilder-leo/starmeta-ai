// Run only on an idle, authorized Linux/amd64 workbench with a real Pod provider.
import {tmpdir} from 'node:os';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,mkdirSync,openSync,closeSync,writeFileSync,statSync,copyFileSync,truncateSync} from 'node:fs';
import assert from 'node:assert/strict';
import {podSandboxFromEnv,MAX_BUNDLE_BYTES} from '/app/apps/rd-server/src/providers/pod-sandbox.ts';
import {SANDBOX_LIMITS} from '/app/apps/rd-server/src/providers/sandbox.ts';
import {exportBundle,bundleDigest} from '/app/apps/rd-server/src/runners/bundle.ts';
import {gitOk} from '/app/apps/rd-server/src/git.ts';
const from=Date.now();
const log=(stage,properties={})=> process.stdout.write(JSON.stringify({stage,sec:Math.floor((Date.now()-from)/1000),...properties,rssMiB:Math.ceil(process.memoryUsage().rss/1048576)})+'\n');
const data=mkdtempSync(tmpdir()+'/galaxy-probe-');
const taskId='tsk_'+randomUUID();
try {
  const repo=data+'/source';
  mkdirSync(repo);
  const provider=podSandboxFromEnv();
  assert(provider?.health().available);
  const git=(...args)=>gitOk(repo,args,data);
  git('init','-q');
  const fd=openSync(repo+'/sample.dat','wx');
  for(let n=0;n<199;n++)writeFileSync(fd,randomBytes(1024*1024));
  // Allow room for the Git object header and compression overhead of random content.
  writeFileSync(fd,randomBytes(984235));closeSync(fd);
  git('add','sample.dat');
  git('-c','user.name=Validation','-c','user.email=probe@example.invalid','commit','-qm','large bundle');
  const base=git('rev-parse','HEAD');
  const bundle=exportBundle(repo,data,data,base,base);
  const remaining=MAX_BUNDLE_BYTES-statSync(bundle.path).size;
  log('margin',{remaining});
  // When possible, use a longer, valid Git ref to hit the exact limit without editing the pack.
  if (remaining>0 && remaining<200) {
   const ref='refs/starmate/export/'+'1'.repeat(36+remaining);
   git('update-ref',ref,base);
   git('bundle','create',data+'/limit.bundle',ref);
   git('update-ref','-d',ref,base);
   bundle.path=data+'/limit.bundle';bundle.digest=bundleDigest(bundle.path);
  }
  const size=statSync(bundle.path).size;
  assert.ok(size>200000000 && size<=MAX_BUNDLE_BYTES && MAX_BUNDLE_BYTES===209715200);
  log('baseline',{size});
  writeFileSync(data+'/overflow','');
  truncateSync(data+'/overflow',MAX_BUNDLE_BYTES+1);
  await assert.rejects(provider.importBundle('never',data+'/overflow','',base,base),/200 MiB/);
  log('overflow correctly blocked');
  let path=bundle.path,digest=bundle.digest;
  for(const purpose of ['work','verify']){
   const {sandboxId,remoteRef}=await provider.acquire({taskId,employeeId:'emp_transfer',purpose,epoch:1,egress:[],limits:SANDBOX_LIMITS});
   try{
    log(purpose+' ready',{remoteRef});
    await provider.importBundle(sandboxId,path,digest,base,base);
    log(purpose+' imported');
    if(purpose==='work'){
     const result=await provider.exportCandidate(sandboxId,base);
     assert.equal(result.headSha,base);digest=result.digest;path=data+'/candidate.bundle';copyFileSync(result.bundlePath,path);
     assert.equal(bundleDigest(path),digest);
     assert.ok(statSync(path).size>200000000);
     log('candidate',{bytes:statSync(path).size});
    }else{
     const checkpoint=await provider.captureVerificationCheckpoint(sandboxId,base);
     assert.equal(await provider.verifyVerificationCheckpoint(sandboxId,checkpoint),true);
     log('verified');
    }
   }finally{const result=await provider.release(sandboxId);log(purpose+' released',result);assert(result.confirmed);}
  }
  log('PASS',{exactBoundary:size===MAX_BUNDLE_BYTES});
} finally {rmSync(data,{recursive:true,force:true});}
