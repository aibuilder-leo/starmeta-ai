import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { DeliveryBaseline } from '@starmeta-ai/contracts/rd/browser';
import type { FailureRetrospectiveView } from '@starmeta-ai/contracts/rd';
import { checkWorkspaceAccess } from './shell-accessibility';

const baseSha = 'a'.repeat(40);
function candidate(version: number, passed: number, accepted = false) {
  const commitSha = String(version).repeat(40);
  return {
    version, baseSha, kind: 'coding', status: accepted ? 'accepted' : 'rejected',
    submittedAt: '2026-01-01T01:00:00Z',
    reworkComment: accepted ? null : '保留原断言，再核对部分退款。第 ' + version + ' 版的审阅记录。',
    evidence: {
      id: 'proof-' + version, deliveryVersion: version, baseSha, commitSha, passed: true,
      tests: [{ commandId:'regression', cmd:'node test.mjs', status:'pass', exitCode:0, passed }],
      checks: [{text:'保留原有行为',result:'pass'},{text:'金额无误',result:'unverified'}],
    },
    codingArtifacts: {
      baseSha, commitSha, status:'available', filesTruncated:false,
      totals: { files:1, additions:version, deletions:0, binaryFiles:0 },
      files:[{path:'test.mjs',additions:version,deletions:0,binary:false}],
      patch:{status:'available', truncated:false, redacted:false,
        text:'diff --git a/test.mjs b/test.mjs\n--- a/test.mjs\n+++ b/test.mjs\n@@ -1 +1,2 @@\n keep\n+check'+version+'\n'},
    },
  };
}

type Version = ReturnType<typeof candidate>;
type PlaybackOptions = { replies?:unknown; reports?:boolean; show?:boolean; learning?:boolean; reworking?:boolean; unavailable?:boolean; baseline?:DeliveryBaseline; knowledge?:unknown; failureRetrospectives?:FailureRetrospectiveView[] };
async function playback(page:Page, deliveries:Version[], options:PlaybackOptions = {}) {
  const writes: string[] = [];
  await page.route('**/rd-api/api/**', route => {
    const request = route.request();
    if (request.method() !== 'GET') writes.push(request.method());
    const path = new URL(request.url()).pathname.split('/').at(-1);
    if (path === 'overview') return route.fulfill({json:{
      projects:[{id:'p1',name:'清分服务'}],employees:[{id:'e1',name:'阿程',color:'#0071E3',state:'ready',projectIds:['p1']}],
      active:[],recent:[],inbox:[],triggers:[],runtime:{id:'dsh',simulated:true},
    }});
    if (path === 'chats') return route.fulfill({json:{chats:[]}});
    if (path === 'tsk_story' && options.unavailable) return route.fulfill({status:404,json:{}});
    if (path === 'tsk_story' && options.reports) return route.fulfill({json:{
      task:{id:'tsk_story',publicNumber:'T-10',projectId:'p1',title:'梳理结算规则',workKind:'analysis',state:'done',deliveryVersion:1},
      deliveries:['结算方案修订稿','结算方案初稿'].map((text,i)=>({
        kind:'report', version:1, status:'accepted', reportHash:'id-'+i, baseSha, report:{
          conclusion:text,recommendation:'完善回归测试', confidence:'medium', unreadSystems:['log'],notRuledOut:['未核实历史订单'],
          claims:[{status:'confirmed', text:i?'初稿按流水号汇总':'修订后按订单号汇总',
            evidence:[{type:'code',path:'src/settle.ts',startLine:4,endLine:6,sha:baseSha}]}],
        },
      })),
      session:{sandboxes:[],gates:[],taskCard:{stage:'design',continuedIn:{taskId:'next',publicNumber:'T-11'}}},timeline:[],
    }});
    if (path === 'tsk_story') return route.fulfill({json:{
      task:{id:'tsk_story',publicNumber:'T-10',projectId:'p1',projectName:'清分服务',title:'核准部分退款的归属',employeeId:'e1',
        workKind:'code',state:options.failureRetrospectives?'failed':options.reworking?'running':'done',deliveryVersion:options.failureRetrospectives?0:3,baseline:options.baseline,createdAt:'2026-01-01T00:00:00Z'},
      plan:{ id:'plan-3',replySummary:options.replies, stages:[{name:'核对订单来源'},{name:'验证退款归属'}], acceptance:['保留原有行为','金额无误'], allowedPaths:[], forbidden:[] },
      mr:options.failureRetrospectives?null:{iid:99, sha:'1'.repeat(40), simulated:false, url:'https://example.invalid/pull/99'},
      session:{sandboxes:[],gates:[],knowledge:options.knowledge, failureRetrospectives:options.failureRetrospectives, ...options.learning && {
        memories:[{id:'known',scope:'project',revision:1,text:'请勿显示项目记忆正文'}],
        proposedMemories:[{id:'suggestion',scope:'employee',text:'请勿显示待确认建议',version:1}],
        memoryTrails:[
          {memoryId:'known', revision:1, source:{taskId:'older',publicNumber:'T-8'}, recent:[]},
          {memoryId:'new', revision:1, source:{taskId:'tsk_story',publicNumber:'T-10'}, recent:[{taskId:'next',publicNumber:'T-11'}]},
        ],
      }},
      deliveries,timeline:[],evidence:deliveries.find(d=>d.version===3)?.evidence ?? deliveries[0]?.evidence,
    }});
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/brief/tsk_story?shell=3' + (options.show ? '&source=history&show=1' : ''));
  if (options.show) return writes;
  await page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'交付成果'}).click();
  return writes;
}

