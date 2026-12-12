import { expect, test, type Page } from '@playwright/test';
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
      patch:{status:'available', text:'diff --git a/test.mjs b/test.mjs\n--- a/test.mjs\n+++ b/test.mjs\n@@ -1 +1,2 @@\n keep\n+check'+version},
    },
  };
}

type Version = ReturnType<typeof candidate>;
type PlaybackOptions = { replies?:unknown; reports?:boolean; show?:boolean; learning?:boolean; reworking?:boolean; unavailable?:boolean };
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
        kind:'report', version:1, status:'accepted', reportHash:'id-'+i, report:{conclusion:text,recommendation:'完善回归测试'},
      })),
      session:{sandboxes:[],gates:[],taskCard:{stage:'design',continuedIn:{taskId:'next',publicNumber:'T-11'}}},timeline:[],
    }});
    if (path === 'tsk_story') return route.fulfill({json:{
      task:{id:'tsk_story',publicNumber:'T-10',projectId:'p1',projectName:'清分服务',title:'核准部分退款的归属',employeeId:'e1',
        workKind:'code',state:options.reworking?'running':'done',deliveryVersion:3,createdAt:'2026-01-01T00:00:00Z'},
      plan:{ id:'plan-3',replySummary:options.replies, stages:[{name:'核对订单来源'},{name:'验证退款归属'}], acceptance:['保留原有行为','金额无误'], allowedPaths:[], forbidden:[] },
      mr:{iid:99, sha:'1'.repeat(40), simulated:false, url:'https://example.invalid/pull/99'},
      session:{sandboxes:[],gates:[], ...options.learning && {
        memories:[{id:'known',scope:'project',revision:1,text:'请勿投屏项目记忆正文'}],
        proposedMemories:[{id:'suggestion',scope:'employee',text:'请勿投屏待确认建议',version:1}],
        memoryTrails:[
          {memoryId:'known', revision:1, source:{taskId:'older',publicNumber:'T-8'}, recent:[]},
          {memoryId:'new', revision:1, source:{taskId:'tsk_story',publicNumber:'T-10'}, recent:[{taskId:'next',publicNumber:'T-11'}]},
        ],
      }},
      deliveries,timeline:[],evidence:deliveries.find(d=>d.version===3)?.evidence ?? deliveries[0]?.evidence,
    }});
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/brief/tsk_story?shell=3' + (options.show ? '&show=1' : ''));
  if (options.show) return writes;
  await page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'交付成果'}).click();
  return writes;
}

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
  await expect(pane.getByText('1 项需人工核对')).toHaveCount(2);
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

test('投屏讲解按实际交付串联任务、返工、验收和项目经验，退出可回到单版', async ({page}) => {
  const a = candidate(1,4), b = candidate(2,4);
  b.evidence.commitSha = b.codingArtifacts.commitSha = a.evidence.commitSha;
  const writes = await playback(page, [candidate(3,6,true), b, a], { learning:true });
  const trigger = page.getByRole('button',{name:'投屏讲解'});
  await trigger.click({timeout:4500});
  const screen = page.getByRole('dialog',{name:'工作讲解'});
  await expect(screen).toContainText('核准部分退款的归属');
  await expect(screen).toContainText('模拟运行');
  await expect(screen).toContainText('2 项验收条件');
  expect(await screen.locator('h2').evaluate(element=>parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThan(30);
  await expect(screen.locator('a,input,textarea,form')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(screen).toContainText('核对订单来源');
  await page.keyboard.press('ArrowRight');
  await expect(screen).toContainText('2 次退回');
  await expect(screen).toContainText('第 2 版的审阅记录');
  await expect(screen).toContainText('第 1、2 版指向同一提交');
  await expect(screen).toContainText('6 项测试通过');
  await screen.getByRole('button',{name:'下一幕'}).click();
  await expect(screen).toContainText('1 项需人工核对');
  await expect(screen).toContainText('已验收');
  await expect(screen).not.toContainText('PR #99');
  await page.keyboard.press('End');
  await expect(screen).toContainText('来自 T-8');
  await expect(screen).toContainText('已带入 T-11');
  await expect(screen).toContainText('1 条建议待确认');
  await expect(screen).not.toContainText('请勿投屏');
  await page.keyboard.press('Escape');
  await expect(screen).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'交付成果'})).toHaveAttribute('aria-current','step');
  expect(writes).toEqual([]);
});

