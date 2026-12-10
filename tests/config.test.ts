import { describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('configuration', () => {
  test('loads the HTTP capacity override and its measured default', () => {
    expect(loadConfig({ ALTEGIO_PARTNER_TOKEN: 'partner-token' }).MCP_HTTP_MAX_SESSIONS).toBe(384);
    expect(
      loadConfig({ ALTEGIO_PARTNER_TOKEN: 'partner-token', MCP_HTTP_MAX_SESSIONS: '256' })
        .MCP_HTTP_MAX_SESSIONS
    ).toBe(256);
  });

  test.each(['', '0', '-1', '1.5', 'invalid', 'Infinity'])(
    'rejects invalid HTTP capacity %s at boot',
    (value) => {
      expect(() =>
        loadConfig({ ALTEGIO_PARTNER_TOKEN: 'partner-token', MCP_HTTP_MAX_SESSIONS: value })
      ).toThrow();
    }
  );
});
