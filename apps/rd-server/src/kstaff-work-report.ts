import { z } from 'zod';
import type { Db } from './db';
import { proposedLessons, workFacts, type WorkFact, type WorkWindow } from './kstaff-work-facts';

type Section = { title: string; content: string };
interface Period extends WorkWindow {
  weekly: boolean;
  asOf?: string;
  work: { received: number; projects: number; verified: number; children: number };
  sources: string[];
  reviewed: number;
  accepted: number;
}
const units = { fix: '份修复', analysis: '份核查报告', design: '份方案', development: '项开发工作',
  review: '项评审', release: '项发布准备', proposal: '份建议', other: '项其他工作' };
const areas = { draft: '草稿发布', extension: '技能发布', publish: '发布流程', conversation: '对话功能', navigation: '页面跳转',
  access: '访问控制', runtime: '运行环境', schedule: '定时任务' };
const timestamp = z.iso.datetime();
const local = (at: string) => new Date(Date.parse(at) + 8 * 3600_000).toISOString();
const date = (at: string) => local(at).slice(0, 10);
const time = (at: string) => local(at).slice(11, 16);
const day = (at: string) => Number(local(at).slice(5, 7)) + ' 月 ' + Number(local(at).slice(8, 10)) + ' 日';

function groups(items: WorkFact[]) {
  return (Object.keys(units) as WorkFact['kind'][]).flatMap(kind => {
    const count = items.filter(t => t.kind === kind).length;
    return count ? [`${count} ${units[kind]}`] : [];
  });
}

function lead(p: Period, items: WorkFact[], done: WorkFact[]): Section {
  const { weekly, work: w, since, accepted, reviewed } = p;
  const when = weekly ? '本周' : '今天';
  const prior = done.filter(t => t.received < since);
  const lastWeek = new Date(Date.parse(since) - 7 * 86_400_000).toISOString();
  const from = weekly && new Date(local(since)).getUTCDay() === 1 && prior.every(t => t.received >= lastWeek) ? '上周' : '此前';
  const types = groups(done);
  const submitted = items.filter(t => t.submitted).length;
  const prefix = p.asOf ? `截至 ${day(p.asOf)} ${time(p.asOf)}，` : '';
  const newWork = w.received ? `SkyCoder 在 ${w.projects} 个项目中新接 ${w.received} 项工作` +
    (accepted > prior.length ? `，其中 ${accepted - prior.length} 项已通过验收` : '') + '。' : `${when}没有新接单。`;
  const activity = [accepted && submitted && `${submitted} 项送审`, (w.received || submitted || accepted) && w.verified && `${w.verified} 项通过验证`,
    reviewed > accepted && `${reviewed - accepted} 项收到审阅意见，尚未通过验收`].filter(Boolean);
  const details = [p.sources.length && p.sources.join('，') + '。', activity.length && activity.join('，') + '。',
    w.children && `另有 ${w.children} 个协作子任务，不单独计入交付数。`].filter(Boolean).join('');
  let title: string, result: string;
  if (done.length) {
    const first = done.every(t => t.firstVersion) ? (accepted === 1 ? '，首版通过' : '，首版全部通过') : '';
    const sentBefore = prior.every(t => !t.submitted && t.sent && t.sent < since && (from !== '上周' || t.sent >= lastWeek));
    if (weekly) {
      title = prior.length ? `本周通过 ${accepted} 项，${prior.length} 项来自${from}` : `本周有 ${accepted} 项工作通过验收`;
      const older = prior.length ? `${accepted > prior.length ? '另有 ' : ''}${prior.length} 项是${from}${sentBefore ? '送审' : '接手'}、本周验收的。` : '';
      result = newWork + older + `负责人验收了 ${types.join('、')}${first}。`;
    } else {
      title = types.length <= 2 ? types.join('和 ') + '通过验收' : `今天有 ${accepted} 项工作通过验收`;
      const sameTime = done.every(t => time(t.accepted!) === time(done[0]!.accepted!));
      const at = sameTime && !p.asOf ? time(done[0]!.accepted!) + '，' : '';
      const earlier = prior.length === accepted && sentBefore;
      const older = !earlier && prior.length ? `其中 ${prior.length} 项是此前${sentBefore ? '送审' : '接手'}的。` : '';
      const names = types.length <= 2 ? `${accepted} 项工作` : types.join('、');
      const topics = [...new Set(done.flatMap(t => t.kind === 'fix' && t.area ? [areas[t.area]] : []))];
      const scope = topics.length > 1 ? `修复涉及${topics.slice(0, -1).join('、')}和${topics.at(-1)}。` : '';
      result = `${at}负责人验收了${earlier ? '此前送审的' : ''} ${names}${first}。` + older + scope + newWork;
    }
  } else if (!w.received && !submitted && !w.verified && !details) {
    return { title: `${when}没有新增交付`, content: prefix + '没有新接任务，也没有新增的送审、验证通过或人工审阅记录。' };
  } else {
    title = submitted ? `${when}送审 ${submitted} 项工作` : w.received ? `${when}新接 ${w.received} 项工作`
      : w.verified ? `${w.verified} 项工作通过验证` : reviewed ? `${reviewed} 项工作收到审阅意见` : `新增 ${w.children} 项协作任务`;
    result = newWork;
  }
  return { title, content: prefix + result + (details ? '\n' + details : '') };
}

function elapsed(ms: number) {
  const n = Math.round(ms / 1000);
  return [n >= 3600 && `${Math.floor(n / 3600)} 小时`, Math.floor(n / 60) % 60 && `${Math.floor(n / 60) % 60} 分`,
    n % 60 && `${n % 60} 秒`].filter(Boolean).join(' ');
}

