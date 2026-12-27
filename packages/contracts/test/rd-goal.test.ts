import { describe, expect, it } from 'vitest';
import { DelegatedGoal, DiscoveryView, GoalBrief, GoalCommand, GoalHistoryQuery, GoalMetric, GoalPlan, GoalSnapshot, GoalWork, IntakeRule, goalMetricMet } from '../src/rd';

const id = '019416af-1111-4111-8111-123456789000';
const brief = { projectId:'project',employeeId:'employee',objective:'本周修复重复导入',criterion:'第二次导入新增 0 行',
  mode:'delivery',report:'daily',dueAt:null };
const step = { kind:'code',title:'修复',instruction:'修改并复验',check:'回归通过' };
it('accepts an explicit Beijing report time and weekday without changing old schedules',()=>{
  expect(GoalBrief.parse(brief)).toEqual(brief);
  expect(GoalBrief.parse({...brief,report:'weekly',reportWeekday:0,reportTime:'00:05'}).reportWeekday).toBe(0);
  for(const timing of [{report:'daily',reportWeekday:1},{report:'weekly',reportWeekday:7},
    {report:'changes',reportTime:'17:00'},{reportTime:'24:00'},{reportTime:'08:60'}])
    expect(GoalBrief.safeParse({...brief,...timing}).success).toBe(false);
});
const plan = { title:'交付',approach:'复现后修复',steps:[step],planner:'model',lessons:[] };
const work = { ref:'1',title:'修复',kind:'code',state:'verified',taskId:'task',delivery:1,commit:'b'.repeat(40),
  evidenceId:'e1',tests:1,accepted:true,reason:'平台核验通过' };
const goal = { id,brief,plan,version:1,revision:1,employee:'小林',employeeRevision:'rev',project:'项目',
  state:'ready',simulated:false,createdAt:'2026-12-26T00:00:00Z',confirmedAt:'2026-12-26T01:00:00Z',checkedAt:null,
  nextAt:null,message:'请核对结果',unread:true,work:[work],events:[],measurement:null,review:null };

