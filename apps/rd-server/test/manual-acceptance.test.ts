import { expect, it } from 'vitest';
import { commandCheck } from '../src/verify';

it('leaves scope and publishing claims for manual confirmation even when the command succeeds', () => {
  const result = (text: string, status: 'pass' | 'fail') => commandCheck(text, {
    text, commandIds: ['test-1'], required: true,
  }, [{ commandId: 'test-1', status }]);
  for (const text of ['仅新增示例和测试，运行 node --test。', '测试全部通过，不推送分支。', 'Only modify README and run tests']) {
    expect(result(text, 'pass').result).toBe('unverified');
    expect(result(text, 'fail').result).toBe('fail');
  }
  expect(result('运行 node --test', 'pass').result).toBe('pass');
});
