import { expect, it } from 'vitest';
import { IntakeCommand, IntakeIssue, IntakeView } from '../src/rd';

it('reports a claim from the previous installation without accepting migration data from clients', () => {
  expect(IntakeIssue.shape.decision.parse('transferred')).toBe('transferred');
  expect(IntakeCommand.safeParse({ action:'transfer', issue:'42', taskNumber:'T-4' }).success).toBe(false);
  expect(IntakeCommand.safeParse({ action:'sync', priorClaims:[{issue:'42',round:1}] }).success).toBe(false);
});

it('identifies the server-side issue source without exposing or accepting its credentials', () => {
  const view = { projectId:'app',galaxyProject:'1',requirement:'2',assignee:'dev',source:'api',watch:true,
    capturedAt:null,validUntil:null,version:1,rule:null,employees:[],repository:null,canCreateBranch:false,
    lastSync:null,problem:null,items:[],requirements:[] };
  expect(IntakeView.parse(view).source).toBe('api');
  expect(IntakeView.safeParse({...view,credentialFile:'/private'}).success).toBe(false);
  expect(IntakeCommand.safeParse({action:'sync',source:'api'}).success).toBe(false);
});

it('keeps automatic pickup independent of the grant and requires a current switch snapshot', () => {
  const cmd = {action:'set_auto',expectedVersion:1,enabled:false};
  expect(IntakeCommand.safeParse(cmd).success).toBe(false);
  expect(IntakeCommand.parse({...cmd,expectedSwitch:null})).toMatchObject(cmd);
  expect(IntakeCommand.safeParse({...cmd,expectedSwitch:null,enabled:'off'}).success).toBe(false);
  expect(IntakeCommand.safeParse({...cmd,expectedSwitch:null,includeExisting:true}).success).toBe(false);
});
it('limits intake to a versioned rule and explicit branch approval', () => {
  const rule = { mode: 'auto', employeeId: 'reader', dailyLimit: 1, expiresAt: '2030-02-01T02:03:04.000Z' };
  const configure = { action: 'configure', expectedVersion: 0, rule };
  expect(IntakeCommand.parse(configure)).toMatchObject({ action:'configure', includeExisting:false });
  expect(IntakeCommand.parse({...configure,rule:{...rule,dailyLimit:'unlimited'}}))
    .toMatchObject({rule:{dailyLimit:'unlimited'},includeExisting:false});
  for (const dailyLimit of [undefined,null,0,31,'0',''])
    expect(IntakeCommand.safeParse({ ...configure, rule: { ...rule, dailyLimit } }).success).toBe(false);
  const write = { action: 'create_branch', issue: '42', expectedVersion: 2, branch: 'topic' };
  expect(IntakeCommand.safeParse(write).success).toBe(false);
  expect(IntakeCommand.safeParse({ ...write, expectedSha: 'b'.repeat(40) }).success).toBe(true);
  for (const extra of [{ assigned: true }, { branchEligible:true }, { token: 'secret' }, { repository: 'other/repo' }, { caller: 'other' }]) {
    expect(IntakeCommand.safeParse({ action: 'links', text: 'https://example.test', ...extra }).success).toBe(false);
  }
});
it('requires a bounded explicit repair scope without publish or delegation flags', () => {
  const rule = { mode:'auto',employeeId:'dev',dailyLimit:1,expiresAt:'2030-02-01T02:03:04.000Z' };
  const configure = (extra: object) => IntakeCommand.safeParse({action:'configure',expectedVersion:0,rule:{...rule,...extra}});
  expect(configure({}).data).toMatchObject({rule});
  expect(configure({repairPaths:['src/ui/**','tests/form.test.mjs']}).success).toBe(true);
  expect(configure({repairTarget:'ezone-review'}).success).toBe(false);
  expect(configure({repairPaths:['src/**'],repairTarget:'ezone-review'}).success).toBe(true);
  expect(configure({repairPaths:['src/**'],repairTarget:'master'}).success).toBe(false);
  for (const repairPaths of [[],['**'],['*'],['**/src'],['/src'],['../x'],['a/../x'],['.git/config'],['src/*/x'],['a','a']])
    expect(configure({repairPaths}).success).toBe(false);
  for (const extra of [{push:true},{merge:true},{branch:'test'},{publish:true},{memberEmployeeIds:['other']}])
    expect(configure({...extra,repairPaths:['src/**']}).success).toBe(false);
});
