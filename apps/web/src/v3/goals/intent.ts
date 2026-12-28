import { analysisThenBuild, requestsReadOnly, type GoalBrief } from '@starmeta-ai/contracts/rd/browser';

const week = '日一二三四五六';
export function localDate(time:number) {
  return new Date(time-new Date(time).getTimezoneOffset()*60000).toISOString().slice(0,16);
}

/** Present suggestions before the owner confirms. Never treat text as authority to change permissions. */
export function goalIntent(text:string, now=Date.now()) {
  const input=text.trim();
  const mode:GoalBrief['mode']=requestsReadOnly(input) ? 'analysis' : analysisThenBuild(input) ? 'delivery' :
    /只读|只分析|调研|不要改|不改代码|不(?:要)?修复|先分析/.test(input) ? 'analysis' :
    /Galaxy|缺陷治理|[Pp][01].*(?:问题|缺陷|修复|提测)/i.test(input) ? 'galaxy' :
      /修复|开发|新增|修改|实现|重构|补充测试/.test(input) ? 'delivery' : 'analysis';
  const p0=/P0/i.test(input),p1=/P1/i.test(input);
  const priorities:Array<'P0'|'P1'>=p0===p1||/P1\s*(?:以上|及以上)/i.test(input)?['P0','P1']:p0?['P0']:['P1'];
  return {mode,priorities,...goalTiming(input,now)};
}

function number(raw:string) {
  const digits = '零一二三四五六七八九';
  const value = raw.replace('两','二').replace('〇','零');
  if (/^\d+$/.test(value)) return Number(value);
  if (!value.includes('十')) return digits.indexOf(value);
  const [left,right] = value.split('十');
  return (left ? digits.indexOf(left) : 1)*10 + (right ? digits.indexOf(right) : 0);
}

const clock = /(上午|早上|早晨|中午|下午|晚上|晚间|凌晨)?\s*([\d一二两三四五六七八九十零]{1,3})\s*(?:[:：]\s*(\d{1,2})|[点时]\s*(半|一刻|三刻|[\d一二三四五六七八九十零]{1,3}分?)?)/u;
function readClock(match:RegExpExecArray) {
  const period = match[1];
  let hour = number(match[2]!);
  const part = match[4]?.replace('分','');
  const minute = match[3] ? Number(match[3]) : !part ? 0 :
    part==='半'?30:part==='一刻'?15:part==='三刻'?45:number(part);
  if (period && /下午|晚上|晚间/.test(period) && hour<12) hour+=12;
  if (period==='中午' && hour<6) hour+=12;
  if (period && /凌晨|上午|早上/.test(period) && hour===12) hour=0;
  if (hour<0 || hour>=24 || minute<0 || minute>=60) return null;
  return [hour,minute].map(n=>String(n).padStart(2,'0')).join(':');
}
function weekdayIndex(raw:string) { return week.indexOf(raw==='天'?'日':raw); }

type Timing = Pick<GoalBrief,'report'|'reportTime'|'reportWeekday'> & {
  deadline:string; chooseReport?:boolean; chooseDeadline?:boolean;
};

function isReportRequest(before:string, phrase:string, after:string) {
  const quoted=/[“「"‘]$/u.test(before) && /^[”」"’]/u.test(after);
  const declined=/(?:不用|无需|不需要|不要|别再?|取消掉?|停止)$/u.test(before);
  const topic=/(?:识别|解析|匹配|什么是|为什么要?|是否(?:需要|要)?|请问(?:一下)?|(?:如何|怎么)(?:设置|开启|安排)?)$/u.test(before);
  const subject=/^的(?:识别|解析|匹配|逻辑|规则|功能|要求|规定|含义|设置|流程|格式|模板)/u.test(after);
  const request=/(?:请|请你|麻烦|记得|改成|安排)$/u.test(before);
  const question=/^(?:(?:是|有|要|应该|需要)?(?:什么|怎么|如何|哪些|为什么)|[^，,。；;？！!?]{0,16}(?:吗|呢|[?？]))/u.test(after);
  if (quoted || declined || topic || subject || (!request && question)) return false;
  // For a bare cycle such as “每周一” look for a report verb in the same clause.
  const report=/汇报|报告|[日周]报|同步|报进度|上报/u;
  if (report.test(phrase)) return true;
  const punctuation=/[，,。；;？！!?]/u;
  return report.test(before.split(punctuation).at(-1)!) || report.test(after.split(punctuation,1)[0]!);
}