describe('目标委托契约', () => {
  it('keeps a private lesson distinct from an approved check and requires current test evidence',()=>{
    const recheck={source:id,learnedAt:goal.createdAt,previous:'检查空值',check:'空渠道不产生重复订单'};
    const linked={...plan,recheck,lessons:['上次未检查渠道缺失']};
    const proof={...work,recheckCommands:['same-file']};
    expect(GoalPlan.safeParse({...plan,recheck}).success).toBe(false);
    expect(DelegatedGoal.safeParse({...goal,plan:linked,work:[proof]}).success).toBe(true);
    expect(DelegatedGoal.safeParse({...goal,work:[proof]}).success).toBe(false);
    expect(GoalWork.safeParse({...proof,state:'simulated'}).success).toBe(false);
    expect(GoalCommand.safeParse({action:'revise',id,expectedVersion:1,steps:plan.steps,recheck:'x'.repeat(201)}).success).toBe(false);
  });
  it('does not promote a hidden report or allow a stale report to receive decisions',()=>{
    const view={version:1,phase:'completed',projects:[],focus:'',cadence:'once',team:[],
      nextCheckAt:null,lastCheckedAt:null,issue:null,reports:[]};
    expect(DiscoveryView.safeParse(view).success).toBe(true);
    expect(DiscoveryView.parse({...view,actionableReportId:null}).actionableReportId).toBeNull();
    expect(DiscoveryView.safeParse({...view,actionableReportId:id}).success).toBe(false);
  });
  it('retains an earlier review while waiting for work sandbox release without marking it achieved',()=>{
    const item={...work,issue:'33',round:1,state:'releasing'};
    const pending={...goal,state:'rechecking',work:[item],brief:{...brief,mode:'galaxy',
      galaxy:{requirement:'12',grantVersion:1,priorities:['P1']}},plan:{...plan,planner:'rules',steps:[]},
      grant:{assignee:'dev',goalOnly:true,expiresAt:'2027-01-01T00:00:00Z',repairPaths:['src/**'],submitReview:false},
      review:{at:goal.createdAt,summary:'此前已通过',lesson:'核对候选',evidence:['e1'],learnedAt:goal.createdAt}};
    expect(DelegatedGoal.parse(pending).review?.evidence).toEqual(['e1']);
    const delayed={...pending,work:[{...item,state:'refreshing',accepted:false}]};
    expect(DelegatedGoal.parse(delayed).state).toBe('rechecking');
    expect(DelegatedGoal.safeParse({...delayed,state:'achieved'}).success).toBe(false);
    expect(GoalWork.safeParse({...work,state:'refreshing'}).success).toBe(false);
    expect(GoalWork.safeParse({...item,state:'refreshing',evidenceId:undefined}).success).toBe(false);
    for(const change of [{state:'achieved'},{state:'ready'},{simulated:true},{work:[{...item,state:'verified'}]},
      {work:[{...item,accepted:false}]},{work:[{...item,commit:undefined}]},{work:[{...item,evidenceId:'other'}]}])
      expect(DelegatedGoal.safeParse({...pending,...change}).success).toBe(false);
  });
  it('pins a historical view to one exact version without permitting writes',()=>{
    expect(GoalHistoryQuery.parse({id,version:'12'})).toEqual({id,version:12});
    for (const v of ['0','2.5','-1',1,'01','1e4']) expect(GoalHistoryQuery.safeParse({id,version:v}).success).toBe(false);
    expect(GoalSnapshot.parse({goal,at:goal.createdAt}).goal.version).toBe(1);
    expect(GoalCommand.safeParse({action:'restore',id,expectedVersion:3,version:1}).success).toBe(false);
  });
  it('only accepts a brief or a versioned decision, never caller supplied evidence/authority', () => {
    expect(GoalCommand.parse({action:'draft',requestId:id,brief}).action).toBe('draft');
    expect(GoalCommand.safeParse({action:'confirm',id,expectedVersion:1,employee:'another'}).success).toBe(false);
    expect(GoalCommand.safeParse({action:'accept',id,expectedVersion:0}).success).toBe(false);
    expect(GoalCommand.safeParse({action:'measure',id,expectedVersion:1,value:0,source:'   '}).success).toBe(false);
    expect(GoalCommand.safeParse({action:'learn',id,expectedVersion:2,lesson:'   '}).success).toBe(false);
    expect(GoalCommand.safeParse({action:'learn',id,expectedVersion:2,lesson:'覆盖同文件第二次上传'}).success).toBe(true);
    expect(GoalCommand.safeParse({action:'learn',id,expectedVersion:2,evidence:['e']}).success).toBe(false);
    expect(GoalBrief.safeParse({...brief,origin:{kind:'discovery',reportId:id,ideaId:id,adopt:true}}).success).toBe(false);
    expect(GoalPlan.safeParse({...plan,steps:[step,step]}).success).toBe(false);
    expect(DelegatedGoal.safeParse({...goal,brief:{...brief,mode:'analysis'}}).success).toBe(false);
  });
  it('scopes Galaxy to a requirement, eligible priorities and a versioned repair grant', () => {
    const galaxy={ requirement:'12',grantVersion:1,priorities:['P0','P1'] };
    expect(GoalBrief.safeParse({...brief,mode:'galaxy',galaxy}).success).toBe(true);
    for (const priorities of [[],['P2'],['P1','P1']])
      expect(GoalBrief.safeParse({...brief,mode:'galaxy',galaxy:{...galaxy,priorities}}).success).toBe(false);
    expect(GoalBrief.safeParse({...brief,galaxy}).success).toBe(false);
    const rule={mode:'auto',employeeId:'e',dailyLimit:5,expiresAt:'2027-01-01T00:00:00Z',goalOnly:true};
    expect(IntakeRule.safeParse(rule).success).toBe(false);
    expect(IntakeRule.safeParse({...rule,repairPaths:['app/**']}).success).toBe(true);
    expect(IntakeRule.safeParse({...rule,repairPaths:['app/**'],mode:'confirm'}).success).toBe(false);
  });
  it('requires each ordinary milestone to be accepted, allowing test-ready fixes only with an issue and round', () => {
    const pending={...work,accepted:false};
    expect(DelegatedGoal.safeParse({...goal,work:[pending]}).success).toBe(false);
    expect(DelegatedGoal.safeParse({...goal,work:[{...work,accepted:undefined}]}).success).toBe(false);
    const twoSteps={...plan,steps:[{...step,kind:'analysis'},step]};
    expect(DelegatedGoal.safeParse({...goal,plan:twoSteps}).success).toBe(false);
    const batch={...goal,brief:{...brief,mode:'galaxy',galaxy:{requirement:'12',grantVersion:1,priorities:['P1']}},
      plan:{...plan,planner:'rules',steps:[]},grant:{assignee:'dev',goalOnly:true,expiresAt:'2027-01-01T00:00:00Z',
        repairPaths:['src/**'],submitReview:false}};
    expect(DelegatedGoal.safeParse({...batch,work:[pending]}).success).toBe(false);
    expect(DelegatedGoal.safeParse({...batch,work:[{...pending,issue:'123',round:2}]}).success).toBe(true);
  });
  it('requires real version-bound evidence and independently checks the metric', () => {
    expect(DelegatedGoal.parse(goal).state).toBe('ready');
    for (const missing of ['commit','tests','delivery','taskId','evidenceId'])
      expect(GoalWork.safeParse({...work,[missing]:undefined}).success).toBe(false);
    for (const override of [{simulated:true},{work:[]},{work:[{...work,state:'simulated'}]},{state:'achieved'}])
      expect(DelegatedGoal.safeParse({...goal,...override}).success).toBe(false);
    const metric=GoalMetric.parse({label:'客诉',unit:'次',baseline:4,target:2,direction:'lte'});
    expect(goalMetricMet(metric,2)).toBe(true);
    expect(goalMetricMet(metric,3)).toBe(false);
    const measured={...goal,brief:{...brief,metric}};
    expect(DelegatedGoal.safeParse(measured).success).toBe(false);
    expect(DelegatedGoal.safeParse({...measured,measurement:{value:2,source:'用户回访',at:goal.createdAt}}).success).toBe(true);
  });
});
