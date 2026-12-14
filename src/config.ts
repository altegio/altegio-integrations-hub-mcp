import { resolve } from 'node:path';
import { z } from 'zod';

// A line left empty in .env (`ALTEGIO_PARTNER_TOKEN=`) means the setting is not used.
const optionalSecret = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(1).optional()
);

export const ConfigSchema = z.object({
  ALTEGIO_PARTNER_TOKEN: optionalSecret,
  ALTEGIO_USER_TOKEN: optionalSecret,
  ALTEGIO_API_BASE: z.string().url().default('https://api.alteg.io/api/v1'),
  ALTEGIO_API_V3_BASE: z.string().url().default('https://api.alteg.io/api/v3'),
  ALTEGIO_APP_BASE: z.string().url().default('https://app.alteg.io'),
  /** The address hosts connect to; names this server in the 401 challenge of a refused token. */
  MCP_PUBLIC_BASE_URL: z.string().url().default('https://mcp.alteg.io/integrations-hub'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8094),
  MCP_HTTP_HOST: z.string().min(1).default('127.0.0.1'),
  MCP_HTTP_ALLOWED_HOSTS: z.string().default('localhost,mcp.alteg.io'),
  MCP_HTTP_ALLOWED_ORIGINS: z
    .string()
    .default('https://mcp.alteg.io,https://claude.ai,https://chatgpt.com'),
  MCP_HTTP_MAX_SESSIONS: z.coerce.number().int().min(1).default(384),
  INTEGRATIONS_HUB_MCP_STATE_DIR: z.string().default('.integrations-hub-mcp'),
  INTEGRATIONS_HUB_REQUIRE_HUB_GRANT: z
    .enum(['', '0', '1', 'false', 'true'])
    .default('')
    .transform((value) => value === '1' || value === 'true'),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.parse({
    ...env,
    INTEGRATIONS_HUB_MCP_STATE_DIR:
      env.INTEGRATIONS_HUB_MCP_STATE_DIR ?? env.MARKETPLACE_MCP_STATE_DIR,
  });
  return {
    ...parsed,
    INTEGRATIONS_HUB_MCP_STATE_DIR: resolve(parsed.INTEGRATIONS_HUB_MCP_STATE_DIR),
  };
}
