import { expect, it } from 'vitest';
import {
  WpsGatewayRpc, WpsNotification, WpsPilot, WpsReply, WpsRobotMessage, WpsTurn, WpsWebLogin, WpsWebSession, WpsWebStart,
} from '../src/rd';

it('keeps WPS web login identity, tokens and redirect targets off the browser protocol', () => {
  const challenge = 'a'.repeat(43);
  const request = { challenge, code: 'temporary' };
  const proof = { companyId: 't', wpsUserId: 'u', expiresIn: 600 };
  expect(WpsWebStart.parse({ appId: 'app', challenge }).challenge).toBe(challenge);
  expect(WpsWebLogin.parse(request)).toEqual(request);
  for (const fields of [{ challenge: '' }, { code: 'x\n' }, { code: 'x'.repeat(2049) }, { ...proof }, { userId: 'u' }, { returnTo: '/' }]) {
    expect(WpsWebLogin.safeParse({ ...request, ...fields }).success).toBe(false);
  }
  expect(WpsGatewayRpc.login.input.safeParse(request).success).toBe(false);
  expect(WpsGatewayRpc.login.output.parse(proof)).toEqual(proof);
  expect(WpsGatewayRpc.login.output.safeParse({ ...proof, access_token: 'extra' }).success).toBe(false);
  expect(WpsGatewayRpc.login.output.safeParse({ ...proof, expiresIn: 0 }).success).toBe(false);
  expect(WpsWebSession.safeParse({ ok: true, ...proof }).success).toBe(false);
});

it('limits gateway operations to typed inputs and results', () => {
  expect(WpsGatewayRpc.pull.input.safeParse({ url: 'https://example.org' }).success).toBe(false);
  expect(WpsGatewayRpc.user.output.safeParse({ active: true, email: null }).success).toBe(true);
  expect(WpsGatewayRpc.send.input.safeParse({ target: 'user', text: 'hi', id: '*' }).success).toBe(false);
  expect(WpsGatewayRpc.ack.input.safeParse({ messageId: 'msg' }).success).toBe(false);
});

it('scopes a pilot to two distinct accounts and named groups', () => {
  const a = { userId: 'a', wpsUserId: 'one' }, b = { userId: 'b', wpsUserId: 'two' };
  const pilot = { projectId: 'test', users: [a, b], groups: ['group'] };
  expect(WpsPilot.parse(pilot)).toEqual(pilot);
  for (const users of [[a], [a, a], [a, b, a], [a, { ...b, userId: 'a' }], [a, { ...b, wpsUserId: 'one' }]]) {
    expect(WpsPilot.safeParse({ ...pilot, users }).success).toBe(false);
  }
  expect(WpsPilot.safeParse({ ...pilot, groups: ['*'] }).success).toBe(false);
});

it('keeps caller identity and destination out of external text and replies', () => {
  const body = { chatId: 'g', chatType: 'group', text: '派活 修复排版' };
  const event = { ...body, companyId: 'tenant', senderId: 'user', messageId: 'm', sendTime: 123 };
  expect(WpsRobotMessage.parse(event)).toEqual(event);
  expect(WpsRobotMessage.safeParse({ ...event, projectId: 'other' }).success).toBe(false);
  expect(WpsTurn.safeParse({ ...body, requestId: 'm', projectId: 'p', bindingKey: 'k' }).success).toBe(true);
  expect(WpsReply.safeParse({ target: 'user', text: '提醒', userId: 'other' }).success).toBe(false);
  expect(WpsNotification.safeParse({ projectId: 'p', taskId: 't', userId: 'a', since: new Date().toISOString(), kind: 'gate' }).success).toBe(true);
});
