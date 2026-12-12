import { expect, it } from 'vitest';
import { GroupPost, isMentionStart, resolveGroupMentions } from '../src/rd/browser';

const members = ['阿程', '阿程同学', 'Liz', '小林', '设计 团队'].map((name, i) => ({ id: String(i), name }));
it('accepts Chinese input methods, prefers the longest name and limits unique replies in text order', () => {
  expect(resolveGroupMentions('请＠阿程同学看看，@Liz！@Liz @设计 团队 @小林', members)).toEqual(['1', '2', '4']);
  expect(resolveGroupMentions('（@阿程）先和@小林讨论', members)).toEqual(['0', '3']);
  expect(members[0]?.name).toBe('阿程');
});
it('skips email and doubled at signs, invisible members, ambiguous names and nested names', () => {
  expect(isMentionStart('mail@Liz.com', 4)).toBe(false);
  expect(isMentionStart('先问＠', 2)).toBe(true);
  expect(resolveGroupMentions('a@Liz.com a＠Liz @@Liz ＠@Liz @Liz2 @Liz_ @其他', members)).toEqual([]);
  expect(resolveGroupMentions('@阿程同学', [...members, { id: '5', name: '阿程同学' }])).toEqual([]);
  expect(resolveGroupMentions('@阿程@小林', [...members, { id: '6', name: '阿程@小林' }])).toEqual(['6']);
});
it('accepts old clients and bounds the optional checked audience', () => {
  const post = { requestId: 'message', text: '讨论' };
  expect(GroupPost.parse(post)).toEqual(post);
  expect(GroupPost.safeParse({ ...post, expectedVersion: 2, mentionIds: ['1', '2'] }).success).toBe(true);
  expect(GroupPost.safeParse({ ...post, expectedVersion: 0 }).success).toBe(false);
  expect(GroupPost.safeParse({ ...post, mentionIds: ['1', '2', '3', '4'] }).success).toBe(false);
});