test('最终执行失败且没有交付时，展示失败复盘、证据与候选经验状态', async ({page})=>{
  const review: FailureRetrospectiveView = { runId:'failed-run',occurredAt:'2026-01-01T01:00:00Z',reasonCode:'verification_failed',state:'succeeded',skipReason:null,
    analysis:{category:'execution_strategy',symptom:'重复断言失败',possibleCause:'应先检查测试契约',confidence:0.85,evidence:['test:123:0'],hypothesis:'尚未验证的新实现'},
    facts:[{ref:'test:123:0',text:'AssertionError: expected 1 actual 2',failed:true}],proposedCount:1 };
  const writes=await playback(page,[],{failureRetrospectives:[review,{...review,runId:'timeout-run',state:'skipped',skipReason:'insufficient_failure_evidence',analysis:null,facts:[],proposedCount:0}]});
  await page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'经验沉淀'}).click();
  await expect(page.getByRole('heading',{name:'失败复盘'})).toBeVisible();
  await expect(page.getByText('已生成 1 条经验建议')).toBeVisible();
  await expect(page.getByText('缺少可归因的研发失败证据，不生成经验')).toBeVisible();
  await expect(page.getByText('待验证假设（不是已掌握的经验）：尚未验证的新实现')).toBeVisible();
  await page.getByText('查看引用证据（1）').click();
  await expect(page.getByText('AssertionError: expected 1 actual 2')).toBeVisible();
  expect(writes).toEqual([]);
});

test('外部知识库未配置时，任务详情和工作回放仍展示本项目纪要片段并安全回链', async ({ page }) => {
  const noteId = '255a6e02-a7b5-4628-91b5-1d68d737e441';
  const hit = { knowledgeBaseId: 'project-meetings', documentId: noteId, chunkId: 'decisions-0', title: '清分评审会',
    locator: '决定 1', text: '部分退款按订单号分摊', sourceUri: 'https://example.invalid/other' };
  const knowledge = { status: 'not_configured', provider: null, hits: [],
    meetings: { queryHash: 'a'.repeat(64), hits: [hit, { ...hit, documentId: 'bad&noteId=other', title: '无效的来源' }] } };
  const writes = await playback(page, [candidate(3, 1, true)], { knowledge });
  const href = '#/v3/meetings/p1?shell=3&noteId=' + noteId;
  await page.getByRole('navigation', { name: '工作阶段' }).getByRole('button', { name: '任务简报' }).click();
  await expect(page.getByText(hit.text)).toBeVisible();
  await expect(page.getByRole('link', { name: '清分评审会 · 决定 1' })).toHaveAttribute('href', href);
  await expect(page.getByText('无效的来源', { exact: false })).toHaveCount(0);
  await page.goto('/#/v3/g/tsk_story?shell=3');
  const detail = page.getByRole('region', { name: '任务详情' });
  await detail.getByText('开工时检索到的项目纪要', { exact: false }).click();
  await expect(detail.getByText(hit.text)).toBeVisible();
  await expect(detail.getByRole('link', { name: '清分评审会 · 决定 1' })).toHaveAttribute('href', href);
  expect(writes).toEqual([]);
});

