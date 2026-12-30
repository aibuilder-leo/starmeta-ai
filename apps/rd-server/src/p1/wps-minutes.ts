import { randomBytes, randomUUID } from 'node:crypto';
import { ErrorCodes, RdError, requestHash, WPS_MINUTES_CHARS, wpsGroupUsers, WpsMeetingOffer, type WpsHostedRequest, type WpsHostedResult, type WpsMeetingCard, type WpsMeetingConfirmation, type WpsMeetingImport, type WpsMeetingGrant, type CallerContext, type MeetingNote, type WpsPilot } from '@starmeta-ai/contracts/rd';
import type { MeetingNotes } from '../chat/meeting-notes';
import { meetingKnowledgeEnabled } from '../knowledge/meetings';
import { knowledgeRedactor } from '../knowledge/redaction';
import type { Db } from '../db';
import { MinuteLimit } from '../limits';
import { log } from '../log';
import type { Store } from '../store';
import type { WpsTransport } from '../wps-gateway-client';
import type { ProjectAccess } from './ports';
import type { WpsGroupResult } from './wps-groups';

type Grant = WpsMeetingGrant | WpsMeetingImport | WpsMeetingConfirmation;
type Input = { projectId: string; chatId: string; chatType: 'p2p' | 'group'; requestId: string; caller: CallerContext; active: (originGroup?: string) => boolean };
type Row = { id: string; kind: 'group' | 'meeting'; title: string; chat_id: string | null; body: string | null; preview: string; code: string; at: number; expires_at: number };

const expired = '确认码无效、已过期或纪要草稿已处理。请重新整理。';
const grantPath = '在电脑端 WPS 协作的工作台打开「星伴」，进入对应项目的「会议纪要」，输入本场确认码，选择普通纪要或云录制，确认并授权整理';
const grantErrors = {
  primary_only: 'WPS 个人授权仅在线上开放。请在线上工作台的会议纪要中选择本场。',
  identity: '请使用主持人本人的 WPS 账号重新授权。',
  forbidden: 'WPS 拒绝了本次访问。请核对会议归属、所选资料的访问权限和企业导出策略。',
  pending: '转写还在生成，请稍后用同一确认码重新授权。',
  empty: '没有找到已就绪的这类资料。请核对是普通纪要还是云录制，或稍后用同一确认码重试。',
  unavailable: '暂时无法读取 WPS 会后资料，请稍后用同一确认码重试。',
};
const redact = knowledgeRedactor();
const oneline = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
const clock = (at: number) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(at);

/**
 * WPS 群讨论和会议整理成个人纪要。先私信发起人或主持人，
 * 本人确认后才保存。群消息草稿保留 30 分钟，会议在确认前不读取转写。
 */
export class WpsMinutes {
  private readonly db: Db;
  private readonly windows=new Map<string,{account:string;from:number;to:number;earliest:number;page?:string;expires:number}>();
  private readonly historyLimit=new MinuteLimit(30);
  private readonly grantLimit = new MinuteLimit(6);
  private readonly processing = new Set<string>();
  private readonly limit = new MinuteLimit(6);

  constructor(private readonly options: { chatDb: Db; store: Store; notes: MeetingNotes; access: ProjectAccess;
    gateway: Pick<WpsTransport, 'history' | 'transcript' | 'hostTranscript' | 'personalTranscript'>; pilot: WpsPilot; publicOrigin?: string }) {
    this.db = options.chatDb;
    this.db.exec(`CREATE TABLE IF NOT EXISTS wps_minutes (
      id TEXT PRIMARY KEY, account_key TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, title TEXT NOT NULL, chat_id TEXT,
      body TEXT, preview TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'proposed',
      UNIQUE(account_key,code)
    ); CREATE TABLE IF NOT EXISTS wps_minutes_since (only_row INTEGER PRIMARY KEY CHECK(only_row=1), at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wps_meeting_cards (
      offer_id TEXT PRIMARY KEY REFERENCES wps_minutes(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL
    );`);
  }

  private authorize(input: Pick<Input, 'projectId' | 'caller' | 'active'>, originGroup?: string) {
    if (input.caller.kind !== 'user' || input.projectId !== this.options.pilot.projectId || !input.active(originGroup) || this.options.store.getSetting('kill_switch') === true)
      throw new RdError(ErrorCodes.forbidden, 'WPS 身份或项目权限已变化');
    this.options.access.require(input.caller, 'dispatch', { projectId: input.projectId, kind: 'project' });
  }