test('移动投屏按键可暂停，自动翻页停在最后一幕，重读链接回到普通回放', async ({page}) => {
  await page.clock.install({time:new Date('2026-01-02T00:00:00Z')});
  await page.setViewportSize({width:320,height:630});
  await playback(page, [candidate(3,7,true)], { show:true });
  const screen = page.getByRole('dialog',{name:'工作讲解'});
  await expect(screen).toBeVisible({timeout:6000});
  await checkWorkspaceAccess(page,'.replay-show');
  await page.clock.fastForward(38000);
  await expect(screen.locator('[aria-current="step"]')).toHaveText(/任务/);
  await screen.getByRole('button',{name:'自动翻页'}).click();
  await page.clock.fastForward(36000);
  await expect(screen).toContainText('核对订单来源');
  await page.keyboard.press('ArrowRight');
  await expect(screen.getByRole('button',{name:'自动翻页'})).toBeVisible();
  await page.clock.fastForward(38000);
  await expect(screen.locator('[aria-current="step"]')).toHaveText(/交付/);
  await screen.getByRole('button',{name:'自动翻页'}).click();
  for (let i=0;i<3;i++) await page.clock.fastForward(36000);
  await expect(screen.locator('[aria-current="step"]')).toHaveText(/经验/);
  await expect(screen.getByRole('button',{name:'暂停翻页'})).toHaveCount(0);
  await expect(screen).toContainText('没有可见的经验记录');
  await expect(screen.getByRole('button',{name:'回到开场'})).toBeInViewport({ratio:0.98});
  expect(await screen.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await checkWorkspaceAccess(page,'.replay-show');
  await screen.getByRole('button',{name:'退出讲解'}).click();
  await expect(page).not.toHaveURL(/show=1/);
  await page.reload();
  await expect(page.getByRole('button',{name:'投屏讲解'})).toBeVisible();
  await expect(screen).toHaveCount(0);
});

test('返工中的讲解不沿用旧版测试、旧 PR 或历史验收结论，权限失效立即退出', async ({page}) => {
  const access = { unavailable:false, show:true, reworking:true };
  await page.clock.install();
  await playback(page,[candidate(1,93,true)],access);
  const screen = page.getByRole('dialog',{name:'工作讲解'});
  await expect(screen).toBeVisible();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await expect(screen).toContainText('第 3 版');
  await expect(screen).toContainText('暂无本版验证记录');
  await expect(screen).not.toContainText(/93 项测试通过|PR #99|已验收/);
  access.unavailable=true;
  await page.clock.fastForward(6500);
  await expect(screen).toHaveCount(0);
  await expect(page.getByText(/工作项不可见/)).toBeVisible();
  await expect(page.getByText('核准部分退款的归属')).toHaveCount(0);
});

test('投屏核对交付提交和文件证明，错版时隐藏对应的结论和测试数', async ({page}) => {
  const v = candidate(3,93,true);
  v.codingArtifacts.commitSha = 'd'.repeat(40);
  await playback(page,[v],{show:true});
  const screen = page.getByRole('dialog',{name:'工作讲解'});
  await expect(screen).toBeVisible();
  await screen.getByRole('button',{name:/验证/}).click();
  await expect(screen).toContainText('本版证据不一致');
  await expect(screen).not.toContainText(/93 项测试通过|PR #99/);
});

test('同一版再次交回报告，保留各次正文，只为最新一份提供跟进操作', async ({page})=>{
  const writes = await playback(page,[],{reports:true});
  const old = page.getByRole('button',{name:'v1 · 记录 1 · 历史'});
  const latest = page.getByRole('button',{name:'v1 · 记录 2 · 已通过'});
  const follow = page.getByRole('button',{name:'从建议生成任务草稿'});
  await expect(latest).toHaveAttribute('aria-pressed','true',{timeout:3000});
  await expect(follow).toBeVisible();
  await old.click();
  await expect(old).toHaveAttribute('aria-pressed','true');
  await expect(latest).toHaveAttribute('aria-pressed','false');
  await expect(page.getByText('结算方案初稿')).toBeVisible();
  await expect(follow).toHaveCount(0);
  await page.getByRole('button',{name:'投屏讲解'}).click();
  const screen = page.getByRole('dialog',{name:'工作讲解'});
  await screen.getByRole('button',{name:'交付'}).click();
  await expect(screen).toContainText('1 版交付');
  await expect(screen).toContainText('2 份交付记录');
  await expect(screen).toContainText('已转交 T-11');
  await expect(screen.locator('.show-versions li')).toHaveCount(1);
  await screen.getByRole('button',{name:'验证'}).click();
  await expect(screen).toContainText('结算方案修订稿');
  await expect(screen).not.toContainText('结算方案初稿');
  expect(writes).toEqual([]);
});

const replies = {planId:'plan-3',choices:1,written:1,askedAt:'2026-01-01T00:00:01.000Z',
  answeredAt:'2026-01-01T00:02:19.000Z',publishedAt:'2026-01-01T00:03:28.000Z'};

test('回放从提问、正式答复追到计划公示，手机投屏只展示数量', async ({page})=>{
  await page.setViewportSize({width:390,height:844});
  const writes=await playback(page,[candidate(3,4,true)],{replies});
  const phases=page.getByRole('navigation',{name:'工作阶段'});
  await phases.getByRole('button',{name:'任务简报'}).click();
  await expect(page.locator('.brief-events')).toHaveText(/接收任务.*澄清需求.*收到 2 项答复.*制定计划/);
  await phases.getByRole('button',{name:'自主执行'}).click();
  const trail=page.getByRole('list',{name:'计划公示前的澄清'});
  await expect(trail).toHaveText(/提出问题.*选项答复 1 项.*书面答复 1 项.*公示计划/);
  await expect(trail.locator('time')).toHaveCount(3);
  expect(await trail.locator('time').evaluateAll(els=>els.map(e=>e.getAttribute('datetime'))))
    .toEqual([replies.askedAt,replies.answeredAt,replies.publishedAt]);
  await checkWorkspaceAccess(page,'.brief-activity[aria-label]');
  await page.getByRole('button',{name:'投屏讲解'}).click();
  const screen=page.getByRole('dialog',{name:'工作讲解'});
  await page.keyboard.press('ArrowRight');
  await expect(screen).toContainText('计划公示前，收到 2 项答复');
  await expect(screen).toContainText('选项答复 1 项 · 书面答复 1 项');
  await expect(screen).toContainText('核对订单来源');
  await expect(screen).not.toContainText('plan-3');
  await checkWorkspaceAccess(page,'.replay-show');
  expect(writes).toEqual([]);
});

for (const [why,override] of [['计划不符',{planId:'plan-1'}],['答复晚于计划',{answeredAt:'2026-01-02T01:00:00.000Z'}]] as const) {
  test('不把无效澄清证据带入回放或投屏 · '+why, async({page})=>{
    const writes=await playback(page,[candidate(3,4,true)],{replies:{...replies,...override}});
    await page.getByRole('navigation',{name:'工作阶段'}).getByRole('button',{name:'自主执行'}).click();
    await expect(page.getByRole('list',{name:'计划公示前的澄清'})).toHaveCount(0);
    await page.getByRole('button',{name:'投屏讲解'}).click();
    await page.keyboard.press('ArrowRight');
    const screen=page.getByRole('dialog',{name:'工作讲解'});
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
    const trail=page.getByRole('list',{name:'计划公示前的澄清'});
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

test('交叉检查区分差异和待核实意见，投屏隐藏具体问题', async ({page})=>{
  await page.setViewportSize({width:360,height:780});
  const delivery=reviewDelivery();
  const writes=await playback(page,[delivery]);
  const pane=page.locator('.brief-panel').filter({has:page.getByRole('heading',{name:'小审 · 交叉检查'})});
  await expect(pane.getByText('待核实',{exact:true})).toBeVisible();
  await expect(pane).toContainText('请核实调用前的导入');
  await pane.getByRole('button',{name:/test.mjs · 第 2 行/}).click();
  await expect(page.getByText('check3',{exact:false}).first()).toBeVisible();
  await checkWorkspaceAccess(page,'.brief-delivery');
  await page.getByRole('button',{name:'投屏讲解'}).click();
  const show=page.getByRole('dialog',{name:'工作讲解'});
  await show.getByRole('button',{name:'验证'}).click();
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