test('下载选中版本的原始补丁，保留中文、缩进和末尾换行', async ({page}) => {
  const latest = candidate(3,1,true), prior = candidate(2,1);
  prior.codingArtifacts.patch.text = prior.codingArtifacts.patch.text.replace('+check2','+  // 核对历史版本');
  const writes = await playback(page,[latest, prior]);
  for (const item of [latest, prior]) {
    if (item === prior) {
      await page.setViewportSize({width:360,height:780});
      await page.getByRole('button',{name:'v2 · 已退回'}).click();
    }
    const name = `T-10-v${item.version}.patch`;
    const download = page.waitForEvent('download');
    await page.getByRole('button',{name:'下载补丁'}).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(name);
    expect(await readFile(await file.path(),'utf8')).toBe(item.codingArtifacts.patch.text);
    const help = page.getByText('如何在本地应用补丁');
    await expect(help).toHaveCount(1);
    await help.click();
    await expect(page.getByText('git apply --check '+name)).toBeVisible();
    await expect(page.getByText(baseSha.slice(0,12),{exact:true})).toBeVisible();
  }
  expect(writes).toEqual([]);
});

test('不导出截断、脱敏、二进制或错版的差异，无改动时隐藏下载入口', async ({page}) => {
  const items = Array.from({length:7},(_,i)=>candidate(i+1,1));
  const [cut,hidden,binary,mismatch,list,missing,empty] = items.map(item=>item.codingArtifacts);
  cut!.patch.truncated = true;
  hidden!.patch.redacted = true;
  binary!.totals.binaryFiles = 1;
  binary!.files[0]!.binary = true;
  mismatch!.commitSha = 'b'.repeat(40);
  list!.filesTruncated = true;
  missing!.patch.status = 'unavailable';
  missing!.patch.text = '';
  empty!.files = [];
  empty!.totals.files = 0;
  empty!.patch.text = '';
  const writes = await playback(page,items);
  const button = page.getByRole('button',{name:'下载补丁'});
  for (const [index, reason] of ['截断','脱敏','二进制','不一致','截断','没有可用的补丁文本'].entries()) {
    await page.getByRole('button',{name:'v'+(index+1)+' · 已退回'}).click();
    await expect(button).toBeDisabled();
    await expect(page.getByText(/无法下载补丁/)).toContainText(reason);
  }
  await page.getByRole('button',{name:'v7 · 已退回'}).click();
  await expect(button).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('从选中的已验收交付生成任务卡，明确传入交付证据', async ({page}) => {
  const baseline = { taskId:'tsk_prev', taskNumber:'T-9', deliveryVersion:1, evidenceId:'proof-first', commitSha:'b'.repeat(40) };
  const prior = { ...candidate(2, 1, true), continuationEvidenceId: 'proof-2' };
  prior.baseSha = prior.evidence.baseSha = prior.codingArtifacts.baseSha = baseline.commitSha;
  const writes = await playback(page, [candidate(3, 1), prior], { baseline });
  let sent: unknown;
  await page.route('**/rd-api/api/chats', route => route.request().method() === 'POST'
    ? route.fulfill({json:{id:'ch_next',projectId:'p1'}}) : route.fallback());
  await page.route('**/rd-api/api/chats/ch_next/task-card', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent = route.request().postDataJSON();
    return route.fulfill({status:202,json:{}});
  });
  const button = page.getByRole('button',{name:'基于此版本继续开发'});
  await expect(button).toHaveCount(0);
  await page.getByRole('button',{name:/^v2 · /}).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button',{name:'下载补丁'}).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('T-10-v2.patch');
  expect(await readFile(await file.path(),'utf8')).toBe(prior.codingArtifacts.patch.text);
  await page.getByText('如何在本地应用补丁').click();
  await expect(page.getByText('此补丁接在 T-9 · v1 上。请先让本地代码包含该版改动。')).toBeVisible();
  await expect(page.getByText(baseline.commitSha.slice(0,12), {exact:true})).toBeVisible();
  await button.click();
  await expect(page.getByText('开发基线 · T-10 · v2')).toBeVisible();
  await page.getByLabel('下一步要开发什么').fill('保留原有结算逻辑，添加第二个模块');
  await page.getByRole('button',{name:'生成任务卡'}).click();
  await expect(page).toHaveURL(/chat\/ch_next/);
  expect(sent).toMatchObject({text:'保留原有结算逻辑，添加第二个模块',
    baseline:{taskId:'tsk_story',deliveryVersion:2,evidenceId:'proof-2'}});
  expect(writes).toEqual([]);
});

test('回放、命令明细、版本对照和小结只把退出码标为命令结果', async ({page}) => {
  const latest = candidate(3,1,true), prior = candidate(2,1);
  Object.assign(latest.evidence.tests[0]!, { cmd:'node --test', resultFormat:'exit_code', failed:0,
    log:{status:'available',text:'TAP version 13\n# tests 9\n# pass 9\n# fail 0'} });
  Object.assign(prior.evidence.tests[0]!, { resultFormat:'starmate', failed:0 });
  await playback(page, [latest,prior]);
  await expect(page.locator('.brief-commit')).toContainText('1 条命令通过');
  await page.getByRole('button',{name:'版本对照'}).click();
  await expect(page.getByRole('article',{name:'第 2 版'})).toContainText('1 项测试通过');
  await expect(page.getByRole('article',{name:'第 3 版'})).toContainText('1 条命令通过');
  const phases = page.getByRole('navigation',{name:'工作阶段'});
  await phases.getByRole('button',{name:'独立验证'}).click();
  await expect(page.getByText('1 条命令通过 · 退出码 0')).toBeVisible();
  await expect(page.getByRole('region',{name:'node --test 测试输出'})).toContainText('# pass 9');
  await phases.getByRole('button',{name:'任务简报'}).click();
  await expect(page.locator('.brief-result')).toContainText('1命令通过');
  await page.getByRole('button',{name:'任务小结'}).click();
  await expect(page.getByRole('dialog',{name:'任务小结'})).toContainText('1 条命令通过');
});

test('验收后独立验证显示当前人工结论，原始说明可展开追溯',async({page})=>{
  const latest=candidate(3,12,true);
  Object.assign(latest,{manualConfirmation:{evidenceId:latest.evidence.id,checkIndexes:[1]}});
  latest.evidence.checks.push({text:'固定提交源码保持不变',result:'pass'});
  Object.assign(latest.evidence.checks[1]!,{basis:'未配置映射，需要人工核对'});
  await playback(page,[latest]);
  await page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'独立验证'}).click();
  await expect(page.getByText('第 3 版 · 平台验证通过')).toBeVisible();
  const status=page.getByText('已人工核对',{exact:true});
  await expect(status).toBeVisible();
  await expect(status).not.toHaveClass(/brief-danger/);
  const basis=page.getByText('未配置映射，需要人工核对',{exact:true});
  await expect(basis).toBeHidden();
  await page.getByText('原始自动验证说明').click();
  await expect(basis).toBeVisible();
  await expect(status).toBeVisible();
  await page.getByRole('button',{name:'任务小结'}).click();
  const summary=page.getByRole('dialog',{name:'任务小结'});
  await expect(summary).toContainText('2 项验收条件');
  await expect(summary).toContainText('2 / 3 项');
  await expect(summary).toContainText('其中的附加检查');
  await expect(summary).toContainText('固定提交源码保持不变');
  await expect(summary).toContainText('1 项已人工核对');
});