// Compare the first submissions of two overlapping fixes in one project. Filing time is usable only
// for a matching, unmodified intake snapshot. Otherwise name the actual intake, never estimated labor.
function example(p: Period, items: WorkFact[]): Section | undefined {
  type Sent = WorkFact & { sent: string };
  const fixes = items.filter((t): t is Sent => t.kind === 'fix' && !!t.sent && t.sent >= t.received &&
    (t.sent >= p.since || !!t.accepted) && (!t.accepted || t.sent <= t.accepted));
  const previous = new Map<string, Sent>();
  for (const b of fixes) {
    const a = previous.get(b.project);
    previous.set(b.project, b);
    if (!a || a.sent <= b.received) continue;
    const filed = timestamp.safeParse(a.filed).success && timestamp.safeParse(b.filed).success
      && Date.parse(a.filed!) <= Date.parse(a.received) && Date.parse(b.filed!) <= Date.parse(b.received)
      && Date.parse(a.filed!) <= Date.parse(b.filed!);
    const start = filed ? a.filed! : a.received;
    const end = a.sent > b.sent ? a.sent : b.sent;
    const duration = elapsed(Date.parse(end) - Date.parse(start));
    if (!duration || date(start) !== date(end)) continue;
    const topics = a.area && b.area && a.area !== b.area ? `${areas[a.area]}和${areas[b.area]}的修复` : '两份修复';
    const overlap = elapsed(Date.parse(a.sent) - Date.parse(b.received));
    const middle = overlap ? `${local(b.received).slice(11, 19)}，SkyCoder 接下第二张单。又过了 ${overlap}，第一份修复才送审。`
      : '第一份修复还没送审，SkyCoder 就接下了第二张单。';
    const approved = a.accepted && b.accepted && date(a.accepted) === date(b.accepted)
      ? `${day(a.accepted)}，两份修复都通过了人工验收。` : '';
    return { title: `${duration}，两份修复送审`,
      content: `${day(start)} ${local(start).slice(11, 19)}，${filed ? 'Galaxy 收到第一张问题单' : 'SkyCoder 接下第一张问题单'}。` +
        middle + `到 ${local(end).slice(11, 19)}，${topics}都已送审。${approved}` };
  }
  const fix = fixes.find(t => t.accepted) ?? fixes[0];
  if (fix) {
    const name = fix.area ? areas[fix.area] : '问题';
    const sentDay = date(fix.received) === date(fix.sent) ? '' : day(fix.sent) + ' ';
    return { title: `${name}修复${fix.accepted ? '通过验收' : '已送审'}`,
      content: `SkyCoder 在 ${day(fix.received)} ${time(fix.received)} 接到问题单，${sentDay}${time(fix.sent)} 送审。` +
        (fix.accepted ? `负责人于 ${day(fix.accepted)} ${time(fix.accepted)} 验收通过。` : '') };
  }
}

function nextSteps(items: WorkFact[], since: string) {
  const pending = items.filter(t => t.pending);
  const timedOut = items.filter(t => t.timedOut);
  const content: string[] = [];
  let title = '';
  if (timedOut.length) {
    const task = timedOut[0]!;
    const handoff = timedOut.length === 1 && task.designAccepted;
    title = handoff ? `${task.area ? areas[task.area] : ''}方案已通过，开发待完成` : `${timedOut.length} 项工作运行超时`;
    content.push(handoff
      ? `${day(handoff)} ${time(handoff)}，负责人通过了方案。后续开发${task.timedOut > 1 ? '有 ' + task.timedOut + ' 次运行超时' : '运行超时'}，还没能送审。` +
        '下一步先排查超时原因，完成开发和回归测试后再送审。'
      : '最近一次执行超时。先确认超时原因，恢复执行后再核对结果。');
  }
  if (pending.length) {
    const one = pending.length === 1 ? pending[0]! : null;
    title ||= one?.kind === 'analysis' ? '还有 1 份报告待审' : `还有 ${pending.length} 项待审`;
    if (one?.area && one.kind === 'analysis') {
      content.push(`${areas[one.area]}核查报告已于 ${day(one.pending!)}送审，等待负责人确认。`);
    } else {
      const previous = pending.filter(t => t.pending! < since).length;
      content.push(groups(pending).join('、') + '等待负责人验收。' +
        (previous ? `其中 ${previous} 项是此前送审的。` : ''));
    }
  }
  return title ? { title, content: content.join('') } : undefined;
}

export function workSections(db: Db, p: Period) {
  const items = p.since < p.until ? workFacts(db, p) : [];
  const done = items.filter(t => t.accepted);
  const sections = [lead(p, items, done)];
  const story = example(p, items);
  if (story) sections.push(story);
  const follow = done.find(t => t.original && t.kind === 'analysis');
  if (follow) {
    const end = date(follow.original!) === date(follow.accepted!) ? '' : day(follow.accepted!) + ' ';
    sections.push({ title: '同一个问题，为什么有两份报告？',
      content: `一份是初次核查，一份是后续复核。${day(follow.original!)} ${time(follow.original!)}，负责人通过了第一份报告。` +
        `团队据此发起复核，第二份报告在 ${end}${time(follow.accepted!)} 通过验收。` });
  }
  const lessons = proposedLessons(db, p);
  const todo = nextSteps(items, p.since);
  if (lessons) {
    const note = `SkyCoder 提出了 ${lessons} 条复盘建议，供负责人判断哪些做法值得沿用。`;
    if (todo && !items.some(t => t.timedOut)) todo.content += note;
    else if (sections[0]!.content.length + note.length <= 500) sections[0]!.content += note;
    else sections.push({ title: '复盘建议', content: note });
  }
  if (todo) sections.push(todo);
  return sections;
}
