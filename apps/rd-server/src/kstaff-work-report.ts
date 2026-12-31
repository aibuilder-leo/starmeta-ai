import { z } from 'zod';
import type { Db } from './db';
import { workFacts, type WorkFact, type WorkWindow } from './kstaff-work-facts';

type Section = { title: string; content: string };
interface Period extends WorkWindow {
  weekly: boolean;
  asOf?: string;
  work: { received: number; projects: number; verified: number; children: number };
  sources: string[];
  accepted: number;
}
const timestamp = z.iso.datetime();
const local = (at: string) => new Date(Date.parse(at) + 8 * 3600_000).toISOString();
const date = (at: string) => local(at).slice(0, 10);
const time = (at: string) => local(at).slice(11, 16);
const day = (at: string) => Number(local(at).slice(5, 7)) + ' 月 ' + Number(local(at).slice(8, 10)) + ' 日';

const areas = { draft: '草稿发布', extension: '技能发布', publish: '发布流程', conversation: '对话功能', navigation: '页面跳转',
  access: '访问控制', runtime: '本地运行环境', schedule: '定时任务', notification: '消息推送', knowledge: '知识库' };
const units = { fix: '份修复', analysis: '项技术核查与验证', design: '份设计方案', development: '项开发工作',
  review: '项评审', release: '项发布准备', proposal: '份建议', other: '项其他工作' };
type Kind = WorkFact['kind'];
const modules: [string, Kind[]][] = [
  ['缺陷修复与验证', ['fix']],
  ['技术核查与验证', ['analysis']],
  ['方案设计与开发', ['design', 'development']],
  ['评审与协作', ['review', 'release', 'proposal', 'other']],
];

function summary(p: Period, items: WorkFact[]): Section {
  const { weekly, since, work: w, accepted } = p;
  const when = weekly ? '本周' : '今天';
  const done = items.filter(t => t.accepted);
  const earlier = done.filter(t => t.received < since);
  const current = accepted - earlier.length;
  const asOf = p.asOf ? `截至 ${day(p.asOf)} ${time(p.asOf)}，` : '';
  const first = done.filter(t => t.firstVersion).length;
  const firstPass = first === accepted ? (accepted === 1 ? '，首版通过' : '，均为首版') : first ? `，其中 ${first} 项首版通过` : '';
  if (!items.length && !w.received && !w.children && !w.verified)
    return { title: '任务承接与验收', content: asOf + '没有新接任务，也没有新增的送审、验证通过或人工审阅记录。' };
  const received = w.received ? `SkyCoder 在 ${w.projects} 个项目中新接 ${w.received} 项工作` +
    (current && earlier.length ? `，其中 ${current} 项已通过验收` : '') + '。' : `${when}没有新接单。`;
  let total = accepted ? `${when}共 ${accepted} 项通过人工验收${firstPass}。` : '';
  if (earlier.length) {
    const weekAgo = new Date(Date.parse(since) - 7 * 86_400_000).toISOString();
    const submitted = earlier.every(t => t.sent && t.sent < since && !t.submitted);
    const lastWeek = weekly && new Date(local(since)).getUTCDay() === 1 &&
      earlier.every(t => (submitted ? t.sent! : t.received) >= weekAgo);
    const origin = (lastWeek ? '上周' : '此前') + (submitted ? '送审' : '接手');
    total = current ? `加上${origin}的 ${earlier.length} 项，` + total :
      `负责人验收通过了${origin}的 ${accepted} 项工作${firstPass}。`;
  }
  const details = [
    p.sources.length && p.sources.join('，') + '。',
    w.verified && `${when}有 ${w.verified} 项通过验证。`,
    w.children && `另有 ${w.children} 个协作子任务，不另计交付。`,
  ].filter(Boolean).join('');
  const content = asOf + received + total + (details ? '\n' + details : '');
  return { title: '任务承接与验收', content };
}

// One verdict per check on the exact version accepted by the reviewer, never a count of test cases.
function checkResults(done: WorkFact[]) {
  const passed = done.reduce((n, t) => n + t.checksPassed, 0);
  const failed = done.reduce((n, t) => n + t.checksFailed, 0);
  const unchecked = done.reduce((n, t) => n + t.unchecked, 0);
  const results = [passed && `${passed} 条通过`, failed && `${failed} 条未通过`, unchecked && `${unchecked} 条未验证`].filter(Boolean);
  return results.length ? `验收版本共记录 ${passed + failed + unchecked} 条检查结果，${results.join('，')}。` : '';
}

function topics(tasks: WorkFact[]) {
  const names = [...new Set(tasks.flatMap(t => t.area ? [areas[t.area]] : []))];
  return names.length < 2 ? names.join('') : names.slice(0, -1).join('、') + '和' + names.at(-1);
}

