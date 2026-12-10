# Altegio Integrations Hub MCP

TypeScript MCP server for the Altegio Integrations Hub, backed by the first-party Developer Cabinet API and catalogue endpoints.

## Before changes

1. Read `docs/marketplace-internals.md`.
2. Verify routes and DTOs against `/Users/ypetrou/Developer/biz.erp`.
3. Verify public contracts against `/Users/ypetrou/Developer/biz.erp.api.docs`.
4. Keep internal Developer Cabinet and backoffice routes explicitly labelled; never present them as public API.

## Commands

```bash
npm ci
npm run check
```

## Safety invariants

- Every mutation has `mode: plan | apply`; `plan` performs no write request.
- Destructive or production-sensitive operations require an exact confirmation phrase.
- Keep Marketplace administration outside the server. Application-specific Developer Cabinet operations check ownership in the current caller’s account.
- Never log or return credentials. Preserve recursive secret redaction.
- Before creating an application, check for its slug in the selected developer account.

## MCP servers

Project MCP servers are declared in `.mcp.json` (altegio-integrations-hub, altegio-bi-data, altegio-support) and auto-approved via `.claude/settings.json`. First use on a machine: `/mcp` → Authenticate (Google). claude.ai connectors this project normally needs: Slack. Every other connector (Notion, Gmail, Google Drive, Atlassian, Whisper Flow, Kommo, Cognee) stays off by default; enable one for the current session only when the task needs it.