  /** 清除过期草稿的正文；会议记录保留编号，避免重复提醒。轮询定期调用，不依赖用户操作。 */
  expire() {
    this.db.run("UPDATE wps_minutes SET state='expired',body=NULL,preview='' WHERE state='proposed' AND expires_at<=?", Date.now());
    this.db.run('DELETE FROM wps_minutes WHERE expires_at<?', Date.now() - 7 * 86400_000);
  }

  private save(row: Omit<Row, 'id' | 'code'>, account: string, requestId: string) {
    const code = randomBytes(4).toString('hex').toUpperCase();
    this.db.run('INSERT INTO wps_minutes(id,account_key,request_id,kind,title,chat_id,body,preview,code,at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      randomUUID(), account, requestId, row.kind, row.title, row.chat_id, row.body, row.preview, code, row.at, row.expires_at);
    return { text: this.prompt({ ...row, code }), code };
  }

  private prompt(row: Pick<Row, 'kind' | 'preview' | 'code' | 'body'> & { expires_at?: number }) {
    const project = oneline(this.options.store.mustProject(this.options.pilot.projectId).name);
    const deadline = row.kind === 'group' ? ' 30 分钟内' : row.expires_at ? ' ' + clock(row.expires_at) + '（北京时间）前' : ' 24 小时内';
    const connect = row.kind === 'meeting' && row.body && JSON.parse(row.body).resource === null
      ? `\n还没授权的话，先到「会议纪要」连接 WPS，选择这场会。单场授权确认码为 ${row.code}。` : '';
    return `${row.preview}\n原文和纪要会存到「${project}」，只有你能查看。${connect}\n请在${deadline}私聊回复「确认 ${row.code}」或「取消 ${row.code}」。`;
  }

  /** Recover a missed private notification without redelivery, new codes or extended consent. */
  pending(input: Input, account: string) {
    this.authorize(input);
    if (input.chatType !== 'p2p') throw new RdError(ErrorCodes.forbidden, '请在私聊中查看');
    this.expire();
    const offers = this.db.all<Row>(`SELECT * FROM wps_minutes WHERE account_key=? AND kind='meeting'
      AND state='proposed' AND expires_at>? ORDER BY expires_at LIMIT 6`, account, Date.now());
    if (!offers.length) return '目前没有待确认的会议。';
    const link = this.options.publicOrigin ? '\n' + this.options.publicOrigin.replace(/\/$/u, '') +
      '/#/v3/meetings/' + encodeURIComponent(this.options.pilot.projectId) + '?shell=3' : '';
    return offers.slice(0, 5).map(row => this.prompt({ ...row, preview: redact(row.preview) })).join('\n\n') +
      (offers.length > 5 ? '\n还有其他会议，处理后请再次查询。' : '') + link;
  }

  private groupScope(chatId: string, caller: CallerContext) {
    const members = wpsGroupUsers(this.options.pilot, chatId);
    if (!members.some(user => user.userId === caller.subjectId)) return;
    const prefix = 'group:' + requestHash([chatId, members.map(user => [user.userId, user.wpsUserId]).sort()]) + ':';
    return { members, prefix };
  }

  async answer(input: Input, question: string, admit: () => void) {
    if (input.chatType !== 'group' || !this.groupScope(input.chatId, input.caller)) return;
    const active = () => {
      if (input.projectId !== this.options.pilot.projectId || !input.active(input.chatId)) return false;
      try {
        this.options.access.require(input.caller, 'read', { projectId: input.projectId, kind: 'project' });
        return true;
      } catch { return false; }
    };
    const result = await this.options.notes.answer(input.projectId, input.caller.subjectId, question, active, admit);
    if (!result) return;
    const origin = this.options.publicOrigin?.replace(/\/$/u, '');
    const sources = result.hits.map((hit, i) => `[纪要${i + 1}] ${hit.title} · ${hit.locator}` +
      (origin ? '\n' + origin + '/' + hit.sourceUri : '')).join('\n');
    return result.text.slice(0, Math.max(0, 4999 - sources.length)) + '\n' + sources;
  }

  async propose(input: Input, account: string, hours: number): Promise<WpsGroupResult> {
    this.authorize(input);
    this.expire();
    if (input.chatType !== 'group') return { privateText: '请在已接入的 WPS 协作群里 @我 发送「整理纪要」，或「整理纪要 最近 4 小时」。' };
    const scope = this.groupScope(input.chatId, input.caller);
    if (!scope) throw new RdError(ErrorCodes.forbidden, '未获准使用该 WPS 群');
    const requestId = scope.prefix + input.requestId;
    const known = this.db.get<Row & { state: string }>('SELECT * FROM wps_minutes WHERE request_id=? AND account_key=?', requestId, account);
    if (known) return { privateText: known.state === 'proposed' ? this.prompt(known) : expired };
    this.limit.take(account);
    const until = Math.floor(Date.now() / 1000);
    let messages: Awaited<ReturnType<WpsTransport['history']>>['messages'];
    try { ({ messages } = await this.options.gateway.history({ chatId: input.chatId, since: until - hours * 3600, until })); }
    catch {
      log.warn('wps_history_unavailable', {});
      return { privateText: '暂时读不到群消息，请稍后重试。如果一直失败，请管理员核对应用的会话消息读取权限。' };
    }
    this.authorize(input);
    const names = new Map(scope.members.map(user => [user.wpsUserId, oneline(this.options.store.database.get<{ name: string }>(
      'SELECT display_name AS name FROM auth_users WHERE id=?', user.userId)?.name ?? '') || '项目成员']));
    messages = messages.filter(message => names.has(message.senderId));
    if (!messages.length) return { privateText: `最近 ${hours} 小时群里没有可以整理的文字消息。可以换个时间范围，例如「整理纪要 最近 8 小时」。` };
    const lines = messages.map(message => `${names.get(message.senderId) ?? '项目成员'}：${message.text}`);
    const first = messages[0]!.at * 1000, last = messages.at(-1)!.at * 1000;
    const shown = lines.slice(-8).map(line => '· ' + oneline(line).slice(0, 60));
    const preview = [`群讨论纪要（待确认）`, `范围 · ${clock(first)} 至 ${clock(last)}，共 ${lines.length} 条文字消息`,
      ...(lines.length > shown.length ? ['最后几条：'] : []), ...shown].join('\n');
    return { privateText: this.save({ kind: 'group', title: `WPS 群讨论 ${clock(first)}`, chat_id: input.chatId, body: lines.join('\n').slice(0, WPS_MINUTES_CHARS),
      preview, at: last, expires_at: Date.now() + 30 * 60_000 }, account, requestId).text };
  }

  /** 每次查询会议前调用。首次调用记下启用时间，之前结束的会议不提醒。 */
  knownMeetings() {
    this.db.run('INSERT OR IGNORE INTO wps_minutes_since VALUES(1,?)', Date.now());
    this.expire();
    return this.db.all<{ id: string }>("SELECT substr(request_id,9) AS id FROM wps_minutes WHERE kind='meeting' ORDER BY rowid DESC LIMIT 200").map(row => row.id);
  }

  sinceMs() {
    return this.db.get<{ at: number }>('SELECT at FROM wps_minutes_since WHERE only_row=1')?.at;
  }

  // Explicitly requested history is independent of the automatic notification cutoff.
  // Never accept a meeting ID, transcript, account or resource selected by the browser.
  async hosted(input: Input, account: string, hostId: string, gateway: Pick<WpsTransport,'meetings'|'transcript'|'personalTranscript'>,
    ticket?:string, query:Partial<WpsHostedRequest>={}):Promise<WpsHostedResult>{
    this.authorize(input);
    (ticket?this.grantLimit:this.historyLimit).take(account);
    const now=Date.now(),day=86400;
    for(const [k,v] of this.windows)if(v.expires<=now)this.windows.delete(k);
    const cursor=query.cursor&&this.windows.get(query.cursor);
    if(query.cursor&&(!cursor||cursor.account!==account))return {meetings:[],message:'列表已过期，请重新查询。'};
    let to=Math.floor(now/1000),earliest=to-day*({week:7,month:30,year:365,calendar:30}[query.range??'month']);
    if(query.range==='calendar'){
      if(!query.month)return {meetings:[],message:'请选择查询月份。'};
      earliest=Date.parse(query.month+'-01T00:00:00+08:00')/1000;
      const [year,month]=query.month.split('-').map(Number);
      to=Math.min(to,Date.UTC(year!,month!,1,-8)/1000-1);
      if(earliest>=to)return {meetings:[],message:'请选当前或更早月份。'};
    }
    if(cursor)({to,earliest}=cursor);
    const from=Math.max(to-59*day,earliest);
    const window={from,to,...(cursor&&cursor.page?{page:cursor.page}:{})};
    const result=await gateway.meetings({known:[],hostId,window}).catch(()=>undefined);
    this.authorize(input);
    if (!result) return { meetings:[], message:'暂时无法查询 WPS，请稍后重试。' };
    const meetings: WpsHostedResult['meetings'] = [];
    const unavailable = { meetings:[], message:'本场资料已变化，请刷新会议列表。' };
    for (const offer of result.meetings) {
      if (offer.hostId !== hostId || offer.endedAt < earliest || offer.endedAt * 1000 > Date.now()) continue;
      const request = 'meeting:' + offer.meetingId;
      const existing = () => this.db.get<{id:string;state:string;account_key:string}>(
        "SELECT id,state,account_key FROM wps_minutes WHERE request_id=? AND kind='meeting'", request);
      const row = existing();
      if (row && (row.account_key !== account || row.state === 'cancelled')) continue;
      const key = requestHash([account, offer.meetingId, offer.endedAt, offer.resource]);
      const requestId = 'wps-native:' + requestHash([account,offer.meetingId,offer.endedAt]);
      const saved = this.options.store.database.get<{id:string}>(`SELECT n.id FROM meeting_notes n
        JOIN meeting_note_sources s ON s.note_id=n.id AND s.kind='wps_meeting'
        WHERE n.project_id=? AND n.created_by=? AND n.request_id IN (?,?)`,
        input.projectId, input.caller.subjectId, requestId, 'wps-minutes:' + row?.id)?.id;
      if(saved && this.options.store.database.get('SELECT 1 FROM meeting_trash WHERE note_id=?',saved)) continue;
      const title = oneline(redact(offer.subject)).slice(0,100) || 'WPS 会议';
      meetings.push({ ticket:key, title, endedAt:offer.endedAt, ready:!!offer.resource, ...(saved ? {saved} : {}) });
      if (!ticket || ticket !== key) continue;
      if (saved) return { meetings:[], noteId:saved };
      const lock = row?.id ?? requestId;
      if (this.processing.has(lock)) return {meetings:[],message:'正在整理本场会议，请稍后查看。'};
      this.processing.add(lock);
      try {
        const active = () => {
          try { this.authorize(input); } catch { return false; }
          const latest = existing();
          return latest?.id === row?.id && latest?.state === row?.state && latest?.account_key === row?.account_key;
        };
        const appCopy = offer.resource ? await gateway.transcript({meetingId:offer.meetingId,hostId,resource:offer.resource}).catch(()=>undefined) : undefined;
        if (!active()) return unavailable;
        const copy = appCopy ?? await gateway.personalTranscript?.({account:requestHash([input.caller.issuer,input.caller.subjectId]),hostId,meetingId:offer.meetingId,endedAt:offer.endedAt}).catch(()=>undefined);
        if (!active()) return unavailable;
        if (copy && !('text' in copy)) return {meetings:[],message:grantErrors[copy.status]};
        if (!active()) return unavailable;
        if (!copy) return { meetings:[], message:'WPS 读取失败。请核对会后资料内容读取权限与企业导出策略，再重试。' };
        if (!copy.text) return { meetings:[], message:'转写仍在生成，稍后可以直接重试。' };
        if (copy.truncated) return { meetings:[], message:'本次返回的转写不完整，未保存。请核对 WPS 资料分段和字数。' };
        const {note} = await this.options.notes.create({title,projectId:input.projectId,text:redact(copy.text),userId:input.caller.subjectId,
          at:new Date(offer.endedAt*1000),source:'wps_meeting',requestId,includeInKnowledge:meetingKnowledgeEnabled()},active);
        if (row) this.db.run("UPDATE wps_minutes SET state='confirmed',body=NULL,preview='' WHERE id=?",row.id);
        else this.db.run(`INSERT INTO wps_minutes(id,account_key,request_id,kind,title,preview,code,at,expires_at,state)
          VALUES(?,?,?,'meeting',?,'',?,?,?,'confirmed')`,randomUUID(),account,request,title,randomUUID(),offer.endedAt*1000,Date.now()+86400000);
        return { meetings:[], noteId:note.id };
      } finally { this.processing.delete(lock); }
    }
    if(ticket)return unavailable;
    let next:string|undefined;
    if(result.nextPage||from>earliest){
      next=randomUUID();
      if(this.windows.size>=2000)this.windows.delete(this.windows.keys().next().value!);
      this.windows.set(next,{account,earliest,from,to:result.nextPage?to:from-1,
        ...(result.nextPage?{page:result.nextPage}:{}),expires:now+30*60_000});
    }
    const stamp=(n:number)=>new Date((n+8*3600)*1000).toISOString().slice(0,10);
    return {meetings:meetings.sort((a,b)=>b.endedAt-a.endedAt),period:stamp(from)+' 至 '+stamp(to),...(next?{next}:{})};
  }

  pendingGrants(account: string, caller: CallerContext) {
    this.authorize({ projectId: this.options.pilot.projectId, caller, active: () => true });
    return this.db.get<{ n: number }>(`SELECT count(*) AS n FROM wps_minutes WHERE account_key=? AND kind='meeting'
      AND state='proposed' AND expires_at>? AND json_type(body,'$.resource')='null'`, account, Date.now())!.n;
  }

  /** 登记一次会议并返回给主持人的私信；启用前结束的会议、已提醒过的会议和没有派活权限的主持人不提醒。 */
  announce(raw: WpsMeetingOffer, caller: CallerContext, account: string) {
    const meeting = WpsMeetingOffer.parse(raw), projectId = this.options.pilot.projectId;
    meeting.subject = oneline(redact(meeting.subject)).slice(0, 100) || 'WPS 会议';
    const since = this.sinceMs();
    if (since === undefined || meeting.endedAt * 1000 < since ||
      !this.options.pilot.users.some(u => u.wpsUserId === meeting.hostId && u.userId === caller.subjectId)) return;
    try { this.authorize({ projectId, caller, active: () => true }); } catch { return; }
    const requestId = 'meeting:' + meeting.meetingId;
    if (this.db.get('SELECT 1 FROM wps_minutes WHERE request_id=?', requestId)) return;
    const includeInKnowledge = meetingKnowledgeEnabled();
    const endedAt = meeting.endedAt * 1000, expiresAt = Date.now() + 86400_000;
    const {text,code} = this.save({ kind: 'meeting', title: meeting.subject, chat_id: null, body: JSON.stringify({ ...meeting, includeInKnowledge }), at: endedAt,
      preview: (!meeting.resource
        ? `你主持的会议「${meeting.subject}」在 ${clock(meeting.endedAt * 1000)} 结束了。要我整理纪要吗？\n我还没有读取会议内容。你确认并授权后，我只读这场会议的转写，最多 8 段、共 ${WPS_MINUTES_CHARS} 字。`
        : `你主持的会议「${meeting.subject}」已有会后资料，要我整理成个人纪要吗？\n结束时间 · ${clock(meeting.endedAt * 1000)}\n我还没有读取会议内容。你确认后，我会读取这场会议的${meeting.resource.kind === 'minutes' ? '纪要' : '录制'}转写，最多 8 段、共 ${WPS_MINUTES_CHARS} 字。`) +
        (includeInKnowledge ? '整理结果仅供你本人检索。' : ''),
      expires_at: expiresAt }, account, requestId);
    const meetingCard: WpsMeetingCard = {state:'pending', code, subject:meeting.subject, endedAt, expiresAt, indexed:includeInKnowledge};
    return {text,meetingCard};
  }

  recordCard(account: string, code: string, messageId: string) {
    this.db.run(`INSERT OR IGNORE INTO wps_meeting_cards(offer_id,message_id)
      SELECT id,? FROM wps_minutes WHERE kind='meeting' AND account_key=? AND code=?`, messageId,account,code);
  }

  // Both Web and private replies commit to wps_minutes. Only retry the display update.
  cardUpdates() {
    return this.db.all<{id:string;account_key:string;message_id:string;state:'confirmed'|'cancelled'|'expired'}>(
      `SELECT m.id,m.account_key,c.message_id,m.state FROM wps_meeting_cards c JOIN wps_minutes m ON m.id=c.offer_id
       WHERE m.state IN ('confirmed','cancelled','expired') AND m.expires_at>? ORDER BY m.expires_at`, Date.now()-86400_000);
  }

  cardUpdated(id:string, messageId:string) {
    this.db.run('DELETE FROM wps_meeting_cards WHERE offer_id=? AND message_id=?',id,messageId);
  }

  async grant(input: Input, account: string, form: Grant) {
    this.grantLimit.take(account);
    const result = await this.decide(input, account, form.confirmation, true, form);
    return { saved: result?.saved === true, message: result?.privateText ?? expired };
  }

  async decide(input: Input, account: string, code: string, confirm: boolean, grant?: Grant): Promise<(WpsGroupResult & { saved?: boolean }) | undefined> {
    this.expire();
    const row = this.db.get<Row & { request_id: string }>("SELECT * FROM wps_minutes WHERE account_key=? AND code=? AND state='proposed'", account, code);
    if (!row?.body || (grant && (row.kind !== 'meeting' || input.projectId !== grant.projectId || !confirm))) return;
    this.authorize(input);
    if (input.chatType !== 'p2p') return { privateText: '请在与星伴的私聊中确认或取消纪要。' };
    if (!confirm) {
      this.db.run("UPDATE wps_minutes SET state='cancelled',body=NULL,preview='' WHERE id=?", row.id);
      return { privateText: '已取消，未生成个人纪要。' };
    }
    if (this.processing.has(row.id)) return { privateText: '正在处理这场会议，请稍后查看个人纪要。' };
    this.processing.add(row.id);
    try { return await this.process(input, row, account, code, grant); }
    finally { this.processing.delete(row.id); }
  }

  private async process(input: Input, row: Row & { request_id: string }, account:string, code: string, grant?: Grant) {
    const finish = (state: string) => this.db.run("UPDATE wps_minutes SET state=?,body=NULL,preview='' WHERE id=?", state, row.id);
    if (row.kind === 'group') {
      const scope = row.chat_id && this.groupScope(row.chat_id, input.caller);
      if (!scope || !row.request_id.startsWith(scope.prefix)) { finish('expired'); return { privateText: expired }; }
    }
    const native = row.kind === 'meeting' && !grant && this.db.get('SELECT 1 FROM wps_meeting_cards WHERE offer_id=?', row.id);
    const retry = native ? '再点原卡的「确认整理」' : '用同一个确认码重试';
    let text = row.body!, truncated = false, includeInKnowledge = false;
    if (row.kind === 'meeting') {
      // Older offers did not mention indexing. Never infer permission from a later configuration change.
      const { includeInKnowledge: offered, ...raw } = JSON.parse(row.body!);
      const { meetingId, hostId, endedAt, resource } = WpsMeetingOffer.parse(raw);
      if (!this.options.pilot.users.some(u => u.wpsUserId === hostId && u.userId === input.caller.subjectId)) return { privateText: expired };
      includeInKnowledge = offered === true;
      if (resource && grant) return;
      if (!resource && !grant && !this.options.gateway.personalTranscript) return { privateText: `星伴需要你的个人授权。请${grantPath}。本场确认码为 ${code}。` };
      const copy = grant && 'meetingId' in grant ? grant : undefined;
      if (copy && copy.meetingId !== meetingId) return { privateText: '转写与本场确认码不匹配，请核对会议。' };
      const primary = copy ? { text: copy.text, truncated: false } : resource
        ? await this.options.gateway.transcript({ meetingId, hostId, resource }).catch(() => undefined)
        : grant && 'code' in grant ? await this.options.gateway.hostTranscript?.({ meetingId, hostId, endedAt, code: grant.code, kind: grant.kind }).catch(() => undefined) : undefined;
      const personal = !grant || (!('code' in grant) && !copy);
      const result = primary ?? (personal && input.active()
        ? await this.options.gateway.personalTranscript?.({account:requestHash([input.caller.issuer,input.caller.subjectId]),hostId,meetingId,endedAt}).catch(()=>undefined) : undefined);
      if (result && 'status' in result && result.status==='forbidden' && personal)
        return {privateText:`本场转写暂不可读。请在「我的连接器」检查本人 WPS 是否已连接。已连接时请核对本场资料权限，确认后${retry}。` +
          (this.options.publicOrigin ? '\n' + this.options.publicOrigin.replace(/\/$/u, '') + '/#/v3/admin/settings/connectors?shell=3' : '')};
      if (!result) return { privateText: `暂时读不到会议转写，请稍后${retry}。如果一直失败，请管理员核对会议内容读取权限和企业导出策略。` };
      if (!('text' in result)) {
        if (native && (result.status === 'pending' || result.status === 'empty' || result.status === 'unavailable'))
          return { privateText: (result.status === 'pending' ? '会议转写还在生成' : '暂时没有可读的会议转写') + `，请稍后${retry}。` };
        return { privateText: grantErrors[result.status] };
      }
      if (!result.text) return { privateText: `会议转写还在生成，请稍后${retry}。` };
      const safe = redact(result.text);
      text = safe.slice(0, WPS_MINUTES_CHARS).replace(/[\uD800-\uDBFF]$/, '').trim();
      if (!text) return { privateText: '没有可整理的转写内容。' };
      truncated = result.truncated || safe.length > WPS_MINUTES_CHARS;
    }
    const allowed = () => {
      try {
        this.authorize(input, row.chat_id ?? undefined);
        return !!this.db.get("SELECT 1 FROM wps_minutes WHERE id=? AND state='proposed' AND expires_at>?", row.id, Date.now());
      } catch { return false; }
    };
    this.authorize(input, row.chat_id ?? undefined);
    if (!allowed()) return { privateText: expired };
    let note: MeetingNote;
    try {
      ({ note } = await this.options.notes.create({ projectId: input.projectId, title: redact(row.title).slice(0, 100).trim() || 'WPS 会议', text, userId: input.caller.subjectId,
        requestId: 'wps-minutes:' + row.id, source: row.kind === 'group' ? 'wps_group' : grant && 'meetingId' in grant ? 'wps_host_import' : 'wps_meeting', includeInKnowledge, at: new Date(row.at) }, allowed));
    } catch (error) {
      if (error instanceof RdError && error.code === ErrorCodes.not_ready) return { privateText: `这次没能整理出纪要，请稍后${retry}。` };
      if (!(error instanceof RdError)) {
        log.warn('wps_minutes_persist_failed', {});
        return { privateText: `纪要没保存成功，请稍后${retry}。` };
      }
      throw error;
    }
    finish('confirmed');
    const { decisions } = note.summary, actions = note.actions ?? [];
    const shownDecisions = decisions.slice(0, 2), shownActions = actions.slice(0, 3);
    const link = this.options.publicOrigin ? `\n${this.options.publicOrigin.replace(/\/$/u, '')}/#/v3/meetings/${encodeURIComponent(note.projectId)}?shell=3&noteId=${note.id}` : '';
    // A web grant needs a receipt, not a second copy of the private summary.
    const partial = truncated ? '转写不完整，只整理了其中一部分。' : '';
    const notIndexed = includeInKnowledge && !note.knowledgeIndexed ? '暂时搜不到这份纪要，请检查收录设置。' : '';
    if (grant) {
      const saved = includeInKnowledge && note.knowledgeIndexed ? '已收录到个人纪要，只有你能搜到。' : '纪要已保存，仅你可见。';
      return { saved: true, privateText: saved + partial + notIndexed + link };
    }
    const list = shownActions.map(action => '· ' + (action.owner ? oneline(action.owner) + ' ' : '') +
      oneline(action.text) + (action.due ? ' · ' + action.due : ''));
    const saved = includeInKnowledge && note.knowledgeIndexed ? '已收录到个人纪要，只有你能搜到。' : '的个人纪要已保存。';
    return { privateText: [
      `「${oneline(note.title)}」${saved}`,
      ...(truncated ? [`转写超过 8 段或 ${WPS_MINUTES_CHARS} 字，仅整理了部分内容。`] : []),
      decisions.length ? `定了 ${decisions.length} 件事` : '没有看到明确的决定。',
      ...shownDecisions.map(text => '· ' + oneline(text)),
      actions.length ? `接下来有 ${actions.length} 项待办` : '没有找到待办。', ...list,
      ...(shownDecisions.length < decisions.length || shownActions.length < actions.length ? ['其余内容请打开纪要查看。'] : []),
      ...(notIndexed ? [notIndexed] : []),
    ].join('\n') + link };
  }
}
