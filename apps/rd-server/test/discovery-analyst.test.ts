import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runDiscovery } from '../src/discovery/analyst';
import { prepareMaterials } from '../src/discovery/materials';

const rejected = { title:'按下载量推算用户数', hypothesis:'下载量可以换算为活跃用户。', evidence:['S1','S3'] };
const retained = { title:'复核离线更新', hypothesis:'把离线重试加入验收清单。', evidence:['S2','S4'] };
const reject = { candidate:'C1', keep:false, reason:'重复安装也会计数。' };
const keep = { candidate:'C2', keep:true, reason:'只有一次失败，尚不能推断发生频率。' };
const idea = {
  candidate:'C2', title:retained.title, kind:'opportunity', horizon:'next', priority:'medium',
  observation:'断网后更新失败。', impact:'用户需要手动重试。', proposal:'先验证恢复联网后的行为。',
  experiment:'在下载中断后恢复网络。', measure:'记录是否恢复下载。', evidence:retained.evidence,
};
const publish = (ideas:unknown[]) => ({summary:ideas.length ? '优先复核离线更新。' : '暂无足够证据。', ideas});

type Request = { files?:unknown[]; signals:string[][]; candidates?:{candidate:string}[] };
const reply = (value:unknown) => vi.fn<(input:Request)=>unknown>().mockReturnValue(value);

// Keep the real materials, DSH team and report validation. Replace only the two external transports.
async function scenario() {
  const signal = new AbortController().signal;
  const material = await prepareMaterials([
    {id:'a', name:'项目甲', records:[{kind:'task', title:'下载统计', ref:'A1', detail:'需要了解更新采用情况。'}]},
    {id:'b', name:'项目乙', records:[{kind:'review', title:'离线验收', ref:'B1', detail:'断网后更新失败。'}]},
  ], signal);
  const plan = reply({assignments:['product','engineering','research'].map(role=>({role,question:'更新体验如何验证？'})), topics:['desktop','evaluation'], selections:[]});
  const draft = reply({candidates:[rejected,retained]});
  const critic = reply({checks:[reject,keep]});
  const lead = reply(publish([idea]));
  const instructions:string[]=[];
  const requests: {system:string;input:Request}[]=[];
  const execute = () => runDiscovery({
    runId:randomUUID(), trigger:'manual', focus:'', previous:[], material, signal, active:()=>true,
    persist:vi.fn(), update:vi.fn(),
    research:async () => ({
      signals:[
        {kind:'market', projectId:null, title:'下载量', ref:'市场统计', detail:'含重复安装。'},
        {kind:'technology', projectId:null, title:'更新流程', ref:'技术文档', detail:'支持恢复下载。'},
      ],
      gaps:['尚无连续一周的统计。'],
    }),
    rounds:{ simulated:false, async run(_purpose,system,text) {
      const input:Request = JSON.parse(text);
      requests.push({system,input});
      if (input.files) {
        const value = plan(input);
        return typeof value==='string' ? value : JSON.stringify(value);
      }
      if (input.candidates) {
        if (!system.includes('"checks"')) instructions.push(system);
        return JSON.stringify(system.includes('"checks"') ? critic(input) : lead(input));
      }
      // The research worker alone has access to public signals. Never rely on parallel call order.
      if (input.signals.some(s=>s[1]==='外部')) return JSON.stringify(draft(input));
      return JSON.stringify({candidates:[]});
    } },
  });
  return {execute,plan,draft,critic,lead,instructions,requests};
}

beforeEach(() => { vi.stubEnv('STARMATE_LOG_LEVEL','silent'); });
afterEach(() => { vi.unstubAllEnvs(); });

it('corrects mixed citations using only the retained candidate identifiers, never the model text',async()=>{
  const {execute,lead,instructions}=await scenario();
  lead.mockReturnValueOnce(publish([{...idea,evidence:['S1','S4'],observation:'上一次回答的外部文本'}]));
  const report=await execute();
  expect(instructions).toHaveLength(2);
  expect(instructions[1]).toContain('C2 → S2, S4');
  expect(instructions[1]).not.toContain('C1 →');
  expect(instructions[1]).not.toContain('上一次回答的外部文本');
  expect(report.ideas[0]?.evidence).toEqual(['S2','S4']);
});