test('对照先后交付，保留每版的退回依据、测试结果和手工检查',async({page})=>{
  const writes=await playback(page,[candidate(3,7,true),candidate(1,3),candidate(2,5)]);
  await page.getByRole('button',{name:'版本对照'}).click({timeout:5000});
  const pane=page.getByRole('region',{name:'版本对照'});
  const earlier=pane.getByLabel('较早版本'), later=pane.getByLabel('较新版本');
  await expect(earlier).toHaveValue('1');
  await expect(later).toHaveValue('3');
  await expect(pane).toContainText('第 1 版的审阅记录');
  await expect(pane).toContainText('3 项测试通过');
  await expect(pane).toContainText('7 项测试通过');
  await expect(pane.getByText('1 项自动验证通过')).toHaveCount(2);
  await expect(pane.getByRole('article',{name:'第 1 版'})).toContainText('1 项需人工核对');
  await expect(pane.getByRole('article',{name:'第 3 版'})).toContainText('1 项未记录人工核对');
  await earlier.selectOption('2');
  await expect(pane).not.toContainText('第 1 版的审阅记录');
  await expect(pane).toContainText('5 项测试通过');
  await expect(later.locator('option')).toHaveCount(1);
  await checkWorkspaceAccess(page,'.version-comparison');
  await page.setViewportSize({width:360,height:780});
  await expect(pane.locator('.compare-snapshot')).toBeVisible();
  await expect(pane.locator('.compare-snapshot')).toContainText('5 项测试通过');
  await expect(pane.locator('.compare-snapshot')).toContainText('7 项测试通过');
  expect(await pane.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await checkWorkspaceAccess(page,'.version-comparison');
  await pane.getByRole('button',{name:'查看第 2 版'}).click();
  await expect(pane).toHaveCount(0);
  await expect(page.getByRole('button',{name:'v2 · 已退回'})).toBeFocused();
  await expect(page.getByRole('blockquote')).toContainText('第 2 版的审阅记录');
  expect(writes).toEqual([]);
});

test('对照拒绝错版证明，基线不同不计算版本净变化', async({page})=>{
  const first=candidate(1,61), last=candidate(3,93,true);
  first.evidence.deliveryVersion=3;
  last.codingArtifacts.commitSha='b'.repeat(40);
  last.baseSha=last.codingArtifacts.baseSha=last.evidence.baseSha='d'.repeat(40);
  await playback(page,[last,first]);
  await page.getByRole('button',{name:'版本对照'}).click();
  const pane=page.getByRole('region',{name:'版本对照'});
  await expect(pane).toContainText('基线不同');
  await expect(pane.getByText('证据与本版不一致')).toHaveCount(2);
  await expect(pane).not.toContainText(/(61|93) 项测试通过/);
  await expect(pane).not.toContainText('test.mjs');
});

test('返工仍提交同一份代码时提示核对两次审阅意见', async ({page})=>{
  const a=candidate(1,4), b=candidate(2,4);
  b.evidence.commitSha=b.codingArtifacts.commitSha=a.evidence.commitSha;
  await playback(page,[a,b,candidate(3,6,true)]);
  await page.getByRole('button',{name:'版本对照'}).click();
  const pane=page.getByRole('region',{name:'版本对照'});
  await pane.getByLabel('较新版本').selectOption('2');
  await expect(pane).toContainText('两版指向同一提交');
  await expect(pane).toContainText('第 1 版的审阅记录');
  await expect(pane).toContainText('第 2 版的审阅记录');
  await pane.getByLabel('较新版本').selectOption('3');
  await expect(pane).not.toContainText('两版指向同一提交');
  await pane.getByRole('button',{name:'返回单版'}).click();
  await expect(page.getByRole('button',{name:'版本对照'})).toBeFocused();
});

test('区分单项测试通过、整体验证失败与缺少历史证明', async ({page})=>{
  const a=candidate(1,5), b=candidate(3,7,true);
  a.evidence.passed=false;
  b.evidence.tests=[];
  await playback(page,[a,b]);
  await page.getByRole('button',{name:'版本对照'}).click();
  const pane=page.getByRole('region',{name:'版本对照'});
  await expect(pane.getByRole('article',{name:'第 1 版'})).toContainText('5 项测试通过');
  await expect(pane.getByRole('article',{name:'第 1 版'})).toContainText('本版未通过整体验证');
  await expect(pane.getByRole('article',{name:'第 3 版'})).toContainText('暂无测试记录');
});

test('单次交付保留原视图，不显示对照入口', async({page})=>{
  await playback(page,[candidate(3,9,true)]);
  await expect(page.getByRole('button',{name:'版本对照'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:/v3 · 已通过/})).toBeVisible();
});

test('任务小结按实际交付串联任务、返工、验收和项目经验，退出可回到单版', async ({page}) => {
  const a = candidate(1,4), b = candidate(2,4);
  b.evidence.commitSha = b.codingArtifacts.commitSha = a.evidence.commitSha;
  const writes = await playback(page, [candidate(3,6,true), b, a], { learning:true });
  const trigger = page.getByRole('button',{name:'任务小结'});
  await trigger.click({timeout:4500});
  const screen = page.getByRole('dialog',{name:'任务小结'});
  await expect(screen).toContainText('核准部分退款的归属');
  await expect(screen).toContainText('模拟运行');
  await expect(screen).toContainText('2 项验收条件');
  await expect(screen.getByRole('heading',{level:2})).toContainText('核准部分退款的归属');
  await expect(screen.locator('a,input,textarea,form')).toHaveCount(0);
  await expect(screen).toContainText('核对订单来源');
  await expect(screen).toContainText('2 次退回');
  await expect(screen).toContainText('第 2 版的审阅记录');
  await expect(screen).toContainText('第 1、2 版指向同一提交');
  await expect(screen).toContainText('6 项测试通过');
  await expect(screen).toContainText('1 项未记录人工核对');
  await expect(screen).toContainText('已验收');
  await expect(screen).not.toContainText('PR #99');
  await expect(screen).toContainText('来自 T-8');
  await expect(screen).toContainText('已带入 T-11');
  await expect(screen).toContainText('1 条建议待确认');
  await expect(screen).not.toContainText('请勿显示');
  await page.keyboard.press('Escape');
  await expect(screen).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'交付成果'})).toHaveAttribute('aria-current','step');
  expect(writes).toEqual([]);
});

