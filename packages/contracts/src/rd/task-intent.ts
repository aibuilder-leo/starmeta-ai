/** Only the user's clear limits narrow the operation. A suggestion is not permission to dispatch. */
export function requestsReadOnly(value: string) {
  const text = value.replace(/\s+/gu,'');
  return /(?:不要|不用|无需|禁止|不允许|不能|不准|别|不)(?:做任何|直接|去|实际|再)?(?:改动|修改|改写|更改|动|写|改)(?:任何|项目|仓库|现有|我的|源)*代码(?!格式|风格|路径|注释)|只(?:给|出|提供|需要)(?:分析|排查|修复|优化|改进)?(?:建议|结论|分析报告|报告)|(?:^|[，,。！!])(?:请|先)?只(?:做)?(?:读分析|读排查|分析|调研|排查|检查)(?!.*(?:然后|之后|再)(?:实现|开发|修复|修改))/u.test(text);
}

export function analysisThenBuild(value: string) {
  return /先(?:分析|排查|定位|梳理|调研).{0,120}?(?:再|然后|之后)(?:帮我|进行|动手)?(?:修复|改动|修改|实现|开发|重构|补(?:上|充)?(?:回归)?测试)/u.test(value.replace(/\s+/gu,''));
}