it('withholds rejected candidates from synthesis, retries an attempted resurrection and binds the actual counterpoint', async () => {
  const {execute,critic,lead} = await scenario();
  critic.mockReturnValueOnce({checks:[keep,keep]});
  lead.mockReturnValueOnce(publish([{...idea,candidate:'C1',title:rejected.title,evidence:rejected.evidence}]));
  const report = await execute();
  expect(critic).toHaveBeenCalledTimes(2);
  expect(lead).toHaveBeenCalledTimes(2);
  for (const [input] of lead.mock.calls) {
    expect(input.candidates?.map(c=>c.candidate)).toEqual(['C2']);
    expect(input.signals.map(s=>s[0])).toEqual(retained.evidence);
  }
  expect(report.ideas).toMatchObject([{title:retained.title, evidence:retained.evidence, counterpoint:keep.reason, decision:null}]);
  expect(report.gaps).toContain('尚无连续一周的统计。');
  expect(report.team.filter(s=>s.state==='done')).toHaveLength(6);
});

it.each([
  ['one reference',['S1']],
  ['duplicate references',['S1','S1']],
  ['unknown reference',['S1','S99']],
  ['external evidence only',['S3','S4']],
  ['research without any public corroboration',['S1','S2']],
] as const)('stops after one correction for %s without asking the critic or lead', async (_label,evidence) => {
  const {execute,draft,critic,lead} = await scenario();
  draft.mockReturnValue({candidates:[{...retained,evidence}]});
  await expect(execute()).rejects.toThrow(/research/);
  expect(draft).toHaveBeenCalledTimes(2);
  expect(critic).not.toHaveBeenCalled();
  expect(lead).not.toHaveBeenCalled();
});

it('requires exactly one independent verdict for every candidate before synthesis', async () => {
  const {execute,critic,lead} = await scenario();
  critic.mockReturnValue({checks:[keep]});
  await expect(execute()).rejects.toThrow(/critic/);
  expect(critic).toHaveBeenCalledTimes(2);
  expect(lead).not.toHaveBeenCalled();
});

it.each([
  ['rejected ID',[{...idea,candidate:'C1',title:rejected.title,evidence:rejected.evidence}]],
  ['rejected references under a retained ID',[{...idea,evidence:rejected.evidence}]],
  ['same candidate twice',[idea,idea]],
] as const)('never produces a report when the lead insists on %s', async (_label,ideas) => {
  const {execute,lead} = await scenario();
  lead.mockReturnValue(publish([...ideas]));
  await expect(execute()).rejects.toThrow(/lead/);
  expect(lead).toHaveBeenCalledTimes(2);
});

it.each([false,true])('allows an empty report when no candidate survives (has drafts %s)', async hasDrafts => {
  const {execute,draft,critic,lead} = await scenario();
  draft.mockReturnValue({candidates:hasDrafts ? [rejected] : []});
  critic.mockReturnValue({checks:hasDrafts ? [reject] : []});
  lead.mockReturnValue(publish([]));
  const report = await execute();
  expect(report.ideas).toEqual([]);
  expect(report.team.every(s=>s.state==='done')).toBe(true);
});

it('shares a single correction budget between malformed JSON and a selection outside the file inventory', async () => {
  const {execute,plan,draft} = await scenario();
  plan.mockReturnValueOnce('{').mockReturnValueOnce({
    assignments:['product','engineering','research'].map(role=>({role,question:'定位更新失败。'})), topics:['desktop','evaluation'],
    selections:[{file:'P1:F99',terms:['retry']}],
  });
  await expect(execute()).rejects.toThrow(/plan/);
  expect(plan).toHaveBeenCalledTimes(2);
  expect(draft).not.toHaveBeenCalled();
});

it('lets the lead choose one internal perspective without invoking research or inspecting files',async()=>{
  const {execute,plan,critic,lead,requests}=await scenario();
  plan.mockReturnValue({assignments:[{role:'product',question:'谁在等待验收？'}],topics:[],selections:[]});
  critic.mockReturnValue({checks:[]});
  lead.mockReturnValue(publish([]));
  const report=await execute();
  expect(report.team.map(s=>s.id)).toEqual(['plan','product','critic','lead']);
  expect(requests).toHaveLength(4);
  expect(requests[1]?.input).toMatchObject({questions:['谁在等待验收？']});
  expect(report.gaps).not.toContain('尚无连续一周的统计。');
  expect(report.signals.every(s=>s.projectId!==null)).toBe(true);
});

it.each([['unknown'],['engineering','engineering'],['lead'],[]])('rejects unsupported or repeated assignments %s before starting workers',async(...roles)=>{
  const {execute,plan,requests}=await scenario();
  plan.mockReturnValue({assignments:roles.map(role=>({role,question:'有什么问题？'})),topics:[],selections:[]});
  await expect(execute()).rejects.toThrow(/plan/);
  expect(requests).toHaveLength(2);
});
