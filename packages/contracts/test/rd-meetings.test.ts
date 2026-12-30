import { expect, it } from 'vitest';
import { MyHistoryQuery, WpsReadRequest, WpsMeetingEntry, WpsMeetingGrant, WpsMeetingOffer } from '../src/rd';
import { MeetingActionPatch, MeetingCitation, MeetingInput, MeetingListQuery, MeetingPending, MeetingStatusQuery, meetingProgress, WpsGatewayRpc, wpsMentionIntent, wpsMinutesCommand, wpsPendingMeetings, WpsResourceId } from '../src/rd';

it('binds host authorization to an existing private confirmation, never a browser-selected resource', () => {
  const form = { projectId: 'project', confirmation: 'ff518Cd2', kind: 'minutes', code: 'temporary' };
  expect(WpsMeetingGrant.parse(form).confirmation).toBe('FF518CD2');
  for (const diff of [{ confirmation: '' }, { meetingId: 'other' }, { hostId: 'other' }, { resource: {} }, { kind: 'other' }])
    expect(WpsMeetingGrant.safeParse({ ...form, ...diff }).success).toBe(false);
  const info = { meetingId: 'm', hostId: 'u', endedAt: 123 };
  expect(WpsMeetingOffer.parse({ ...info, subject: 'test', resource: null }).resource).toBeNull();
  expect(WpsGatewayRpc.transcript.input.safeParse({ meetingId: 'm', hostId: 'u', resource: null }).success).toBe(false);
  const input = { ...info, kind: 'minutes', code: 'single-use' };
  expect(WpsGatewayRpc.hostTranscript.input.parse(input)).toEqual(input);
  expect(WpsGatewayRpc.hostTranscript.input.safeParse({ ...input, endedAt: 0 }).success).toBe(false);
  expect(WpsGatewayRpc.hostTranscript.output.safeParse({ status: 'forbidden', text: 'no' }).success).toBe(false);
  expect(WpsGatewayRpc.hostTranscript.output.safeParse({ status: 'ready', text: 'text', truncated: false, token: 'x' }).success).toBe(false);
  expect(WpsGatewayRpc.meetings.input.safeParse({ known: [], sinceMs: -1 }).success).toBe(false);
});

it('limits meeting launch to the WPS web app and a project-only HTTPS destination', () => {
  const target = 'https://wps.example.test/?wps=1#/v3/meetings/prj_one?shell=3';
  const link = (url: string) => 'ksoxz://xz.wps.cn/webapp?app_id=app&mode=window&url=' + encodeURIComponent(url);
  expect(WpsMeetingEntry.parse({ launch: null }).launch).toBeNull();
  for (const path of ['/', '/starmeta/']) {
    const launch = link(target.replace('/?wps', path + '?wps'));
    expect(WpsMeetingEntry.parse({ launch }).launch).toBe(launch);
  }
  for (const path of ['/a/b/', '/a/../', '/%2f/', '/readyz/', '/bad', '//']) {
    expect(WpsMeetingEntry.safeParse({ launch: link(target.replace('/?wps', path + '?wps')) }).success).toBe(false);
  }
  for (const launch of [target, link(target.replace('https:', 'http:')), link(target + '&code=x'),
    link(target.replace('meetings', 'admin')), link(target).replace('xz.wps.cn', 'invalid.test'), link(target) + '&url=x']) {
    expect(WpsMeetingEntry.safeParse({ launch }).success).toBe(false);
  }
});

it('accepts only internal note references and never accepts knowledge consent from a pasted note', () => {
  const noteId = 'cabdb5ce-fb73-4be6-ad1b-908e5b111680';
  expect(MeetingListQuery.safeParse({ projectId: 'p', noteId }).success).toBe(true);
  expect(MeetingCitation.safeParse({ noteId: 'https://example.org', title: 'demo', locator: '决定 1' }).success).toBe(false);
  expect(MeetingInput.safeParse({ projectId: 'p', title: 'demo', text: 'x', requestId: 'r', includeInKnowledge: true }).success).toBe(false);
});

it('keeps the transcript and identity out of background progress checks', () => {
  const query = { projectId: 'p', requestId: 'r' };
  const form = { ...query, title: '例会', text: '下周试用' };
  expect(MeetingStatusQuery.parse(query)).toEqual(query);
  expect(MeetingStatusQuery.safeParse(form).success).toBe(false);
  expect(MeetingStatusQuery.safeParse({ ...query, userId: 'other' }).success).toBe(false);
  expect(MeetingPending.safeParse({ state: 'pending', requestId: 'r', text: 'secret' }).success).toBe(false);
});

it('counts closure without dropped items and treats only past due dates as overdue', () => {
  const action = (state: 'open' | 'doing' | 'done' | 'dropped', due: string | null = null) => ({ state, due });
  expect(meetingProgress([action('open', '2026-12-21'), action('doing', '2026-12-22'), action('done', '2026-12-01'), action('dropped', '2026-12-01')], '2026-12-22'))
    .toEqual({ total: 3, done: 1, overdue: 1 });
  expect(MeetingActionPatch.safeParse({ expectedVersion: 1 }).success).toBe(false);
  expect(MeetingActionPatch.safeParse({ expectedVersion: 1, state: 'doing' }).success).toBe(false);
  expect(MeetingActionPatch.safeParse({ expectedVersion: 1, due: '2026-13-40' }).success).toBe(false);
});

