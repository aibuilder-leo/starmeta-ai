import { expect, it } from 'vitest';
import { DecisionBody, reworkComment } from '../src/rd/browser';

const members = ['阿程', '阿程同学', '阿程', '小禾', 'Lee', '设计 团队'];

it('requires feedback only for rejection, excluding empty and invisible input', () => {
  const reject = { decision: 'reject', expectedVersion: 3 };
  for (const comment of [undefined, ' \n\u200b　', '＠', '@ ，：']) {
    expect(DecisionBody.safeParse({ ...reject, comment }).success).toBe(false);
  }
  for (const decision of ['accept', 'partial']) {
    expect(DecisionBody.safeParse({ decision, expectedVersion: 3 }).success).toBe(true);
  }
  const original = { ...reject, comment: ' 请核对前台提示。 ', commentIds: ['c1'] };
  expect(DecisionBody.parse(original)).toEqual(original);
});

it('removes leading task member labels, preserving the actual comment and any inline mentions', () => {
  for (const text of [' @阿程 ', '@阿程同学', '＠阿程，@小禾\n@Lee @设计 团队：\u200b', '@阿程@小禾。']) {
    expect(reworkComment(text, members)).toBe('');
  }
  expect(reworkComment('＠阿程同学、@小禾：请与 @Lee 核对\n第二行  ', members)).toBe('请与 @Lee 核对\n第二行');
  expect(reworkComment('@阿程补测试', members)).toBe('补测试');
  expect(reworkComment('@Lee2 是用户名', members)).toBe('@Lee2 是用户名');
  expect(reworkComment('检查 a@Lee.com', members)).toBe('检查 a@Lee.com');
});

it('rejects member labels separated only by sentence punctuation, including mixed full-width labels', () => {
  for (const separator of ['。', '. ', ' ？！', '…', '!\n', '？； ', '、 ', ' / ']) {
    expect(reworkComment('@阿程' + separator + '＠小禾。', members)).toBe('');
  }
  expect(reworkComment('@阿程。@小禾：请补测', members)).toBe('请补测');
  expect(reworkComment('@阿程 .env 文件不要提交', members)).toBe('.env 文件不要提交');
  expect(reworkComment('@小禾 !flag 条件有误', members)).toBe('!flag 条件有误');
});

it('preserves a scoped package when a member has the same name as its scope', () => {
  const team = [...members, 'org', 'org.tools'];
  for (const text of ['@org/pkg', '@org/pkg 的导入路径不对', '@org.tools/ui-core@2', '@org-dev/tool/src 必须保留']) {
    expect(reworkComment(text, team)).toBe(text);
    expect(reworkComment('@阿程 @org。' + text, team)).toBe(text);
  }
  expect(reworkComment('@org 请更新 @org/pkg', team)).toBe('请更新 @org/pkg');
});

it('distinguishes slash-containing member names from paths and scopes', () => {
  const team = [...members, 'QA', 'QA/Frontend', 'vite'];
  for (const text of ['@QA/Frontend ', '@QA/Frontend...', '＠QA/Frontend。', '@阿程 / @QA/Frontend']) {
    expect(reworkComment(text, team)).toBe('');
  }
  expect(reworkComment('@QA/Frontend 请补测', team)).toBe('请补测');
  for (const text of ['/@vite/client', '/@QA/Frontend', '@QA/Frontend-kit', '@vite/client', '@Lee.tools']) {
    expect(reworkComment('@阿程 ' + text + ' 路径有误', team)).toBe(text + ' 路径有误');
  }
});

it('rejects separated labels without stripping similarly named packages or literal paths', () => {
  const team = ['web/ui', '阿程', '小禾'];
  for (const s of [' /', '/', '｜', '、', ' · ', ' → ', '😃 ', '\n/ ']) {
    expect(reworkComment('@阿程' + s + '@小禾', team)).toBe('');
  }
  for (const list of ['- @小禾\n- @阿程', '• @阿程', '1. @小禾\n2. @阿程']) expect(reworkComment(list, team)).toBe('');
  expect(reworkComment('- @阿程 补测试', team)).toBe('- @阿程 补测试');
  expect(reworkComment('/@小禾', team)).toBe('/@小禾');
  expect(reworkComment('@阿程 `/@小禾`', team)).toBe('`/@小禾`');
  for (const s of ['@web/ui@2 有回归，请补测', '@web/ui@>=2 请补测', '/@小禾 这个地址要保留', '输入 @ 后应仍可提交']) {
    expect(reworkComment('@阿程 ' + s, team)).toBe(s);
  }
});
