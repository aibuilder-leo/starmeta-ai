import type { WebControl, WebFrame, WebMap, WebRoute, WebRun, WebScene, WebSurvey, WebWalk } from '@starmeta-ai/contracts/rd/browser';

export const states = {
  pass: '走查通过', fail: '发现差异', captured: '已实拍', unseen: '待验证', blocked: '受阻', restricted: '受限', observed: '仅观察',
};
export type Item = {
  id: string; area: string; title: string; status: keyof typeof states;
  frames: WebFrame[]; route?: WebRoute; walk?: WebWalk; scene?: WebScene; restricted?: WebControl;
};

function group(route: WebRoute, survey: WebSurvey) {
  const controls = route.actions.map(([key]) => survey.controls.find(c => c.key === key)!);
  return route.area || controls.find(c => c.group)?.group || controls.find(c => c.role === 'combobox')?.name ||
    controls.find(c => c.role === 'textbox')?.name || (controls[0]?.role === 'link' ? '页面导航' : '交互入口');
}

// Keep the graph tied to the selected run. Only the summary combines
// batches, and the newest attempt supersedes earlier passes for that route.
export function coverage(map: WebMap, current: WebRun, history: WebRun[]) {
  if (!current.worker || !current.scope.length || current.sha !== map.sha) return [];
  const batches = [current, ...history].filter(r => r.projectId === map.projectId &&
    r.mapRevision === map.revision && r.sha === map.sha && r.environment === current.environment &&
    r.worker === current.worker && r.source === current.source);
  return map.routes.flatMap(route => {
    const run = batches.find(r => r.scope.includes(route.id));
    if (!run) return [];
    const passed = run.status === 'passed' && !run.candidates.length && run.passes.some(p =>
      p.phase === 'walk' && p.sha === map.sha && p.walks.some(w => !w.variant &&
        w.route === route.id && w.outcome === 'pass'));
    return [{ route, run, passed }];
  });
}

export function pathItems(survey: WebSurvey, run?: WebRun, map?: WebMap): Item[] {
  const entry: WebFrame = { at: run?.passes.find(p => p.phase === 'discover')?.startedAt ?? map?.at ?? run?.startedAt ?? '',
    ...(survey.http ? { action: '读取本次服务的接口声明', http: survey.http } :
      { action: '打开隔离预览', image: survey.entry }), observations: [] };
  const walks = map && run?.mapRevision === map.revision ? run.passes.filter(p => p.phase !== 'preview').flatMap(p => p.walks) : [];
  const items: Item[] = [];
  const visited = new Set<string>();
  for (const route of map?.routes ?? []) {
    const walk = walks.findLast(w => w.route === route.id && !w.variant);
    const sample = map?.samples?.find(w => w.route === route.id);
    const capture = walk ?? sample;
    const accepted = walk && (run?.status === 'passed' || run?.status === 'review');
    const status = capture?.outcome === 'blocked' ? 'blocked' : capture?.outcome === 'fail' ? 'fail' :
      accepted ? 'pass' : capture ? 'captured' : 'unseen';
    if (capture && capture.frames.length > 1) visited.add(route.actions[0]![0]);
    items.push({ id: route.id, title: route.title, area: group(route, survey), status, route, walk: capture,
      frames: capture?.frames ?? [entry] });
  }
  const find = (key?: string) => survey.controls.find(c => c.key === key);
  for (const scene of survey.scenes ?? []) {
    const via = find(scene.via);
    if (!via) continue;
    if (!visited.has(via.key)) items.push({ id: 's' + via.key, area: via.name,
      title: scene.title === via.name ? '查看 · ' + via.name : scene.title,
      status: 'observed', frames: [entry, scene.frame], scene });
    for (const step of scene.next ?? []) {
      if (map?.routes.some(r => r.actions.some(([k]) => k === step.key))) continue;
      items.push({ id: 'n' + step.key, area: via.name, title: step.frame.action.replace(/^(?:点击|选择) · /, ''),
        status: 'observed', frames: [entry, scene.frame, step.frame], scene });
    }
  }
  if (survey.http && !items.length) items.push({ id: 'entry', area: '接口声明', title: '读取 OpenAPI', status: 'observed', frames: [entry] });
  if (!items.length) items.push({ id: 'entry', area: '网页入口', title: '打开首页', status: 'observed', frames: [entry] });
  const seen = new Set<string>();
  for (const restricted of survey.controls.filter(c => c.blocked)) {
    const area = find(restricted.after)?.name ?? (restricted.role === 'link' ? '链接与下载' : '受限操作');
    const scene = survey.scenes?.find(s => s.via === restricted.after);
    const key = JSON.stringify([area, restricted.name, restricted.role]);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ id: 'r' + restricted.key, title: restricted.name, area, status: 'restricted', restricted,
      frames: scene ? [entry, scene.frame] : [entry] });
  }
  return items;
}
