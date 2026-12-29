import { randomUUID } from 'node:crypto';
import { ErrorCodes, MeetingReview, RdError, requestHash, type MeetingDetails, type MeetingEdit,
  type MeetingHistory, type MeetingNote, type MeetingRecap, type SharedMinute, type MeetingMember } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { Store } from '../store';
import type { MeetingNotes } from './meeting-notes';
import { indexMeeting, meetingKnowledgeEnabled } from '../knowledge/meetings';
import { knowledgeRedactor } from '../knowledge/redaction';

const safe=knowledgeRedactor();
export function maskExcerpt(value:string) {
  return safe(value).replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[邮箱]')
    .replace(/(?:\+?86[- ]?)?1[3-9]\d(?:[ -]?\d){8}/g,'[手机号]')
    .replace(/\d{17}[\dXx]/g,'[证件号]').replace(/https?:\/\/[^\s，。；]+/gi,'[链接]')
    .replace(/(?:密码|口令|密钥|令牌|cookie|authorization|token)\s*[:：=]\s*[^\s，。；]+/gi,'[已隐藏]').trim();
}

const initial=(note:MeetingNote):MeetingReview=>({title:note.title,topic:note.title,
  discussion:note.summary.discussion,decisions:note.summary.decisions.map(text=>({text,state:'active'}))});
const active=(review:MeetingReview)=>review.decisions.filter(d=>d.state==='active').map(d=>d.text);
const topicKey=(topic:string)=>topic.normalize('NFKC').trim().toLowerCase();
function differences(rows:MeetingRecap[]) {
  const decisions=new Map<string,{text:string;negative:boolean}>();
  const conflicts=new Set<string>();
  for (const row of rows) for (const d of row.decisions) {
    if (d.state==='conflict') conflicts.add(d.text);
    if (d.state!=='active') continue;
    const key=d.text.replace(/(?:决定|同意|不再|暂不|不要|停止|取消|继续|禁止|允许|不|未|否|[，。、\s])/gu,'');
    const old=decisions.get(key);
    const negative=/(?:不|停止|取消|禁止|未|否)/u.test(d.text);
    if (key.length>=2 && old && old.negative!==negative) conflicts.add(old.text+' ↔ '+d.text);
    decisions.set(key,{text:d.text,negative});
  }
  return [...conflicts].slice(0,8);
}

export class MeetingReviews {
  private db:Db;
  constructor(private store:Store, private notes:MeetingNotes, private enterprise:boolean) {this.db=store.database;}

  private history(note:MeetingNote):MeetingHistory[] {
    const rows=this.db.all<{version:number;at:string;review:string}>('SELECT version,at,review_json AS review FROM meeting_revisions WHERE note_id=? ORDER BY version DESC LIMIT 30',note.id);
    return rows.length ? rows.map(r=>({...r,review:MeetingReview.parse(JSON.parse(r.review))})) :
      [{version:1,at:note.createdAt,review:initial(note)}];
  }

  members(projectId:string,owner:string) {
    return this.enterprise ? this.db.all<MeetingMember>(`SELECT u.id AS userId,u.display_name AS displayName
      FROM p1_project_members m JOIN auth_users u ON m.user_id=u.id
      WHERE m.project_id=? AND u.id<>? ORDER BY displayName,u.id`,projectId,owner) : [];
  }

  private scope(projectId:string,owner:string,recipient:string) {
    if (!this.enterprise || owner===recipient) return;
    const members=this.db.all<{user:string;version:number;revocation:number}>(`
      SELECT m.user_id AS user,m.version,COALESCE((SELECT max(a.rowid) FROM audit_log a WHERE a.project_id=m.project_id
        AND a.action='member.revoke' AND a.target_type='member' AND a.target_id=m.user_id),0) AS revocation
      FROM p1_project_members m WHERE m.project_id=? AND m.user_id IN (?,?) ORDER BY m.user_id`,projectId,owner,recipient);
    return members.length===2 ? requestHash(members) : undefined;
  }

  shared(projectId:string,userId:string):SharedMinute[] {
    return this.db.all<SharedMinute & {owner:string;membership:string}>(`SELECT s.id,s.excerpt,s.at,s.version,s.membership,n.created_by AS owner
      FROM meeting_excerpts s JOIN visible_meeting_notes n ON n.id=s.note_id WHERE n.project_id=? AND s.recipient=? ORDER BY s.at DESC LIMIT 50`,
      projectId,userId).filter(row=>this.scope(projectId,row.owner,userId)===row.membership)
      .map(({id,excerpt,at,version})=>({id,excerpt,at,version}));
  }

