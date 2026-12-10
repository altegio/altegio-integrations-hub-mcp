import { z } from 'zod';

export const ConfigSchema = z.object({
  ALTEGIO_PARTNER_TOKEN: z.string().min(1),
  ALTEGIO_USER_TOKEN: z.string().min(1).optional(),
  ALTEGIO_API_BASE: z.string().url().default('https://api.alteg.io/api/v1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8094),
  MCP_HTTP_HOST: z.string().min(1).default('127.0.0.1'),
  MCP_HTTP_ALLOWED_HOSTS: z.string().default('localhost,mcp.alteg.io'),
  MCP_HTTP_ALLOWED_ORIGINS: z
    .string()
    .default('https://mcp.alteg.io,https://claude.ai,https://chatgpt.com'),
  MCP_HTTP_MAX_SESSIONS: z.coerce.number().int().min(1).default(384),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return ConfigSchema.parse(env);
}
