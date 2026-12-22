import { describe, expect, test } from 'vitest';
import { CallerIdentity } from '../src/caller-identity.js';
import type { RequestOptions } from '../src/client.js';
import { requestContext } from '../src/context.js';

type Answer = unknown | Error | (() => Promise<unknown>);

function identity(
  answer: Answer,
  timeoutMs?: number
): {
  find: CallerIdentity['find'];
  known: CallerIdentity['known'];
  seen: Array<{ path: string; lane: string; token?: string; signal: boolean }>;
  clock: { now: number };
} {
  const seen: Array<{ path: string; lane: string; token?: string; signal: boolean }> = [];
  const clock = { now: 1_000_000 };
  const client = {
    async request(path: string, options: RequestOptions): Promise<unknown> {
      const context = requestContext();
      seen.push({
        path,
        lane: options.lane,
        token: context?.userToken,
        signal: context?.signal instanceof AbortSignal,
      });
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? (answer as () => Promise<unknown>)() : answer;
    },
  };
  const subject = new CallerIdentity(client, () => clock.now, timeoutMs);
  return {
    find: (token) => subject.find(token),
    known: (token) => subject.known(token),
    seen,
    clock,
  };
}

const profile = (data: Record<string, unknown>): unknown => ({ success: true, data });

describe('CallerIdentity', () => {
  test('asks v1 for the user with the caller token and a deadline', async () => {
    const { find, seen } = identity(profile({ id: 42, email: 'owner@example.test' }));
    await expect(find('ag_at_a')).resolves.toEqual({ userId: '42', email: 'owner@example.test' });
    expect(seen).toEqual([{ path: '/user/data', lane: 'user', token: 'ag_at_a', signal: true }]);
  });

  test('gives up when the API does not answer in time', async () => {
    let reason: unknown;
    const { find } = identity(
      () =>
        new Promise((_resolve, reject) => {
          const signal = requestContext()!.signal!;
          signal.addEventListener('abort', () => {
            reason = signal.reason;
            reject(signal.reason);
          });
        }),
      20
    );
    const started = performance.now();
    await expect(find('ag_at_slow')).resolves.toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect((reason as Error).name).toBe('TimeoutError');
  });

  test('keeps a named person for an hour per token', async () => {
    const { find, seen, clock } = identity(profile({ id: 42 }));
    await find('ag_at_a');
    clock.now += 60 * 60_000 - 1;
    await expect(find('ag_at_a')).resolves.toEqual({ userId: '42' });
    expect(seen).toHaveLength(1);
    await find('ag_at_b');
    expect(seen).toHaveLength(2);
    clock.now += 1;
    await find('ag_at_a');
    expect(seen).toHaveLength(3);
  });

  test('a failed lookup names nobody and is not repeated for a minute', async () => {
    const { find, seen, clock } = identity(new Error('Altegio request failed (401)'));
    await expect(find('ag_at_a')).resolves.toBeUndefined();
    clock.now += 59_999;
    await expect(find('ag_at_a')).resolves.toBeUndefined();
    expect(seen).toHaveLength(1);
    clock.now += 1;
    await find('ag_at_a');
    expect(seen).toHaveLength(2);
  });

  test('overlapping requests of one token share one lookup', async () => {
    let release: (value: unknown) => void = () => undefined;
    const pending = new Promise((resolve) => (release = resolve));
    const { find, seen } = identity(() => pending);
    const both = Promise.all([find('ag_at_a'), find('ag_at_a')]);
    release(profile({ id: 7 }));
    await expect(both).resolves.toEqual([{ userId: '7' }, { userId: '7' }]);
    expect(seen).toHaveLength(1);
  });

  test('asks for at most 32 tokens at once and does not remember the ones it skipped', async () => {
    let release: (value: unknown) => void = () => undefined;
    const pending = new Promise((resolve) => (release = resolve));
    const { find, seen } = identity(() => pending);
    const running = Array.from({ length: 32 }, (_, index) => find(`ag_at_${index}`));
    await expect(find('ag_at_extra')).resolves.toBeUndefined();
    expect(seen).toHaveLength(32);
    release(profile({ id: 7 }));
    await Promise.all(running);
    await expect(find('ag_at_extra')).resolves.toEqual({ userId: '7' });
  });

  test('tells a known person without asking', async () => {
    const { find, known, seen, clock } = identity(profile({ id: 42 }));
    expect(known('ag_at_a')).toBeUndefined();
    expect(seen).toEqual([]);
    await find('ag_at_a');
    expect(known('ag_at_a')).toEqual({ userId: '42' });
    clock.now += 60 * 60_000;
    expect(known('ag_at_a')).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  test.each([
    ['a numeric string id', { id: '42' }, { userId: '42' }],
    [
      'an e-mail the proxy would not take',
      { id: 42, email: 'name with space@example.test' },
      { userId: '42' },
    ],
    ['an empty e-mail', { id: 42, email: '' }, { userId: '42' }],
    ['no id', { email: 'owner@example.test' }, undefined],
    ['id zero', { id: 0 }, undefined],
    ['a negative id', { id: -5 }, undefined],
    ['an id too long for the proxy', { id: '1234567890123' }, undefined],
    ['an id that is not a number', { id: '42; drop' }, undefined],
  ])('%s', async (_case, data, expected) => {
    const { find } = identity(profile(data));
    await expect(find('ag_at_a')).resolves.toEqual(expected);
  });

  test('an answer without the data envelope names nobody', async () => {
    const { find } = identity({ message: '<html>Sign in</html>' });
    await expect(find('ag_at_a')).resolves.toBeUndefined();
  });
});