  details(projectId:string,userId:string,id:string):MeetingDetails {
    const note=this.notes.owned(projectId,userId,id);
    const history=this.history(note);
    const {version,review}=history[0]!;
    const all=this.db.all<{id:string;topic:string}>(`SELECT n.id,coalesce(json_extract(r.review_json,'$.topic'),n.title) AS topic FROM visible_meeting_notes n
      LEFT JOIN meeting_revisions r ON r.note_id=n.id AND r.version=(SELECT max(version) FROM meeting_revisions WHERE note_id=n.id)
      WHERE n.project_id=? AND n.created_by=? ORDER BY n.created_at DESC,n.rowid DESC`,projectId,userId);
    const topics=[...new Set(all.map(n=>n.topic).filter(Boolean))];
    const same=all.filter(n=>n.id!==id && review.topic && topicKey(n.topic)===topicKey(review.topic)).slice(0,19);
    const recap:MeetingRecap[]=[note,...same.map(r=>this.notes.owned(projectId,userId,r.id))].map(n=>({
      id:n.id,title:n.title,createdAt:n.createdAt,decisions:n.id===id?review.decisions:this.history(n)[0]!.review.decisions,
      actions:(n.actions??[]).filter(a=>a.state!=='dropped').map(({text,state,owner,due,receipt})=>({text,state,owner,due,...(receipt?{receipt}:{})})),
    })).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
    const shared=this.db.all<{recipient:string;membership:string}>('SELECT recipient,membership FROM meeting_excerpts WHERE note_id=?',id)
      .filter(r=>r.membership===this.scope(projectId,userId,r.recipient)).map(r=>r.recipient);
    const preview=maskExcerpt([review.title,...active(review).map(d=>'决定 · '+d),...review.discussion.map(d=>'讨论 · '+d)].join('\n')).slice(0,8000);
    return {version,review,history,topics,recap,conflicts:differences(recap),shared,preview,
      indexed:!!note.knowledgeIndexed,indexingAvailable:meetingKnowledgeEnabled()};
  }

  change(userId:string,command:MeetingEdit) {
    const {projectId,noteId,version,op}=command;
    if (this.store.getSetting('kill_switch')) throw new RdError(ErrorCodes.forbidden,'当前已紧急停用');
    this.db.tx(()=>{
      const note=this.notes.owned(projectId,userId,noteId);
      const current=this.history(note)[0]!;
      if (current.version!==version) throw new RdError(ErrorCodes.version_conflict,'纪要有新版本，请刷新后再试');
      const now=new Date().toISOString();
      if (command.op==='share') {
        const membership=this.scope(projectId,userId,command.userId);
        const excerpt=maskExcerpt(command.excerpt);
        if (!membership || !excerpt) throw new RdError(ErrorCodes.validation,'请选择项目成员并核对分享摘录');
        this.db.run(`INSERT OR REPLACE INTO meeting_excerpts(id,note_id,version,recipient,membership,excerpt,at) VALUES(?,?,?,?,?,?,?)`,
          randomUUID(),noteId,version,command.userId,membership,excerpt,now);
      } else if (command.op==='revoke') {
        this.db.run('DELETE FROM meeting_excerpts WHERE note_id=? AND recipient=?',noteId,command.userId);
      } else {
        let summary=note.summary, title=note.title;
        const indexed=command.op==='index' ? command.enabled : !!note.knowledgeIndexed;
        if (command.op!=='index') {
          const review=command.op==='restore' ? this.history(note).find(r=>r.version===command.revision)?.review :
            MeetingReview.parse({title:command.title,topic:command.topic,discussion:command.discussion,decisions:command.decisions});
          if (!review) throw new RdError(ErrorCodes.not_found,'版本已不可用');
          const save='INSERT INTO meeting_revisions(note_id,version,review_json,at) VALUES(?,?,?,?)';
          if (version===1) this.db.run(save,noteId,1,JSON.stringify(current.review),current.at);
          this.db.run(save,noteId,version+1,JSON.stringify(review),now);
          summary={...summary,decisions:active(review),discussion:review.discussion};
          title=review.title;
          this.db.run('UPDATE meeting_notes SET title=?,summary_json=? WHERE id=?',title,JSON.stringify(summary),noteId);
          this.db.run('DELETE FROM meeting_excerpts WHERE note_id=?',noteId);
        }
        this.db.run('DELETE FROM meeting_knowledge WHERE note_id=?',noteId);
        if (indexed && meetingKnowledgeEnabled()) indexMeeting(this.db,projectId,noteId,title,summary,new Date(note.createdAt));
        else if (indexed) throw new RdError(ErrorCodes.forbidden,'个人纪要索引已停用');
      }
      this.store.audit('meeting.'+op,noteId+' v'+version,{});
    });
    return this.details(projectId,userId,noteId);
  }
}
