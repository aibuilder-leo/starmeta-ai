import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDatabase, type Db } from '../src/db';
import { collectKstaff, reportPeriod } from '../src/kstaff-reports';

let db: Db;
beforeEach(() => { db = openDatabase(':memory:'); });
afterEach(() => db.raw.close());

const monday = '2025-03-03';
const instant = (day: string, time: string) => new Date(day + 'T' + time + '+08:00').toISOString();
const at = (time: string) => instant(monday, time);
function task(id: string, received: string, stage = 'build', card = {}, project = 'private-project') {
  db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
    created_at,updated_at,work_kind,source_kind,source_ref_json)
    VALUES (?,?,'private-title','private-goal','private-employee',?,'done',?,'trace','{}',?,?,?,'task_card',?)`,
  id, id, project, id, received, received, stage === 'build' ? 'code' : 'analysis',
  JSON.stringify({ stage, title: 'private-card', ...card }));
}
function submit(id: string, sent: string, resolved: string | null) {
  db.run("INSERT INTO human_requests VALUES (?,?, 'review',?,'{}',?,?)", id + sent, id, resolved ? 'done' : 'open', sent, resolved);
}
function decide(id: string, when: string, version = 1, decision = 'accept') {
  db.run("INSERT INTO reviews VALUES (?,?,?,NULL,?,'private-comment','none','human',?)", id + version, id, version, decision, when);
}
function read(type: 'daily' | 'weekly', period = monday, now = new Date('2025-03-12T00:00Z')) {
  const query = { periodType: type, period };
  const { reports } = collectKstaff(db, query, reportPeriod(query, now));
  const report = reports[0]!.sections;
  const text = report.map(s => s.title + '\n' + s.content).join('\n');
  expect(text).not.toMatch(/private|https?:|\\|#|NaN|undefined|null/);
  expect(text).not.toContain(String.fromCharCode(0));
  expect(report.length).toBeLessThanOrEqual(20);
  for (const row of report) {
    expect(row.title.length).toBeLessThanOrEqual(50);
    expect(row.content.length).toBeLessThanOrEqual(500);
    expect(row.content.trim()).not.toBe('');
  }
  return { title: report[0]!.title, text, report };
}

it('reports the day of acceptance, keeps the original review queue and distinguishes rework from a first version', () => {
  const previous = instant('2025-02-28','12:00:00');
  task('private-a', previous, 'analysis');
  task('private-b', previous, 'analysis', { title: 'private 运行环境' });
  submit('private-a',previous,at('09:05:10'));
  decide('private-a',previous,1,'reject');
  decide('private-a',at('09:05:10'),2);
  const next = instant('2025-03-04','00:00:00');
  submit('private-b',previous,next);
  decide('private-b',next);
  const day = read('daily');
  expect(day.report.map(s => s.title)).toEqual(['任务承接与验收', '技术核查与验证']);
  expect(day.text).toContain('1 项技术核查与验证');
  expect(day.text).not.toContain('份核查报告');
  expect(day.text).toContain('此前送审');
  expect(day.text).toContain('今天没有新接单');
  expect(day.text).toContain('1 项本地运行环境核查，此前已送审，待负责人验收');
  expect(day.text).not.toContain('首版');
  const week = read('weekly');
  expect(week.text).toContain('上周送审的 2 项工作');
  expect(week.text).not.toContain('待负责人验收');
  expect(read('daily','2025-03-04').text).not.toContain('待负责人验收');
});

it('shows two overlapping submissions from a matched snapshot, never inferred effort or a later approval', () => {
  db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
    VALUES ('private-project','private','','main','/repo','[]','[]')`);
  db.run("INSERT INTO intake_bindings(id,project_id,profile_hash,owner_json) VALUES ('b','private-project','h','{}')");
  for (const [id, topic, filed, received, sent] of [
    ['private-x','对话','10:00:00','10:00:30','10:08:15'],
    ['private-y','发布','10:07:30','10:08:00','10:11:44'],
  ] as const) {
    task(id, at(received), 'build', { title: topic + ' private https://example.test' });
    db.run("INSERT INTO intake_items VALUES ('b',?,1,1,?,'digest',?,'','','')", id,
      JSON.stringify({ title: 'private', createdAt: at(filed) }), at(received));
    db.run("INSERT INTO intake_claims VALUES ('b',?,1,1,'digest',?,?,?,NULL)", id, id, id, at(received));
    const decision = instant('2025-03-04','11:00:00');
    submit(id,at(sent),decision);
    decide(id,decision);
  }
  const sent = read('daily');
  expect(sent.report.map(s => s.title)).toEqual(['任务承接与验收', '缺陷修复与验证']);
  expect(sent.text).toContain('全部送审用时 11 分 44 秒');
  expect(sent.text).toContain('待负责人验收');
  expect(sent.text).not.toMatch(/又过了|首版通过|通过人工验收/);
  expect(sent.text).toContain('对话功能和发布流程');
  expect(sent.text).not.toMatch(/通过了人工验收|自动接手|工时|上线|合并/);
  const accepted = read('daily', '2025-03-04');
  expect(accepted.text).toContain('交付 2 份修复，涉及对话功能和发布流程，均通过人工验收');
  expect(accepted.text).not.toContain('用时');
  expect(read('weekly').text).not.toMatch(/用时|待负责人验收/);
  db.run("UPDATE intake_items SET digest='changed' WHERE issue='private-x'");
  const fallback = read('daily');
  expect(fallback.text).toContain('11 分 14 秒');
  expect(fallback.text).toContain('接到首张问题单');
  expect(fallback.text).not.toContain('10:00:00');
  db.run("UPDATE intake_items SET digest='digest',detail_json='invalid'");
  expect(read('daily').text).toBe(fallback.text);
  db.run("UPDATE tasks SET project_id='another' WHERE id='private-y'");
  expect(read('daily').text).not.toContain('全部送审用时');
});