test('手机旧链接打开同一份任务小结，阅读位置不被翻页打断，退出时保留其他参数', async ({page}) => {
  await page.clock.install({time:new Date('2026-01-02T00:00:00Z')});
  await page.setViewportSize({width:320,height:630});
  await playback(page, [candidate(3,7,true)], { show:true });
  const screen = page.getByRole('dialog',{name:'任务小结'});
  await expect(screen).toBeVisible({timeout:6000});
  await checkWorkspaceAccess(page,'.task-summary');
  await expect(screen).toContainText('7 项测试通过');
  const content = screen.getByRole('region',{name:'任务小结正文'});
  expect(await content.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
  await content.evaluate(el=>el.scrollTo(0,120));
  const offset=await content.evaluate(el=>el.scrollTop);
  expect(offset).toBeGreaterThan(0);
  await page.clock.fastForward(38000);
  expect(await content.evaluate(el=>el.scrollTop)).toBe(offset);
  await expect(screen.getByRole('button',{name:'关闭小结'})).toBeInViewport();
  await screen.getByRole('button',{name:'关闭小结'}).click();
  await expect(page).toHaveURL(/tsk_story\?source=history$/);
  await expect(page.getByRole('button',{name:'任务小结'})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading',{name:'成果一览'})).toBeVisible();
  await expect(screen).toHaveCount(0);
});

test('返工中的小结不沿用旧版测试、旧 PR 或历史验收结论，权限失效立即退出', async ({page}) => {
  const access = { unavailable:false, show:true, reworking:true };
  await page.clock.install();
  await playback(page,[candidate(1,93,true)],access);
  const screen = page.getByRole('dialog',{name:'任务小结'});
  await expect(screen).toBeVisible();
  await expect(screen).toContainText('第 3 版');
  await expect(screen).toContainText('暂无本版验证记录');
  await expect(screen).not.toContainText(/93 项测试通过|PR #99|已验收/);
  access.unavailable=true;
  await page.clock.fastForward(6500);
  await expect(screen).toHaveCount(0);
  await expect(page.getByText(/暂时看不到这项任务，正在重连/)).toBeVisible();
  await expect(page.getByText('核准部分退款的归属')).toHaveCount(0);
});

test('小结核对交付提交和文件证明，错版时隐藏对应的结论和测试数', async ({page}) => {
  const v = candidate(3,93,true);
  v.codingArtifacts.commitSha = 'd'.repeat(40);
  await playback(page,[v],{show:true});
  const screen = page.getByRole('dialog',{name:'任务小结'});
  await expect(screen).toBeVisible();
  await expect(screen).toContainText('本版证据不一致');
  await expect(screen).not.toContainText(/93 项测试通过|PR #99/);
});

test('同一版再次交回报告，保留各次正文，只为最新一份提供跟进操作', async ({page})=>{
  const writes = await playback(page,[],{reports:true});
  await expect(page.getByRole('button',{name:'下载补丁'})).toHaveCount(0);
  const old = page.getByRole('button',{name:'v1 · 记录 1 · 历史'});
  const latest = page.getByRole('button',{name:'v1 · 记录 2 · 已通过'});
  const follow = page.getByRole('button',{name:'按建议修复'});
  const verify = page.getByRole('button',{name:'先核实证据'});
  await expect(latest).toHaveAttribute('aria-pressed','true',{timeout:3000});
  await expect(follow).toBeVisible();
  await expect(page.getByText('修订后按订单号汇总')).toBeVisible();
  await expect(page.getByText('src/settle.ts:4–6')).toBeVisible();
  await expect(page.getByText('未核实历史订单')).toBeVisible();
  await verify.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('textbox')).toHaveValue(/T-10 · v1.*只读分析[\s\S]*src\/settle.ts:4–6[\s\S]*未核实历史订单/);
  await dialog.getByRole('button',{name:'取消'}).click();
  await old.click();
  await expect(old).toHaveAttribute('aria-pressed','true');
  await expect(latest).toHaveAttribute('aria-pressed','false');
  await expect(page.getByText('结算方案初稿')).toBeVisible();
  await expect(page.getByText('初稿按流水号汇总')).toBeVisible();
  await expect(page.getByText('修订后按订单号汇总')).toHaveCount(0);
  await expect(follow).toHaveCount(0);
  await expect(verify).toHaveCount(0);
  await page.getByRole('button',{name:'任务小结'}).click();
  const screen = page.getByRole('dialog',{name:'任务小结'});
  await expect(screen).toContainText('1 版交付');
  await expect(screen).toContainText('2 份交付记录');
  await expect(screen).toContainText('已转交 T-11');
  await expect(screen.locator('.summary-versions li')).toHaveCount(1);
  await expect(screen).toContainText('结算方案修订稿');
  await expect(screen).not.toContainText('结算方案初稿');
  await expect(screen).not.toContainText('按订单号汇总');
  await expect(screen).not.toContainText('src/settle.ts');
  expect(writes).toEqual([]);
});

const replies = {planId:'plan-3',choices:1,written:1,askedAt:'2026-01-01T00:00:01.000Z',
  answeredAt:'2026-01-01T00:02:19.000Z',publishedAt:'2026-01-01T00:03:28.000Z'};

test('回放从提问、正式答复追到计划公示，手机小结只展示数量', async ({page})=>{
  await page.setViewportSize({width:390,height:844});
  const writes=await playback(page,[candidate(3,4,true)],{replies});
  const phases=page.getByRole('navigation',{name:'工作阶段'});
  await phases.getByRole('button',{name:'任务简报'}).click();
  await expect(page.locator('.brief-events')).toHaveText(/接收任务.*澄清需求.*收到 2 项答复.*制定计划/);
  await phases.getByRole('button',{name:'自主执行'}).click();
  const trail=page.getByRole('list',{name:'计划发出前的问答'});
  await expect(trail).toHaveText(/提出问题.*选项答复 1 项.*书面答复 1 项.*发出计划/);
  await expect(trail.locator('time')).toHaveCount(3);
  expect(await trail.locator('time').evaluateAll(els=>els.map(e=>e.getAttribute('datetime'))))
    .toEqual([replies.askedAt,replies.answeredAt,replies.publishedAt]);
  await checkWorkspaceAccess(page,'.brief-activity[aria-label]');
  await page.getByRole('button',{name:'任务小结'}).click();
  const screen=page.getByRole('dialog',{name:'任务小结'});
  await expect(screen).toContainText('计划发出前，收到 2 项答复');
  await expect(screen).toContainText('选项答复 1 项 · 书面答复 1 项');
  await expect(screen).toContainText('核对订单来源');
  await expect(screen).not.toContainText('plan-3');
  await checkWorkspaceAccess(page,'.task-summary');
  expect(writes).toEqual([]);
});

for (const [why,override] of [['计划不符',{planId:'plan-1'}],['答复晚于计划',{answeredAt:'2026-01-02T01:00:00.000Z'}]] as const) {
  test('不把无效澄清证据带入回放或小结 · '+why, async({page})=>{
    const writes=await playback(page,[candidate(3,4,true)],{replies:{...replies,...override}});
    await page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'自主执行'}).click();
    await expect(page.getByRole('list',{name:'计划发出前的问答'})).toHaveCount(0);
    await page.getByRole('button',{name:'任务小结'}).click();
    const screen=page.getByRole('dialog',{name:'任务小结'});
    await expect(screen).toContainText('计划分成 2 步');
    await expect(screen).not.toContainText('答复');
    expect(writes).toEqual([]);
  });
}

test.describe('交接跨过午夜', () => {
  test.use({ timezoneId: 'Asia/Shanghai' });
  test('在窄屏明确区分提问和次日公示的时间', async ({page})=>{
    await page.setViewportSize({width:320,height:720});
    const afterMidnight = { ...replies, askedAt:'2026-01-01T15:58:01.000Z',
      answeredAt:'2026-01-01T16:02:19.000Z',publishedAt:'2026-01-01T16:03:28.000Z' };
    const delivery={...candidate(3,4,true),submittedAt:'2026-01-01T17:00:00Z'};
    const writes=await playback(page,[delivery],{replies:afterMidnight});
    await page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'自主执行'}).click();
    const trail=page.getByRole('list',{name:'计划发出前的问答'});
    await expect(trail.locator('time')).toHaveText(['2026/1/1 23:58:01','2026/1/2 00:02:19','2026/1/2 00:03:28']);
    expect(await trail.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
    await checkWorkspaceAccess(page,'.brief-activity[aria-label]');
    expect(writes).toEqual([]);
  });
});

