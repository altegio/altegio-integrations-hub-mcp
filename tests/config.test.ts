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

  test('uses the Integrations Hub state directory name', () => {
    const config = loadConfig({
      ALTEGIO_PARTNER_TOKEN: 'partner-token',
      INTEGRATIONS_HUB_MCP_STATE_DIR: '/tmp/integrations-hub-state',
    });

    expect(config.INTEGRATIONS_HUB_MCP_STATE_DIR).toBe('/tmp/integrations-hub-state');
  });

  test('accepts the former state directory variable during migration', () => {
    const config = loadConfig({
      ALTEGIO_PARTNER_TOKEN: 'partner-token',
      MARKETPLACE_MCP_STATE_DIR: '/tmp/marketplace-state',
    });

    expect(config.INTEGRATIONS_HUB_MCP_STATE_DIR).toBe('/tmp/marketplace-state');
  });

  test('v1 partner token is optional so a v3-only stdio run can start', () => {
    const config = loadConfig({});
    expect(config.ALTEGIO_PARTNER_TOKEN).toBeUndefined();
    expect(config.ALTEGIO_API_V3_BASE).toBe('https://api.alteg.io/api/v3');
    expect(config.INTEGRATIONS_HUB_REQUIRE_HUB_GRANT).toBe(false);
  });

  test.each([
    ['1', true],
    ['true', true],
    ['0', false],
    ['false', false],
    ['', false],
  ])('reads the Hub grant flag %j as %s', (value, expected) => {
    expect(
      loadConfig({ INTEGRATIONS_HUB_REQUIRE_HUB_GRANT: value }).INTEGRATIONS_HUB_REQUIRE_HUB_GRANT
    ).toBe(expected);
  });

  test('rejects an unknown Hub grant flag value at boot', () => {
    expect(() =>
      loadConfig({
        ALTEGIO_PARTNER_TOKEN: 'partner-token',
        INTEGRATIONS_HUB_REQUIRE_HUB_GRANT: 'yes',
      })
    ).toThrow();
  });

  test('an empty token setting counts as unset, so a copied .env without a partner token boots', () => {
    const config = loadConfig({ ALTEGIO_PARTNER_TOKEN: '', ALTEGIO_USER_TOKEN: '' });
    expect(config.ALTEGIO_PARTNER_TOKEN).toBeUndefined();
    expect(config.ALTEGIO_USER_TOKEN).toBeUndefined();
  });
});