it('shows a timed-out build separately from the accepted design and drops the stale blocker after a retry', () => {
  task('private-plan',at('08:00:00'),'design');
  decide('private-plan',at('08:30:00'));
  task('private-build',at('08:31:00'),'build',{ designTaskId: 'private-plan', title: '访问 private' });
  db.run("UPDATE tasks SET state='failed',updated_at=? WHERE id='private-build'", at('09:00:00'));
  db.run(`INSERT INTO runs VALUES ('initial','private-build','flow',NULL,0,'start','failed','runtime_timeout',?,?)`,
    at('08:31:00'),at('08:31:30'));
  db.run(`INSERT INTO runs VALUES ('r','private-build','flow',NULL,1,'start','failed','runtime_timeout',?,?)`,
    at('08:32:00'),at('09:00:00'));
  const early = read('weekly',monday,new Date(at('08:20:00')));
  expect(early.text).toContain('截至 3 月 3 日 08:20');
  expect(early.text).not.toMatch(/超时|通过验收/);
  const day = read('daily');
  expect(day.report[1]).toMatchObject({ title:'方案设计与开发', content:expect.stringContaining('交付 1 份设计方案') });
  expect(day.text).toContain('访问控制方案对应的开发任务');
  expect(day.text).toContain('2 次运行超时');
  const retry = instant('2025-03-04','10:00:00');
  db.run("INSERT INTO runs VALUES ('new','private-build','flow',NULL,2,'retry','running',NULL,?,NULL)",retry);
  db.run("UPDATE tasks SET state='running',updated_at=? WHERE id='private-build'", retry);
  expect(read('daily')).toEqual(day);
  expect(read('weekly').text).not.toMatch(/超时/);
  db.run("UPDATE tasks SET project_id='another' WHERE id='private-build'");
  expect(read('daily').text).not.toContain('方案对应的开发任务');
});

it('identifies a follow-up only for an accepted version in the same project and omits unrelated open work', () => {
  task('private-first',at('12:00:00'),'analysis');
  decide('private-first',at('12:03:00'));
  task('private-next',at('12:04:00'),'analysis',
    { reportSource: { taskId:'private-first', action:'verify', deliveryVersion:1 } });
  decide('private-next',at('12:10:00'));
  task('child',at('12:00:00'));
  task('trial',at('12:00:00'));
  db.run("UPDATE tasks SET parent_task_id='private-first' WHERE id='child'");
  db.run("UPDATE tasks SET trial=1 WHERE id='trial'");
  for (const id of ['child','trial']) submit(id,at('13:00:00'),null);
  const week = read('weekly');
  expect(week.text).toContain('完成 2 项技术核查与验证');
  expect(week.text).toContain('其中 1 项是对已验收版本的复核');
  expect(week.text).not.toMatch(/12:10|为什么|复盘建议/);
  expect(week.text).not.toContain('待负责人验收');
  db.run("UPDATE reviews SET delivery_version=2 WHERE task_id='private-first'");
  expect(read('weekly').text).not.toContain('复核');
});