const reviewDelivery = () => {
  const delivery=candidate(3,4,true);
  const candidateReview={
    reviewerName:'小审', reviewerId:'e2', revisionId:'r1', teamTaskId:'team-review',
    deliveryVersion:3, evidenceId:delivery.evidence.id, commitSha:delivery.evidence.commitSha,
    summary:'核对测试覆盖的边界',needsAttention:true,
    observations:[{path:'test.mjs',line:2,note:'请核实调用前的导入。',basis:'needs_context'}],
  };
  return {...delivery,candidateReview};
};

test('交叉检查区分差异和待核实意见，小结隐藏具体问题', async ({page})=>{
  await page.setViewportSize({width:360,height:780});
  const delivery=reviewDelivery();
  const writes=await playback(page,[delivery]);
  const pane=page.locator('.brief-panel').filter({has:page.getByRole('heading',{name:'小审 · 交叉检查'})});
  await expect(pane.getByText('待核实',{exact:true})).toBeVisible();
  await expect(pane).toContainText('请核实调用前的导入');
  await pane.getByRole('button',{name:/test.mjs · 第 2 行/}).click();
  await expect(page.getByText('check3',{exact:false}).first()).toBeVisible();
  await checkWorkspaceAccess(page,'.brief-delivery');
  await page.getByRole('button',{name:'任务小结'}).click();
  const show=page.getByRole('dialog',{name:'任务小结'});
  await expect(show).toContainText('小审 · 有待核实项');
  await expect(show).not.toContainText(/test.mjs|请核实调用前的导入/);
  expect(writes).toEqual([]);
});

test('旧评审保留原话，同版可见依据单独标注', async ({page})=>{
  const delivery=reviewDelivery();
  const old=candidate(1,1);
  const legacy={...delivery.candidateReview,deliveryVersion:1,commitSha:old.evidence.commitSha,evidenceId:old.evidence.id,
    observations:[{path:'test.mjs',line:2,note:'早先意见未分类'}]};
  delivery.candidateReview.observations=[{path:'test.mjs',line:2,note:'增加一次调用',basis:'visible'}];
  delivery.candidateReview.needsAttention=false;
  const archived={...old,candidateReview:legacy};
  const writes=await playback(page,[archived,delivery]);
  const panel=page.locator('.brief-panel').filter({has:page.getByRole('heading',{name:'小审 · 交叉检查'})});
  await expect(panel.getByText('依据当前材料',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:/^v1\b/}).first().click();
  await expect(panel).toContainText('早先意见未分类');
  await expect(panel.getByText(/^(待核实|依据当前材料)$/)).toHaveCount(0);
  await expect(panel).not.toContainText('增加一次调用');
  expect(writes).toEqual([]);
});
