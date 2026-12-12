import { z } from 'zod';

const id = z.string().trim().min(1).max(160);
export const GithubMentionPolicy = z.strictObject({ enabled: z.boolean(), expectedVersion: z.number().int().nonnegative(),
  bot: z.string().trim().regex(/^[\p{L}\p{N}_-]{1,40}$/u).default('星伴') });
export const GithubMemberBinding = z.strictObject({ login: z.string().regex(/^[a-z0-9-]{1,39}$/i).nullable() });
export const WpsCardAction = z.strictObject({ cardId: z.uuid(), tenantId: id, wpsUserId: id, action: z.literal('approve') });

export const ReviewCommand = z.strictObject({
  requestId: z.uuid(),
  text: z.string().trim().regex(/^\/review\s+https:\/\/github\.com\/[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}\/pull\/[1-9]\d{0,9}\/?$/iu,
    '请填写 /review https://github.com/组织/仓库/pull/编号'),
}).transform(({ requestId, text }) => {
  const parts = text.split('/');
  return { requestId, text, repository: parts[4] + '/' + parts[5], iid: Number(parts[7]) };
});
