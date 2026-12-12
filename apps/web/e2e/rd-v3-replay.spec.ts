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
async function playback(page:Page, deliveries:Version[]) {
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
    if (path === 'tsk_story') return route.fulfill({json:{
      task:{id:'tsk_story',publicNumber:'T-10',projectId:'p1',projectName:'清分服务',title:'核准部分退款的归属',employeeId:'e1',
        workKind:'code',state:'done',deliveryVersion:3,createdAt:'2026-01-01T00:00:00Z'},
      deliveries,session:{sandboxes:[],gates:[]},timeline:[],evidence:deliveries.find(d=>d.version===3)?.evidence,
    }});
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/brief/tsk_story?shell=3');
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
