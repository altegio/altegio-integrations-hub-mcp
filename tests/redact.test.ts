import { describe, expect, test } from 'vitest';
import { redactSecrets } from '../src/redact.js';

describe('redactSecrets', () => {
  test('recursively removes credentials without hiding validation booleans', () => {
    expect(
      redactSecrets({
        partner_system: { token: 'partner-secret' },
        applications: [{ application_token: 'user-secret', id: 7 }],
        token_valid: true,
      })
    ).toEqual({
      partner_system: { token: '[REDACTED]' },
      applications: [{ application_token: '[REDACTED]', id: 7 }],
      token_valid: true,
    });
  });

  test('masks v3 client and webhook secrets at any depth but keeps their timestamps', () => {
    expect(
      redactSecrets({
        oauth_client: { client_id: 'ag_client_1', client_secret: 'cs', secret_issued_at: 'x' },
        data: [{ webhook: { secret: 'whsec_1' } }],
      })
    ).toEqual({
      oauth_client: {
        client_id: 'ag_client_1',
        client_secret: '[REDACTED]',
        secret_issued_at: 'x',
      },
      data: [{ webhook: { secret: '[REDACTED]' } }],
    });
  });
});
