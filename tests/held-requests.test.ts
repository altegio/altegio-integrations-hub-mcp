import { describe, expect, test } from 'vitest';
import { HeldRequests, isRequest } from '../src/held-requests.js';

const call = (id: number | string): object => ({ jsonrpc: '2.0', id, method: 'tools/call' });
const cancel = (requestId?: unknown): object => ({
  jsonrpc: '2.0',
  method: 'notifications/cancelled',
  params: { requestId },
});

describe('HeldRequests', () => {
  const session = {};

  test('marks a held request that its session cancelled', () => {
    const requests = new HeldRequests();
    const held = requests.hold(session, [call(1), call(2)]);
    requests.accept(session, cancel(1));
    expect([...held.cancelled]).toEqual([1]);
  });

  test('keeps nothing for a cancellation that names no held request of the session', () => {
    const requests = new HeldRequests();
    const held = requests.hold(session, call(1));
    requests.accept(session, cancel(2));
    requests.accept(session, cancel('1'));
    requests.accept(session, cancel(undefined));
    requests.accept({}, cancel(1));
    requests.accept(session, { jsonrpc: '2.0', method: 'notifications/cancelled' });
    requests.accept(session, { jsonrpc: '2.0', method: 'notifications/progress', params: {} });
    expect(held.cancelled.size).toBe(0);
  });

  test('leaves a request to the transport from the moment the transport takes it', () => {
    const requests = new HeldRequests();
    const held = requests.hold(session, [call(1), call(2)]);
    requests.accept(session, call(1));
    requests.accept(session, cancel(1));
    requests.accept(session, cancel(2));
    expect([...held.cancelled]).toEqual([2]);
  });

  test('forgets a request that never reached the transport', () => {
    const requests = new HeldRequests();
    const held = requests.hold(session, call(1));
    held.release();
    requests.accept(session, cancel(1));
    expect(held.cancelled.size).toBe(0);
  });

  test.each([
    ['a request', call(1), true],
    ['a batch', [call(1)], false],
    ['a notification', cancel(1), false],
    ['an answer of the client', { jsonrpc: '2.0', id: 1, result: {} }, false],
    ['no body', undefined, false],
    ['a body that is no message', 'text', false],
  ])('%s: is a request = %s', (_case, body, expected) => {
    expect(isRequest(body)).toBe(expected);
  });
});
