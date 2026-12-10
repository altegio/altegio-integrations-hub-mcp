# Altegio Integrations Hub MCP

MCP server for managing developer accounts, preparing Altegio Integrations Hub applications for moderation and reading their statistics and reviews. It uses catalogue endpoints and the authenticated first-party Developer Cabinet API.

Marketplace administration is intentionally excluded. Moderation decisions, publication, ranking, commissions, application removal by moderators, and special-offer management belong in a separate moderator-only skill or service.

**Hosted MCP address:** `https://mcp.alteg.io/integrations-hub`.
This is the address to paste into a remote MCP client. The older
`/public/integrations-hub/mcp` path was retired on 2026-09-28: it answers `410`
naming this address, and a client still on it signs in again here.

## Connect in minutes

Use the [one-click connection guide](https://mcp.alteg.io/connect/integrations-hub)
for Claude, Cursor, VS Code, Codex, Gemini CLI, or ChatGPT. Sign in with the
Altegio account that owns your developer applications. The hosted route does
not require you to run this repository or paste a Partner Token into the client.

For Claude Code:

```bash
claude mcp add --transport http altegio-integrations-hub https://mcp.alteg.io/integrations-hub
```

Then run `/mcp` and choose **Authenticate**. Start by listing your developer
accounts and asking the assistant to read the safe rollout resource and plan a
private draft before applying any write.

See the [developer landing page](https://developer.alteg.io/en/developers/integrations-hub-mcp.md)
for capabilities and more connection options, or the
[Developer Tools API](https://developer.alteg.io/en/developers/openapi.yaml)
if you prefer direct REST calls.

## What it covers

The [generated tool inventory](docs/tools.md) and [JSON schemas](docs/tools.json) describe the current owner-facing tools:

- Developer accounts: `integrations_hub_list_developer_accounts`, `integrations_hub_create_developer_account`, `integrations_hub_update_developer_account`, `integrations_hub_delete_developer_account`.
- Applications/card: `integrations_hub_list_applications`, `integrations_hub_get_application`, `integrations_hub_get_catalog_metadata`, `integrations_hub_list_available_rights`, `integrations_hub_create_application`, `integrations_hub_update_application`.
- Moderation: `integrations_hub_save_moderation_instructions`, `integrations_hub_submit_for_moderation`.
- Entity frame declarations: `integrations_hub_list_entity_frames`, `integrations_hub_replace_entity_frames`.
- Analytics: `integrations_hub_get_statistics`, `integrations_hub_get_conversion_statistics`, `integrations_hub_list_reviews`.

It also serves `feedback_submit`, on the same contract as Altegio Pro MCP: an agent reports a bug or a missing capability, and the server writes one masked `agent_feedback` line to its own log (no other sink; nothing in Altegio changes). A failed call with an Altegio 5xx or an unexpected error ends with one sentence pointing at it; validation, auth, other 4xx, timeouts and network failures do not. Reports are limited to 5 per 10 minutes per user (else per session); a refusal carries `error_class: "rate_limited"`. Operators can inspect these masked feedback events in their deployment’s server logs.

MCP resources:

- `altegio://integrations-hub/internals` — Developer Cabinet contracts, statistics and reviews;
- `altegio://integrations-hub/embedded-surfaces` — embedded UI contracts and viewer identity;
- `altegio://integrations-hub/safe-e2e` — prepare a private draft and submit it for human moderation;
- `altegio://integrations-hub/tool-boundaries` — public/internal classifications and safety rules.

Prompt: `integrations_hub_safe_draft_rollout`.

## Safety model

Every Altegio mutation takes `mode: plan | apply`. Plan mode sends no write request. Deleting a developer account, updating an application, submitting for moderation and replacing entity frames require exact confirmation. Application creation checks the slug in the caller’s account before writing.

Bind an existing partner system in the Developer Cabinet UI. The server recursively redacts credentials from tool results, including tokens nested in developer account metadata.

## Configuration

```env
ALTEGIO_PARTNER_TOKEN=bootstrap-partner-token
ALTEGIO_USER_TOKEN=optional-for-local-stdio
ALTEGIO_API_BASE=https://api.alteg.io/api/v1
PORT=8094
```

The public platform route authenticates through Altegio OAuth/raw token and forwards the current user token as `X-Altegio-User-Token`. `ALTEGIO_USER_TOKEN` is only for a private local stdio process.

## Media assets

The MCP does not generate logos, covers, screenshots, or videos. Generate or prepare those assets with a separate image/video tool, then include them in the full application update:

- `icon`: pass a `data:image/...;base64,...` data URL to upload a new icon into Marketplace storage. Omit `icon` when the current icon should remain unchanged. Any other string is rejected by the schema: Biz.ERP stores the decoded bytes verbatim without validating them as an image, so round-tripping the hosted icon URL returned by a read silently replaces the icon with a corrupt file.
- `promo_materials` with `type: image`: pass a base64 image data URL to upload a new image, or preserve an existing Marketplace-hosted image URL/path returned by the application read.
- `promo_materials` with `type: video`: pass the video reference or URL. This application endpoint does not upload video bytes.

`integrations_hub_update_application` remains a full replacement. Read the application first and preserve the complete `promo_materials` list, because omitted materials are deleted. The MCP intentionally does not expose the unrelated generic multipart `/image/upload` route or provide general-purpose asset hosting.

## Run locally

Use Node.js 26.13.0 and npm 12.2.2. Node.js 24.22.2 is also supported. The package has not been published to npm; run from a source checkout or build an installable tarball with `npm pack`.

```bash
npx --yes npm@12.2.2 ci --ignore-scripts
cp .env.example .env
# Set ALTEGIO_PARTNER_TOKEN in .env.
npm run build
npm run start:http
```

Health: `GET http://localhost:8094/health`. MCP Streamable HTTP: `/mcp`. For local stdio, set `ALTEGIO_USER_TOKEN` and run `node dist/index.js`. HTTP requires the authenticated caller token on each request and never uses the stdio token. Keep the HTTP backend behind your trusted authentication proxy; see [SECURITY.md](SECURITY.md).

Local HTTP binds to `127.0.0.1`; `MCP_HTTP_HOST` controls the bind address. `MCP_HTTP_ALLOWED_HOSTS` accepts comma-separated hostnames (default `localhost,mcp.alteg.io`); IP literals are accepted for private backend routing. `MCP_HTTP_ALLOWED_ORIGINS` is an exact comma-separated origin allowlist (default `https://mcp.alteg.io,https://claude.ai,https://chatgpt.com`). Requests without Origin are allowed; unlisted origins and hostnames are rejected before session creation. These checks do not authenticate a proxy.

The SDK v2 migration preserves the existing 2025-era protocol handshake; it does not enable the 2026 protocol. A credential-free [library example](examples/server.mjs) runs with `node examples/server.mjs` after building.

## Verification

```bash
npm run check
docker build -t altegio-integrations-hub-mcp .
docker run --rm --read-only --tmpfs /tmp --cap-drop=ALL --security-opt=no-new-privileges \
  -p 127.0.0.1:8094:8094 \
  -e ALTEGIO_PARTNER_TOKEN=synthetic-smoke altegio-integrations-hub-mcp
```

Tests cover schemas/safety, agent feedback (schema, masking, rate limit, event shape, nudge), request-scoped authentication, upstream error normalization, the owner-only tool inventory, plan no-op behavior, application idempotency, Streamable HTTP initialization, and the SIGTERM shutdown (stop line, bounded drain).

A historical contract review is [docs/AUDIT-2026-09-19.md](docs/AUDIT-2026-09-19.md). The two entity-frame tools publish MCP output schemas; many other tools return raw or lightly wrapped upstream output.

Live mutation tests are intentionally not part of CI because they would create Marketplace state. Use the `integrations_hub_safe_draft_rollout` prompt with a developer account approved for testing.

## Known platform limits

- Saving entity-frame declarations never backfills existing installations; a location copies them at install time. The code gates are gone on Biz.ERP `master` and the declarations endpoint answers in production, but no entity tab has been confirmed in a production UI.
- Entity frame URLs are origin-bound: redirects to a different origin break `postMessage`. Per-location limits are global across applications: employee 1, client 1, visit 5.
- The settings-iframe hand-off `user_data` is base64 JSON, not ciphertext; `user_data_sign` is its HMAC-SHA256 under the partner token, and `salon_id` beside it is unsigned.
- An embedded surface cannot use cookies (cross-site iframe); carry the session in the rendered document and allow framing with CSP `frame-ancestors`.

Read [docs/marketplace-internals.md](docs/marketplace-internals.md) before adding or changing operations. For applications that deliver code into the booking widget — analytics counters, tag managers, booking-form injections, and the dormant `type='plugin'` application class — read [docs/widget-analytics-and-plugins.md](docs/widget-analytics-and-plugins.md). For surfaces rendered inside the ERP — the Settings tab, entity tabs, signing a person in without OAuth, and editing a live application card — read [docs/embedded-surfaces.md](docs/embedded-surfaces.md).

HTTP sessions share `MCP_HTTP_MAX_SESSIONS` (default 384, including pending
initializes) and expire after 30 idle minutes. Tune capacity against the
container heap budget; the fleet uses 384 with 256 MiB of Node old-space.
In-flight POST responses remain protected; an idle SSE stream alone does not
keep a session alive. Expired IDs return 404 for client reinitialization, and
new initialization at capacity returns 503 with `Retry-After: 60`. Shutdown
closes the remaining transports after draining active requests.

## Contributing and maintenance

The [maintenance record](docs/maintenance.md) documents the dependency choices and verification limits. See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [the code of conduct](CODE_OF_CONDUCT.md), [CHANGELOG.md](CHANGELOG.md), and [RELEASING.md](RELEASING.md). Distributed under the [MIT license](LICENSE).
