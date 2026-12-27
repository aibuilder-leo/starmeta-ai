import type { DelegatedGoal, GoalBrief } from '@starmeta-ai/contracts/rd';

const segmenter = new Intl.Segmenter('zh',{granularity:'word'});
const generic = new Set(['检查','新增','修复','开发','验证','用户','问题','任务','本次','回归','项目','目标','通过','需要','代码','测试','结果','再次','交付','分析']);
function terms(text:string) {
  return new Set([...segmenter.segment(text.toLowerCase())].flatMap(({isWordLike,segment}) =>
    isWordLike && segment.length>=2 && !generic.has(segment) ? [segment] : []));
}

// Input has already been filtered by owner, current grants, and the validity of the last evidence.
// Preserve reverse confirmation order for ties. Never retrieve an unrelated lesson just to fill a slot.
export function relevantLessons(brief:GoalBrief, history:DelegatedGoal[]) {
  // The form pre-fills the same acceptance text for unrelated work in each mode.
  // Match the new subject, never the presence of that shared text.
  const wanted=terms(brief.objective+' '+(brief.metric?.label??''));
  return history.flatMap(goal=>{
    const b=goal.brief;
    if (!goal.review?.learnedAt || goal.state!=='achieved' || goal.simulated || b.employeeId!==brief.employeeId ||
      b.projectId!==brief.projectId || b.mode!==brief.mode) return [];
    const relevant=terms([b.objective,b.metric?.label,goal.review.lesson].join(' '));
    const hits=[...wanted].filter(word=>relevant.has(word));
    const exact=brief.objective===b.objective ||
      (brief.galaxy && brief.galaxy.requirement===b.galaxy?.requirement);
    if (!exact && hits.length<2 && !hits.some(word=>word.length>=4)) return [];
    return [{goal,score:(exact?100:0)+hits.length}];
  }).sort((a,b)=>b.score-a.score).slice(0,3).map(item=>item.goal);
}