it('recognises only a whole minutes command, never a request about the minutes feature', () => {
  expect(wpsPendingMeetings({ chatType: 'p2p', text: '待确认会议' })).toBe(true);
  for (const role of ['primary', 'secondary'] as const) {
    expect(wpsPendingMeetings({ chatType: 'p2p', text: '待确认会议' }, role)).toBe(role === 'primary');
    expect(wpsPendingMeetings({ chatType: 'p2p', text: '预发待确认会议' }, role)).toBe(role === 'secondary');
    expect(wpsPendingMeetings({ chatType: 'group', text: '预发待确认会议' }, role)).toBe(false);
  }
  expect(wpsPendingMeetings({ chatType: 'group', text: '待确认会议' })).toBe(false);
  expect(wpsPendingMeetings({ chatType: 'p2p', text: '待确认会议有哪些功能？' })).toBe(false);
  for (const [text, hours] of [['整理纪要', 2], ['帮我整理一下纪要', 2], ['生成会议纪要。', 2], ['整理最近4小时的讨论纪要', 4],
    ['整理纪要 最近 8 小时', 8], ['把群里的讨论整理成纪要', 2], ['整理纪要 最近 72 小时', 24]] as const)
    expect(wpsMinutesCommand(text), text).toEqual({ hours });
  for (const text of ['修复纪要页面的报错', '整理纪要页面的代码', '纪要在哪看', '新增整理纪要功能', '整理需求']) expect(wpsMinutesCommand(text), text).toBeNull();
  expect(wpsMentionIntent('纪要在哪看？')).toBe('question');
});

it('bounds the gateway history range and keeps resource IDs to a single path segment', () => {
  const request = { meetingId: 'm', resource: { kind: 'minutes', id: 'minute' } };
  expect(WpsGatewayRpc.transcript.input.safeParse(request).success).toBe(false);
  expect(WpsGatewayRpc.transcript.input.safeParse({ ...request, hostId: 'host' }).success).toBe(true);
  const range = (since: number, until: number) => WpsGatewayRpc.history.input.safeParse({ chatId: 'g', since, until }).success;
  expect(range(1, 86401)).toBe(true);
  expect(range(1, 86402)).toBe(false);
  expect(range(5, 5)).toBe(false);
  for (const id of ['..', '.', 'a/b', 'a?b', '', 'a%2fb']) expect(WpsResourceId.safeParse(id).success, id).toBe(false);
});

it('keeps meeting identity and imported text out of native selection', async () => {
  const {requestHash,WpsGatewayRpc,WpsHostedRequest, MeetingEdit, MeetingWatch } = await import('../src/rd');
  const selection = {projectId:'p', ticket:requestHash(['meeting','host'])};
  expect(WpsGatewayRpc.meetingAccess.input.parse({account:requestHash(['owner','project']),hostId:'host',command:{op:'start'}})).toBeDefined();
  expect(WpsHostedRequest.parse(selection)).toEqual(selection);
  for (const extra of [{hostId:'u'}, {meetingId:'m'}, {text:'raw'}])
    expect(WpsHostedRequest.safeParse({...selection,...extra}).success).toBe(false);
  const edit = {op:'revise', projectId:'p', noteId:crypto.randomUUID(), version:1, title:'test', discussion:[], topic:'A',
    decisions:[{text:'prior',state:'superseded'}]};
  expect(MeetingEdit.safeParse(edit).success).toBe(false);
  expect(MeetingEdit.safeParse({...edit, decisions:[{text:'ok',state:'active'}]}).success).toBe(true);
  expect(MeetingWatch.safeParse({...selection,actionId:'1234',text:'made up'}).success).toBe(false);
});

it('only accepts a smart document id from the connector, not an account or a storage path',()=>{
  const request={kind:'document',fileId:'12345'};
  expect(WpsReadRequest.parse(request)).toEqual(request);
  for(const diff of [{fileId:'..'},{fileId:'a/b'},{driveId:'drive'},{account:'another'},{grant:'private'}])
    expect(WpsReadRequest.safeParse({...request,...diff}).success).toBe(false);
});

it('limits personal history to search terms, scoped group selectors and bounded calendar ranges', () => {
  for (const op of [{kind:'notes', keyword:'回顾'}, {kind:'groups'}, {kind:'messages', group:'研发组', hours:4}]) {
    expect(MyHistoryQuery.parse(op)).toEqual(op);
    for (const key of ['userId','issuer','owner','projectId','chatId','grant','command']) {
      expect(MyHistoryQuery.safeParse({...op,[key]:'other'}).success).toBe(false);
    }
  }
  const week = {kind:'messages', group:'研发组', from:'2026-01-01', to:'2026-01-07'};
  expect(MyHistoryQuery.parse(week)).toEqual(week);
  for (const diff of [{group:' '}, {hours:1}, {to:'2026-01-08'}, {to:'2026-02-31'}, {from:'2026-01-08'}, {from:undefined}])
    expect(MyHistoryQuery.safeParse({...week,...diff}).success).toBe(false);
});