function outcomes(kind: Kind, tasks: WorkFact[]) {
  const done = tasks.filter(t => t.accepted);
  if (!done.length) return '';
  const follow = done.filter(t => t.original && kind === 'analysis').length;
  const topic = topics(done);
  const deliver = kind === 'fix' || kind === 'design' || kind === 'proposal' ? '交付' : '完成';
  const subject = done.length === 1 && topic && (kind === 'design' || kind === 'analysis')
    ? (kind === 'design' ? '份' + topic + '方案' : '项' + topic + '核查')
    : units[kind] + (topic ? '，涉及' + topic : '');
  const result = deliver + ` ${done.length} ${subject}` + (done.length === 1 ? '，已通过验收。' : '，均通过人工验收。');
  const scope = follow === 1 ? topics(done.filter(t => t.original)) : '';
  const detail = scope ? `${scope}的核查包含 1 次对已验收版本的复核。` : `其中 ${follow} 项是对已验收版本的复核。`;
  return result + (follow ? detail : '') + checkResults(done);
}

function outstanding(kind: Kind, tasks: WorkFact[], since: string) {
  const open = tasks.filter(t => !t.accepted);
  const pending = open.filter(t => t.pending);
  const timedOut = open.filter(t => t.timedOut);
  const reviewed = open.filter(t => !t.pending && !t.timedOut && t.reviewed).length;
  const submitted = open.filter(t => !t.pending && !t.reviewed && t.submitted).length;
  const lines: string[] = [];
  if (pending.length) {
    const previous = pending.filter(t => t.pending! < since).length;
    const subject = topics(pending);
    const what = kind === 'analysis' && pending.length === 1 && subject ? '项' + subject + '核查，'
      : units[kind] + (subject ? '涉及' + subject + '，' : '');
    lines.push((tasks.length > open.length ? '另有 ' : '') + `${pending.length} ${what}` +
      (previous === pending.length ? '此前已送审' : '已送审') + '，待负责人验收。' +
      (previous && previous < pending.length ? `其中 ${previous} 项此前已送审。` : ''));
  }
  if (reviewed) lines.push(`${reviewed} ${units[kind]}收到审阅意见，尚未通过验收。`);
  if (submitted) lines.push(`${submitted} ${units[kind]}已送审，暂无验收结论。`);
  if (timedOut.length) {
    const attempts = timedOut.reduce((n, t) => n + t.timedOut, 0);
    const one = timedOut.length === 1 ? timedOut[0] : undefined;
    const subject = one?.designAccepted ? (one.area ? areas[one.area] : '') + '方案对应的开发任务'
      : timedOut.length + ' ' + units[kind];
    lines.push(`${subject}有 ${attempts} 次运行超时，尚未送审。下一步排查超时原因，恢复执行后再验证。`);
  }
  return lines.join('');
}

function elapsed(ms: number) {
  const n = Math.round(ms / 1000);
  return [n >= 3600 && `${Math.floor(n / 3600)} 小时`, Math.floor(n / 60) % 60 && `${Math.floor(n / 60) % 60} 分`,
    n % 60 && `${n % 60} 秒`].filter(Boolean).join(' ');
}

// Submission speed is supporting evidence only on the day both fixes were first sent.
function submissionTime(since: string, tasks: WorkFact[]) {
  const fixes = tasks.filter((t): t is WorkFact & { sent: string } => !!t.sent && t.sent >= since && t.sent >= t.received &&
    (!t.accepted || t.sent <= t.accepted));
  const [a, b] = fixes;
  if (fixes.length !== 2 || !a || !b || a.project !== b.project || a.sent <= b.received) return '';
  const filed = timestamp.safeParse(a.filed).success && timestamp.safeParse(b.filed).success
    && Date.parse(a.filed!) <= Date.parse(a.received) && Date.parse(b.filed!) <= Date.parse(b.received)
    && Date.parse(a.filed!) <= Date.parse(b.filed!);
  const start = filed ? a.filed! : a.received;
  const end = a.sent > b.sent ? a.sent : b.sent;
  const duration = elapsed(Date.parse(end) - Date.parse(start));
  if (!duration || date(start) !== date(end)) return '';
  return `今天送审的 2 份修复，从${filed ? '首张问题单登记' : '接到首张问题单'}到全部送审用时 ${duration}。`;
}

export function workSections(db: Db, p: Period) {
  const items = p.since < p.until ? workFacts(db, p) : [];
  const sections = [summary(p, items)];
  for (const [title, kinds] of modules) {
    const paragraphs: string[] = [];
    for (const kind of kinds) {
      const tasks = items.filter(t => t.kind === kind);
      if (!tasks.length) continue;
      const speed = kind === 'fix' && !p.weekly ? submissionTime(p.since, tasks) : '';
      const text = outcomes(kind, tasks) + outstanding(kind, tasks, p.since) + speed;
      if (text) paragraphs.push(text);
    }
    // Keep each responsibility together without truncating a result at the API's 500-character limit.
    for (const content of paragraphs) {
      const last = sections.at(-1)!;
      if (last.title === title && last.content.length + 1 + content.length <= 500) last.content += '\n' + content;
      else sections.push({ title, content });
    }
  }
  return sections;
}