// Consume reporting dates and clocks together. In particular, a second reporting weekday
// must never become the deadline, even when the cadence needs manual confirmation.
function separateReports(input:string,hint:Timing) {
  let schedule=input.replace(/\s+/gu,' ').replace(/明早/g,'明天早上').replace(/明晚/g,'明天晚上').replace(/今晚/g,'今天晚上')
    .replace(/早(?=[\d一二两三四五六七八九十])/gu,'早上').replace(/晚(?=[\d一二两三四五六七八九十])/gu,'晚上')
    .replace(/每个?(?:周|星期)\s*(?:固定(?:在)?(?:周|星期)?)?/gu,'每周')
    .replace(/每周([1-7])(?![\d:：点时])/gu,(_,n:string)=>'每周'+week[Number(n)%7]);
  const cycles=/每周([一二三四五六日天])?|每天|每日|日报|周报|每月(?:[\d一二三四五六七八九十]+[号日])?|每个?工作日|隔周[一二三四五六日天]?|每[两二三四五六七八九十\d]+(?:周[一二三四五六日天]?|天|日)/gu;
  const reportDay=/((?:本|下|这)?(?:周|星期)([一二三四五六日天])|[今明后]天)/u;
  const action='\\s*(?:'+clock.source+')?\\s*(?:向我|给我|跟我)?(?:汇报|同步进度|同步进展)(一次)?';
  // A schedule being discussed or declined is neither a subscription nor a deadline.
  // Remove only that phrase so a separate instruction in the same sentence still applies.
  const time='\\s*(?:'+clock.source+')?\\s*';
  const when='(?:'+cycles.source+'|'+reportDay.source+')'+time;
  const mention='(?:的|需要|要不要|需不需要|要|是否|应该|会|没有|没)?(?:自动)?(?:向我|给我|跟我)?'+
    '(?:汇报(?:进展|进度)?|同步进度|同步进展|(?:发|发送|收到|没收到|没有收到)?[日周]报)(?:一次)?';
  const phrase='(?:'+when+mention+'|日报|周报)';
  const references=new RegExp(phrase+'(?:\\s*[和与跟]\\s*'+phrase+')?|(?:'+cycles.source+')'+time,'gu');
  for (const part of [...schedule.matchAll(references)].reverse()) {
    const left=schedule.slice(0,part.index), right=schedule.slice(part.index+part[0].length);
    if (!isReportRequest(left.trimEnd(),part[0],right.trimStart())) schedule=left+' '+right;
  }
  // A report name can describe an already specified cadence (“每周一发周报”).
  const matches=[...schedule.matchAll(cycles)].filter(part=>
    !(part[0]==='周报' && schedule.includes('每周')) && !(part[0]==='日报' && /每天|每日/.test(schedule)));
  if (matches.length>1) hint.chooseReport=true;
  for (const cycle of matches.reverse()) {
    const daily=/每天|每日|日报/.test(cycle[0]);
    if (!daily && !/每周|周报/.test(cycle[0])) hint.chooseReport=true;
    hint.report=daily?'daily':'weekly';
    if (cycle[1]) hint.reportWeekday=weekdayIndex(cycle[1]);
    let end=cycle.index+cycle[0].length;
    const more=cycle[1] && /^(?:(?:\s*[、和至到~-]\s*(?:周|星期)?[一二三四五六日天])|[一二三四五六日天](?![点时十]))+/u.exec(schedule.slice(end));
    if (more) {hint.chooseReport=true;end+=more[0].length;}
    const rest=schedule.slice(end);
    const match=clock.exec(rest);
    if (match && /^\s*(?:(?:的|在|于|北京时间|汇报|同步|报告)\s*)*$/.test(rest.slice(0,match.index))) {
      const value=readClock(match);
      if(value) hint.reportTime=value;
      else hint.chooseReport=true;
      end+=match.index+match[0].length;
    } else if (/^\s*(?:上午|下午|早上|中午|晚上|凌晨)/u.test(rest)) hint.chooseReport=true;
    schedule=schedule.slice(0,cycle.index)+' '+schedule.slice(end);
  }
  // “周一汇报” can be prefilled. A one-off date has no equivalent recurring schedule.
  const dated=new RegExp(reportDay.source+action,'gu');
  return schedule.replace(dated,(phrase:string,day:string,weekday?:string)=>{
    if (matches.length || hint.report!=='changes' || !weekday || /^(?:本|下|这)/.test(day) || phrase.endsWith('一次'))
      hint.chooseReport=true;
    else {
      hint.report='weekly';
      hint.reportWeekday=weekdayIndex(weekday);
      const match=clock.exec(phrase.slice(day.length));
      if (match) {
        const value=readClock(match);
        if (value) hint.reportTime=value;
        else hint.chooseReport=true;
      }
    }
    return ' ';
  });
}

