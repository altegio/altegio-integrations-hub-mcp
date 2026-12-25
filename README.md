# Altegio Integrations Hub MCP

MCP server for creating, configuring, deploying, operating, and analyzing of developer-owned Altegio Integrations Hub applications. It wraps three deliberately separated surfaces:

- documented public/partner APIs (v1 applications);
- the authenticated Developer Cabinet API used by Biz.ERP itself (v1 applications);
- the Integrations Hub API v3 (`/api/v3`, marked `preview`) for v3 applications.

Marketplace administration is intentionally excluded. Moderation decisions, publication, ranking, commissions, application removal by moderators, and special-offer management belong in a separate moderator-only skill or service.

**Hosted MCP address:** `https://mcp.alteg.io/integrations-hub`.
This is the address to paste into a remote MCP client. The older
`/public/integrations-hub/mcp` path was retired on 2026-09-28: it answers `410`
naming this address, and a client still on it signs in again here.

## Connect in minutes

Use the [one-click connection guide](https://mcp.alteg.io/connect/integrations-hub)
for Claude, Cursor, VS Code, Codex, Gemini CLI, or ChatGPT. Sign in through
Altegio OAuth with the account that owns your developer applications, and
approve Integrations Hub access on the consent screen: read access is enough
for read tools and `plan`, writes need read and write. The hosted route does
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
- Applications/card: `integrations_hub_list_applications`, `integrations_hub_get_application`, `integrations_hub_get_catalog_metadata`, `integrations_hub_list_available_rights`, `integrations_hub_update_application`. They read and change existing v1 applications; this server does not create one.
- Moderation: `integrations_hub_save_moderation_instructions`, `integrations_hub_submit_for_moderation`.
- Frames/chat: `integrations_hub_list_entity_frames`, `integrations_hub_replace_entity_frames`, `integrations_hub_notify_chat_message`, `integrations_hub_install_sidebar_frame`, `integrations_hub_toggle_sidebar_highlight`.
- Installation: `integrations_hub_grant_location_access`, `integrations_hub_activate_installation`, `integrations_hub_get_installation_status`, `integrations_hub_list_installations`, `integrations_hub_uninstall`.
- Billing/notifications: `integrations_hub_list_tariffs`, `integrations_hub_get_payment_link`, `integrations_hub_record_payment`, `integrations_hub_refund_payment`, `integrations_hub_set_discount`, `integrations_hub_update_notification_channel`, `integrations_hub_set_sms_sender_names`.
- Analytics: `integrations_hub_get_statistics`, `integrations_hub_get_conversion_statistics`, `integrations_hub_list_reviews`.
- Lifecycle: `integrations_hub_validate_lifecycle_callback`.
- Webhooks: `integrations_hub_get_location_webhooks`, `integrations_hub_change_location_webhooks` (location-wide entity hooks). Read and update the separate application lifecycle `callback_url` through the application tools.
- v3 applications (API v3): `integrations_hub_v3_list_apps`, `integrations_hub_v3_get_app`, `integrations_hub_v3_create_app`, `integrations_hub_v3_update_app`, `integrations_hub_v3_get_scope_catalog`, `integrations_hub_v3_replace_app_scopes`, `integrations_hub_v3_get_app_redirect_uris`, `integrations_hub_v3_replace_app_redirect_uris`, `integrations_hub_v3_get_app_frames`, `integrations_hub_v3_replace_app_frames`, `integrations_hub_v3_get_publication`, `integrations_hub_v3_create_publication`, `integrations_hub_v3_update_publication`, `integrations_hub_v3_create_image_upload`, `integrations_hub_v3_list_publication_locales`, `integrations_hub_v3_update_publication_locale`, `integrations_hub_v3_submit_publication`. They cover the application, its scopes, the redirect URIs of its OAuth client, the places where it opens in Altegio, the publication card with its logo, gallery and texts in every language, and the submission for moderation. Only the OAuth client and webhook secrets stay in the Developer Hub. A refused submission returns `readiness.sections` with what is missing. Installations, payments, refunds and hooks of a v3 application are called by the application itself with its own token, not through this server. `partner_id` is the developer account id, the same as in the v1 tools.

Creating an application: `integrations_hub_v3_create_app` is the only create tool, so every application created through this server is a v3 one (OAuth and scopes, API v3). The server does not ask which version to create. A v1 application (the previous model with a partner token and system-user rights) is no longer created here; the v1 tools keep working with the existing ones.

It also serves `feedback_submit`, on the same contract as Altegio Pro MCP: an agent reports a bug or a missing capability, and the server writes one masked `agent_feedback` line to its own log (no other sink; nothing in Altegio changes). A failed call with an Altegio 5xx or an unexpected error ends with one sentence pointing at it; validation, auth, other 4xx, timeouts and network failures do not. Reports are limited to 5 per 10 minutes per user (else per session); a refusal carries `error_class: "rate_limited"`. Operators can inspect these masked feedback events in their deployment’s server logs.

Every tool call that ends with an error also writes one `tool_error` line to the same log: the tool, `plan` or `apply`, the status, the error text and the details the caller was answered with (secrets redacted, contact details masked, both bounded), the request id of the proxy in front of the server and a hash of the caller's token. It never carries the call's arguments or a token.

MCP resources:

- `altegio://integrations-hub/internals` — the complete source-referenced Biz.ERP implementation guide;
- `altegio://integrations-hub/embedded-surfaces` — embedded UI contracts and viewer identity;
- `altegio://integrations-hub/safe-e2e` — draft → configure → install → activate → verify → update → uninstall;
- `altegio://integrations-hub/tool-boundaries` — public/internal classifications and safety rules.
- `altegio://integrations-hub/webhooks` — entity and lifecycle event contracts, safe settings changes, and delivery limits.

Prompt: `integrations_hub_safe_draft_rollout`.

## Safety model

Every mutation requires `mode: plan | apply`, except `integrations_hub_v3_create_image_upload`, which only issues a one-time upload address. Plan mode sends no write request. Destructive and production-sensitive operations require an exact confirmation phrase. Payments and refunds use durable reservations before writing; ambiguous outcomes require reconciliation before retrying (see [RELEASING.md](RELEASING.md)). Payment records have a durable local idempotency store; activation status-checks before callback. The v3 API has no natural key for creation, so `integrations_hub_v3_create_app` needs an `idempotency_key` and reserves it durably before the request; after an unknown outcome it lists the possible matches instead of retrying. Replacing v3 scopes, submitting a v3 publication and changing a v3 application's setup or webhook address show their consequences in `plan` and need a confirmation phrase.

In HTTP mode with `INTEGRATIONS_HUB_REQUIRE_HUB_GRANT` on, every tool call except `feedback_submit` first asks the API what the caller's token can reach (`GET /oauth/accessible-resources`) and requires the Integrations Hub grant in the answer: `marketplace_apps:read` for read tools and `plan`, `marketplace_apps:write` for any `apply` and for `integrations_hub_v3_create_image_upload`. An expired or revoked token gets HTTP `401`, so the host refreshes it. The answer is not cached, so each tool call makes this one extra request, and no tool runs when the grant cannot be confirmed. See [docs/tool-boundaries.md](docs/tool-boundaries.md#integrations-hub-grant-check).

Partner operations are not authorized merely because a caller reached the public MCP endpoint. The server first checks that the caller's Altegio user can see the requested application in the stated developer account, then uses that account's `partner_system.token`. Transport authentication headers are never accepted as tool arguments. The optional `account.partner_token` on account creation only binds an existing partner system; `payload.partner_token` is accepted only by the callback-validation helper. Both are treated as secrets. Tokens, API keys, passwords, authorization headers, and secret keys are recursively redacted from tool results; secret-bearing settings are forwarded without logging.

## Configuration

```env
ALTEGIO_PARTNER_TOKEN=bootstrap-partner-token
ALTEGIO_USER_TOKEN=optional-for-local-stdio
ALTEGIO_API_BASE=https://api.alteg.io/api/v1
ALTEGIO_API_V3_BASE=https://api.alteg.io/api/v3
ALTEGIO_APP_BASE=https://app.alteg.io
MCP_PUBLIC_BASE_URL=https://mcp.alteg.io/integrations-hub
PORT=8094
INTEGRATIONS_HUB_MCP_STATE_DIR=.integrations-hub-mcp
INTEGRATIONS_HUB_REQUIRE_HUB_GRANT=
```

`ALTEGIO_PARTNER_TOKEN` is needed by the v1 tools only; the v3 tools send the user token alone. `INTEGRATIONS_HUB_REQUIRE_HUB_GRANT=1` (or `true`) turns on the Integrations Hub grant check in HTTP mode; it is off by default.

The public platform route authenticates through Altegio OAuth (authorization server `https://api.alteg.io`) and forwards the current user token as `X-Altegio-User-Token`. `ALTEGIO_USER_TOKEN` is only for a private local stdio process.

The proxy cannot read an Altegio access token (`ag_at_…`), so in HTTP mode the server tells it who the caller is: with `ALTEGIO_PARTNER_TOKEN` set, the first request of each such token asks `GET /api/v1/user/data` once (kept for an hour, a failure for a minute, at most 2 seconds) and every response carries `X-Altegio-User-Id` and, when Altegio names one, `X-Altegio-User-Email`. The proxy logs the id as the request's subject for the usage reports and strips both headers before the response leaves. A failed lookup only leaves the headers out.

## Media assets

The MCP does not generate logos, covers, screenshots, or videos. Generate or prepare those assets with a separate image/video tool.

For a v3 application an image is uploaded in two steps, and the file never passes through this server. `integrations_hub_v3_create_image_upload` returns a one-time address and a ready `curl_command`; run it with the path of the file and pass the returned `url` as `logo_url` of the publication card or as an image of `promo_materials` of a language card.

For a v1 application include the assets in the full application update:

- `icon`: pass a `data:image/...;base64,...` data URL to upload a new icon into Marketplace storage. Omit `icon` when the current icon should remain unchanged. Any other string is rejected by the schema: Biz.ERP stores the decoded bytes verbatim without validating them as an image, so round-tripping the hosted icon URL returned by a read silently replaces the icon with a corrupt file.
- `promo_materials` with `type: image`: pass a base64 image data URL to upload a new image, or preserve an existing Marketplace-hosted image URL/path returned by the application read.
- `promo_materials` with `type: video`: pass the video reference or URL. This application endpoint does not upload video bytes.

`integrations_hub_update_application` remains a full replacement. Read the application first and preserve the complete `promo_materials` list, because omitted materials are deleted. The MCP intentionally does not expose the unrelated generic multipart `/image/upload` route or provide general-purpose asset hosting.

## Run locally

Use Node.js 26.13.0 and npm 12.2.2. Node.js 24.22.2 is also supported. The package has not been published to npm; run from a source checkout or build an installable tarball with `npm pack`.

```bash
npx --yes npm@12.2.2 ci --ignore-scripts
cp .env.example .env
# Set ALTEGIO_PARTNER_TOKEN in .env (v1 tools only).
npm run build
npm run start:http
```

Health: `GET http://localhost:8094/health`. MCP Streamable HTTP: `/mcp`. For local stdio, set `ALTEGIO_USER_TOKEN` and run `node dist/index.js`. HTTP requires the authenticated caller token on each request and never uses the stdio token.

Stdio with a personal API key: set `ALTEGIO_USER_TOKEN` to a personal API key that has Integrations Hub access and leave `ALTEGIO_PARTNER_TOKEN` empty. Only the v3 tools work this way, because API v1 does not accept API keys. Take the developer account id and the category and country ids for the publication card from the Developer Hub, and fill in the developer profile there: a card is not accepted for moderation without it. Keep the HTTP backend behind your trusted authentication proxy; see [SECURITY.md](SECURITY.md).

Local HTTP binds to `127.0.0.1`; `MCP_HTTP_HOST` controls the bind address. `MCP_HTTP_ALLOWED_HOSTS` accepts comma-separated hostnames (default `localhost,mcp.alteg.io`); IP literals are accepted for private backend routing. `MCP_HTTP_ALLOWED_ORIGINS` is an exact comma-separated origin allowlist (default `https://mcp.alteg.io,https://claude.ai,https://chatgpt.com`). Requests without Origin are allowed; unlisted origins and hostnames are rejected before session creation. These checks do not authenticate a proxy.

The SDK v2 migration preserves the existing 2025-era protocol handshake; it does not enable the 2026 protocol. A credential-free [library example](examples/server.mjs) runs with `node examples/server.mjs` after building.

## Verification

```bash
npm run check
docker build -t altegio-integrations-hub-mcp .
docker run --rm --read-only --tmpfs /tmp --cap-drop=ALL --security-opt=no-new-privileges \
  -p 127.0.0.1:8094:8094 -v integrations-hub-state:/data \
  -e ALTEGIO_PARTNER_TOKEN=synthetic-smoke altegio-integrations-hub-mcp
```

Tests cover schemas/safety, agent feedback (schema, masking, rate limit, event shape, nudge), request-scoped authentication, upstream error normalization, the owner-only tool inventory, plan no-op behavior, application idempotency, normalized install payloads, Streamable HTTP initialization, and the SIGTERM shutdown (stop line, bounded drain).

The current contract/completeness review is [docs/AUDIT-2026-09-19.md](docs/AUDIT-2026-09-19.md). The four dedicated iframe tools publish MCP output schemas; the remaining tool families still expose raw or lightly wrapped upstream output and are tracked as follow-up work in that audit.

Live mutation tests are intentionally not part of CI because they would create Marketplace state. Use the `integrations_hub_safe_draft_rollout` prompt against an approved test location.

## Known platform limits

- Normal partner API has no direct freeze/unfreeze command. Expiry freezes; a valid payment may unfreeze.
- Saving entity-frame declarations never backfills existing installations; a location copies them at install time. The code gates are gone on Biz.ERP `master` and the declarations endpoint answers in production, but no entity tab has been confirmed in a production UI.
- Entity frame URLs are origin-bound: redirects to a different origin break `postMessage`. Per-location limits are global across applications: employee 1, client 1, visit 5.
- Developer entity frames (`employee/client/visit`) and internal sidebar frames (`chat/waiting_list/task_tracker`) are separate systems.
- Chat through activation is usable but one effective chat slot exists per location, and `chat_url` only applies while the installation is pending: an active one rejects a repeat callback, so its panel is set through `install_sidebar_frame` (the sidebar application allowlist is gone in production).
- The settings-iframe hand-off `user_data` is base64 JSON, not ciphertext; `user_data_sign` is its HMAC-SHA256 under the partner token, and `salon_id` beside it is unsigned.
- An embedded surface cannot use cookies (cross-site iframe); carry the session in the rendered document and allow framing with CSP `frame-ancestors`.
- New Marketplace installations copy the application's schedule webhook flag; existing installations retain their stored flags until updated. Schedule changes emit update events with empty data.
- The location hooks POST replaces every URL and all event flags. The updated GET exposes actual per-URL settings, while legacy top-level flags still describe the first URL. Use the webhook resource and review the full plan before changing it; there is no owner delivery-log/replay/test API.
- Lifecycle callback URLs must target the application's backend, not this OAuth-protected MCP endpoint.
- Every Integrations Hub operation of API v3 is marked `preview`: its contract can change and the v3 tools will follow it. A v3 publication rejects the `sms` and `bots` categories, and its country list cannot change after submission.

Read [docs/marketplace-internals.md](docs/marketplace-internals.md) before adding or changing operations. For applications that deliver code into the booking widget — analytics counters, tag managers, booking-form injections, and the dormant `type='plugin'` application class — read [docs/widget-analytics-and-plugins.md](docs/widget-analytics-and-plugins.md). For surfaces rendered inside the ERP — the Settings tab, the journal sidebar panel, entity tabs, signing a person in without OAuth, and editing a live application card — read [docs/embedded-surfaces.md](docs/embedded-surfaces.md).

HTTP sessions share `MCP_HTTP_MAX_SESSIONS` (default 384, including pending
initializes) and expire after 30 idle minutes. Tune capacity against the
container heap budget; the fleet uses 384 with 256 MiB of Node old-space.
In-flight POST responses remain protected; an idle SSE stream alone does not
keep a session alive. Expired IDs return 404 for client reinitialization, and
new initialization at capacity returns 503 with `Retry-After: 60`. Shutdown
closes the remaining transports after draining active requests.

## Contributing and maintenance

The [maintenance record](docs/maintenance.md) documents the dependency choices and verification limits. See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [the code of conduct](CODE_OF_CONDUCT.md), [CHANGELOG.md](CHANGELOG.md), and [RELEASING.md](RELEASING.md). Distributed under the [MIT license](LICENSE).