it('keeps an empty period brief and works before intake or growth tables exist', () => {
  db.exec('DROP TABLE intake_claims');
  expect(read('weekly').report).toHaveLength(1);
  expect(read('daily').report).toHaveLength(1);
});

it('reports intake and carry-over separately and uses safe topics instead of guessing analysis deliverables', () => {
  task('prior', instant('2025-02-27', '10:00:00'), 'analysis', { title: '知识库 private' });
  submit('prior', instant('2025-02-27', '13:00:00'), at('10:40:00'));
  decide('prior', at('10:40:00'));
  task('proposal', at('08:00:00'), 'analysis', { title: '发布 private', repositoryQuestion: '推送 private' });
  decide('proposal', at('11:20:00'));
  task('ready', at('09:00:00'), 'build', { reportSource: { action: 'repair' } }, 'private-second');
  decide('ready', at('12:00:00'));
  task('waiting', at('10:00:00'), 'design');
  submit('waiting', at('12:30:00'), null);
  const week = read('weekly');
  expect(week.report.map(s => s.title)).toEqual(['任务承接与验收', '缺陷修复与验证', '技术核查与验证', '方案设计与开发']);
  expect(week.text).toContain('2 个项目中新接 3 项工作，其中 2 项已通过验收');
  expect(week.text).toContain('加上上周送审的 1 项，本周共 3 项通过人工验收');
  expect(week.text).toContain('完成 2 项技术核查与验证，涉及知识库和消息推送');
  expect(week.text).toContain('1 份设计方案已送审，待负责人验收');
  expect(week.text).not.toMatch(/报告|发布流程|以前：|现在：|预期：/);
});

it('counts checks only on the accepted version, separately from human approval and test cases', () => {
  task('patch',at('09:00:00'),'build',{ reportSource: { action: 'repair' } });
  decide('patch',at('09:45:00'),1,'reject');
  decide('patch',at('11:00:00'),2);
  const checks = ['pass','pass','unverified','fail'].map(result => ({ text: 'private', result }));
  db.run(`INSERT INTO evidence VALUES ('e','patch',2,'p','c','b','[]','pass',?,'private',0,1,?)`,
    JSON.stringify(checks), at('10:45:00'));
  db.run("UPDATE reviews SET evidence_id='e' WHERE delivery_version=2");
  const day = read('daily');
  expect(day.text).toContain('交付 1 份修复，已通过验收');
  expect(day.text).toContain('4 条检查结果，2 条通过，1 条未通过，1 条未验证');
  expect(day.text).not.toMatch(/首版|用例|已上线/);
  for (const change of ["delivery_version=1", "delivery_version=2,stale=1",
    "stale=0,created_at='" + at('11:00:01') + "'", "created_at='" + at('10:40:00') + "',checks_json='invalid'",
    "checks_json='[1,\"bad\",null,{}]'"]) {
    db.exec('UPDATE evidence SET ' + change);
    expect(read('daily').text).not.toContain('检查结果');
  }
});

it('keeps requested revisions and open reviews distinct and presents a concise fallback', () => {
  task('revision', at('10:00:00'), 'analysis');
  decide('revision',at('10:20:00'),1,'partial');
  task('pending',at('08:00:00'), 'build');
  submit('pending',at('10:02:00'),null);
  const day = read('daily');
  expect(day.text).toContain('收到审阅意见，尚未通过验收');
  expect(day.text).toContain('1 项开发工作已送审，待负责人验收');
  expect(day.text).not.toMatch(/通过人工验收|首版通过/);
  expect(read('weekly','2025-02-17').report).toEqual([
    { title: '任务承接与验收', content: expect.stringContaining('没有新接任务') },
  ]);
});