function goalTiming(input:string,now:number):Timing {
  const hint:Timing = {report:'changes',deadline:''};
  const schedule=separateReports(input,hint);
  const count=/(?<![\d一二三四五六七八九十])([1-9]\d?|一|两|二|三|四|五|六|七|八|九|十)\s*(个?星期|周|天)/.exec(schedule);
  const weekday=/(本|这|下)?(?:周|星期)([一二三四五六日天])/.exec(schedule);
  const calendar=/(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})(?:日|号)?/u.exec(schedule);
  const match=clock.exec(schedule);
  const explicit=match && readClock(match);
  const beijing=schedule.includes('北京时间');
  const local=new Date(now);
  const source=beijing?new Date(now+8*3600000):local;
  // Perform calendar arithmetic without adding 24h to a local instant across a DST change.
  const t=new Date(Date.UTC(beijing?source.getUTCFullYear():local.getFullYear(),beijing?source.getUTCMonth():local.getMonth(),
    beijing?source.getUTCDate():local.getDate(),explicit?Number(explicit.slice(0,2)):17,explicit?Number(explicit.slice(3)):0));
  const offset=(t.getUTCDay()+6)%7;
  const instant=()=>beijing?t.getTime()-8*3600000:
    new Date(t.getUTCFullYear(),t.getUTCMonth(),t.getUTCDate(),t.getUTCHours(),t.getUTCMinutes()).getTime();
  let days:number|undefined;
  if (calendar) {
    t.setUTCFullYear(Number(calendar[1]??t.getUTCFullYear()),Number(calendar[2])-1,Number(calendar[3]));
    if (t.getUTCMonth()!==Number(calendar[2])-1 || t.getUTCDate()!==Number(calendar[3])) return {...hint,chooseDeadline:true};
    if (!calendar[1] && instant()<=now) t.setUTCFullYear(t.getUTCFullYear()+1);
    days=0;
  } else if (weekday) {
    days=(weekdayIndex(weekday[2]!)+6)%7-offset;
    t.setUTCDate(t.getUTCDate()+days);
    days=weekday[1]==='下'||(!weekday[1] && instant()<=now)?7:0;
  } else if (count) days=number(count[1]!)*(count[2]==='天'?1:7);
  else if (schedule.includes('后天')) days=2;
  else if (schedule.includes('明天')) days=1;
  else if (schedule.includes('今天')) days=0;
  else if (/(?:本周|这周)(?:内|结束前|末前)/.test(schedule)) days=6-offset;
  if (days===undefined) return match && /截止|之前|前完成/.test(schedule) ? {...hint,chooseDeadline:true} : hint;
  t.setUTCDate(t.getUTCDate()+days);
  const deadline=localDate(instant());
  if ((match && !explicit) || (!beijing && deadline!==t.toISOString().slice(0,16)) ||
      (!match && /上午|下午|早上|中午|晚上|凌晨/u.test(schedule))) return {...hint,chooseDeadline:true};
  return {...hint,deadline};
}
