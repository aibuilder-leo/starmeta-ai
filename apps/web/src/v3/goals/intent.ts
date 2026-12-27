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
  const report:GoalBrief['report']=/每天|每日|日报/.test(input)?'daily':/每周|周报/.test(input)?'weekly':'changes';
  const schedule=input.replace(/每(?:个?星期|周)[一二三四五六日天]?|每天|每日/g,'');
  const count=/(?<![\d一二三四五六七八九十])([1-9]\d?|一|两|二|三|四|五|六|七|八|九|十)\s*(个?星期|周|天)/.exec(schedule);
  const weekday=/(本|这|下)?(?:周|星期)([一二三四五六日天])/.exec(schedule);
  const t=new Date(now);
  t.setHours(17,0,0,0);
  const offset=(t.getDay()+6)%7;
  let days:number|undefined;
  if (weekday) {
    const weekdayIndex=(week.indexOf(weekday[2]==='天'?'日':weekday[2]!)+6)%7;
    days=weekdayIndex-offset;
    const match=new Date(t);
    match.setDate(match.getDate()+days);
    if (weekday[1]==='下'||(!weekday[1] && match.getTime()<=now)) days+=7;
  } else if (count) {
    const n=Number(count[1]) || '零一二三四五六七八九十'.indexOf(count[1]!.replace('两','二'));
    days=n*(count[2]==='天'?1:7);
  } else if (schedule.includes('明天')) days=1;
  else if (schedule.includes('今天')) days=0;
  else if (/(?:本周|这周)(?:内|结束前|末前)/.test(schedule)) days=6-offset;
  if (days!==undefined) t.setDate(t.getDate()+days);
  const deadline=days===undefined ? '' : localDate(t.getTime());
  return {mode,report,priorities,deadline};
}
