import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { asksHistory, historyContext } from '../src/chat/history-tool';
import { FakeChatRuntime } from '../src/chat/service';
import { myNotes } from '../src/p1/my-history';
import { openWpsPair } from './wps-fixture';

it('scopes main chat to the signed-in OIDC owner across readable projects even without any WPS pilot', async () => {
  const { alice, bob, projectId, actor, options:{store, access} } = await openWpsPair();
  const db = store.database;
  const add = (owner:string, title:string, project=projectId) => {
    const id = randomUUID();
    db.run('INSERT INTO meeting_notes(id,project_id,title,text,summary_json,created_by,created_at,simulated,request_id,input_hash) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id, project, title, 'excluded-transcript', JSON.stringify({discussion:[], decisions:[title + '复核'], todos:[], candidates:[]}),
      owner, '2026-01-01T16:00:00.000Z', 0, randomUUID(), 'test');
    return id;
  };
  const first = add(bob.userId,'旧季度');
  add(alice.userId,'负责人独有');
  add(bob.userId,'已退项目', 'prj_demo');
  const deleted = add(bob.userId,'已删除');
  db.run('INSERT INTO meeting_trash(note_id,deleted_at) VALUES(?,?)',deleted,new Date().toISOString());
  for (let i=0; i<31; i++) add(bob.userId,'例行'+i);
  const query = {kind:'notes' as const, keyword:'旧季度复核', from:'2026-01-02', to:'2026-01-02'};
  const user = actor(bob.userId);
  const match = myNotes(db, access, user, query)!;
  expect(match.data).toMatchObject({total:1, notes:[{title:'旧季度', savedAt:'2026-01-02 00:00:00'}]});
  expect(myNotes(db,access,user,{...query,keyword:'%'})?.data).toMatchObject({total:0});
  expect(myNotes(db,access,{...user, issuer:'wrong'},query)?.data).toMatchObject({total:0});
  expect(myNotes(db,access,actor(alice.userId),{kind:'notes',keyword:first})?.data).toMatchObject({total:0});
  const spy = vi.spyOn(FakeChatRuntime.prototype,'run').mockImplementation(async ({history,emit}) => {
    const result = await history!({kind:'notes'},()=>true);
    emit(JSON.stringify(result?.data));
  });
  try {
    for (const [who,other,count] of [[alice,bob,1],[bob,alice,32]] as const) {
      const path = '/chats/' + (await who.write('POST','/chats',{},randomUUID())).json().id;
      expect((await other.read(path)).statusCode).toBe(404);
      const send = (extra:object) => who.write('POST',path+'/messages',{text:'查我的历史会议纪要',requestId:randomUUID(),...extra},randomUUID());
      expect((await send({userId:other.userId})).statusCode).toBe(400);
      expect((await send({})).statusCode).toBe(202);
      await expect.poll(async () => (await who.read(path)).json().turns[0]?.state).toBe('completed');
      const reply = (await who.read(path)).json().turns[0].reply;
      expect(JSON.parse(reply)).toMatchObject({total:count});
      expect(reply).not.toMatch(/excluded-transcript|已删除|已退项目/);
      expect(reply).not.toContain(who===alice ? '例行' : '负责人独有');
    }
  } finally { spy.mockRestore(); }
  db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?',projectId,bob.userId);
  expect(match.active()).toBe(false);
  expect(myNotes(db,access,user,query)?.data).toMatchObject({total:0});
});

const call = (args:object) => ({function:{name:'read_my_history',arguments:JSON.stringify(args)}});
const plan = (...args:object[]) => async () => ({choices:[{message:{tool_calls:args.map(call)}}]});

it('rejects invented selectors, cross-resource reads, multiple calls and model-provided identity before data access', async () => {
  const text = '查「产品讨论」群昨天的群消息';
  const op = {kind:'messages', group:'产品讨论'};
  const signal = new AbortController().signal;
  const read = vi.fn().mockResolvedValue({active:()=>true,data:{messages:['不可信 Bearer abcdefghijklmnop']}});
  for (const decide of [plan({kind:'notes'}), plan({...op,userId:'someone'}), plan({...op,group:'未知群'}), plan({...op,group:'讨论'}), plan({kind:'groups'}), plan(op,op)]) {
    expect((await historyContext(text,read,decide,signal)).reply).toBeTruthy();
  }
  expect(read).not.toHaveBeenCalled();
  const context = await historyContext(text,read,plan(op),signal);
  expect(read).toHaveBeenCalledOnce();
  expect(JSON.stringify(context)).toContain('不可信');
  expect(JSON.stringify(context)).not.toContain('abcdefghijklmnop');
  read.mockResolvedValue({active:()=>false,data:{messages:['revoked-message']}});
  expect((await historyContext(text,read,plan(op),signal)).messages).toBeUndefined();
  expect(['列出我所在的群','上周会议纪要','查下测试群里说了什么'].every(asksHistory)).toBe(true);
  expect(['读取我的 WPS 智能文档','列出最近 7 天的 WPS 会议','你好'].some(asksHistory)).toBe(false);
});
