import { expect, it } from 'vitest';
import { ReviewCommand } from '../src/rd';
it('accepts only a full GitHub PR URL, never credentials, queries or look-alikes', () => {
  const parse = (text: string) => ReviewCommand.safeParse({ requestId: 'abd250bc-a05c-4487-a363-41434f7e5f4b', text });
  const url = 'https://github.com/Acme/work.repo/pull/3';
  expect(parse('/REVIEW ' + url + '/')).toMatchObject({ success: true, data: { repository: 'Acme/work.repo', iid: 3 } });
  for (const bad of ['/reviewer ' + url, '/review ' + url + '?q=x', '/review ' + url.replace('github', 'github.com@github'), '/review ' + url.replace('pull','issues')])
    expect(parse(bad).success).toBe(false);
});
