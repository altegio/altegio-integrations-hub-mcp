# Integrations Hub tool boundaries

Verified against Biz.ERP `6c25807e7c5` on 2026-09-12. The API v3 rows and the grant check were verified on a local stand with the RND-5102 branch (`ba00ac4`) on 2026-12-11.

| Surface                                                          | Authentication                   | Stability                                    | MCP policy                                                                                                |
| ---------------------------------------------------------------- | -------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Public catalogue (`/api/v1/marketplace/applications/*`)          | partner + user token in this MCP | public product API                           | read tools                                                                                                |
| Public B2B install grant                                         | partner + user token             | documented public API                        | caller ownership check, `plan/apply`                                                                      |
| Partner integration API (`https://app.alteg.io/marketplace/*`)   | partner token                    | documented unless noted below                | caller must own the application; destructive actions need confirmation                                    |
| Developer Cabinet (`/api/v1/marketplace/developers/companies/*`) | partner + user token             | first-party UI API, not advertised as public | exposed as clearly named developer operations; never described as a public contract                       |
| Internal sidebar install/highlight                               | partner token                    | chat/waiting_list/task_tracker               | separate from developer frames; read-back unavailable; install/remove needs confirmation                  |
| Location hooks (`/api/v1/hooks_settings/{location_id}`)          | partner + user token             | documented public Developer Tools API        | developer application ownership plus location permission; full replacement with snapshot and confirmation |
| API v3 (`/api/v3/developers/{id}/marketplace_apps*`)             | user token (OAuth or API key)    | public API, marked `preview`                 | v3 tools; the API answers 404 for a foreign account or application, so no extra ownership check           |

Transport authentication tokens are never tool arguments. The optional `account.partner_token` binds an existing partner system when creating a developer account, and `payload.partner_token` is accepted only for lifecycle callback validation; both are treated as secrets. In HTTP mode the platform proxy forwards the authenticated caller's Altegio token in `X-Altegio-User-Token`; stdio mode may use `ALTEGIO_USER_TOKEN`. `ALTEGIO_PARTNER_TOKEN` bootstraps Developer Cabinet calls; partner-lane requests and lifecycle validation use the selected developer account's own `partner_system.token` after an ownership check.

Every mutating tool requires `mode`. `plan` returns the normalized request without sending a write. `apply` performs it. Uninstall, refund, full frame replacement, developer-account deletion, payment recording, and other production-sensitive owner actions also require the exact confirmation phrase returned by the plan/error.

Partner-token operations first list the current caller's applications in the declared developer account and reject requests for an application the caller cannot see. This prevents a generally authenticated public-zone user from borrowing the server's partner token for another developer's application.

The following routes are intentionally not described as public API by this repository:

- Developer Cabinet CRUD, moderation statistics, and frame declarations;
- `/marketplace/application/install_frame` and `/toggle_highlight`, which manage internal `chat/waiting_list/task_tracker` types rather than developer entity frames.

All `/marketplace/developers/backoffice/*` routes are outside this server entirely. They represent a Marketplace administrator role rather than an application owner role and must only be exposed through a separate moderator-only skill or service with its own authorization boundary.

`feedback_submit` calls no Altegio API. It writes one `agent_feedback` line to this server's own log, masked for contact details and secrets, keyed by a hash of the caller's token rather than the token, and is therefore served as read-only and closed-world.

`/marketplace/application/new_message` is a partner integration endpoint. Its payload uses the legacy wire name `salon_id`; the MCP exposes `location_id`.

Financial operations recheck ownership before replaying a stored result. Durable reservations prevent automatic replay after ambiguous failures; see [the reconciliation procedure](../RELEASING.md#durable-financial-state).

## v3 applications

The v3 tools call API v3 with `Authorization: Bearer <user token>` and no partner token. `partner_id` is the developer account id and goes into the path as `developer_id`; the scope catalog has no account in its path. Errors arrive as `application/problem+json` and are returned with a hint: `401` means signing in again, `403 missing_scope` means the connection lacks a Hub scope, `404` means no Hub access, a foreign account or application, or no publication card yet. `429` and `5xx` are returned as retryable, with `retry_after` when the API sends it.

- Creation needs `app_version: "v3"` and an `idempotency_key`; both create tools ask the user for the version before `apply` (see the README).
- `integrations_hub_v3_update_app` needs a confirmation phrase when the patch changes `setup_url` or `webhook_url`, because that affects every installed business.
- `integrations_hub_v3_replace_app_scopes` replaces the whole scope list. Narrowing revokes the removed scopes from live installations at once; widening deletes pending installations, and existing locations get the new scopes only by reinstalling. The plan shows the current and proposed lists; apply needs the confirmation phrase.
- `integrations_hub_v3_submit_publication` needs a confirmation phrase; the country list cannot change after submission. A `422 validation_failed` returns the card's `readiness.sections`.
- Category and country ids for the publication card come from the v1 tool `integrations_hub_get_catalog_metadata`.

Not available through this server for v3 applications: card translations, logo upload (the API takes the URL of a logo already uploaded in the Developer Hub), and the OAuth client and webhook secrets. Installations, payments, refunds and hooks of a v3 application are called by the application with its own token.

## Integrations Hub grant check

The server itself checks the Integrations Hub grant, for the v1 and the v3 tools alike. With `INTEGRATIONS_HUB_REQUIRE_HUB_GRANT` on, HTTP mode checks the token of every tool call before the tool runs:

- read tools and any `plan` need `marketplace_apps:read`: `GET /api/v3/marketplace_app_scopes` must answer 200 with the scope catalog (`"object": "scope_catalog"`); a redirect or any other success is not a grant;
- a write tool of v1 or v3 in `apply` mode also needs `marketplace_apps:write`. No route lists a token's Hub scopes, so the server sends `POST /api/v3/developers/{partner_id}/marketplace_apps` with an empty body (the call's `partner_id` when it is an id from 1 to 2147483647, otherwise 1). It cannot create anything because `title` is required. `403 missing_scope` means no write access; `422` or `404 resource_not_found` mean the scope is present, because the API checks the scope before account membership. A 404 with another code or none, and a redirect, are not a grant. Neither check follows redirects.

A missing grant is refused with 403 before any v1 or v3 request. A check that fails for a passing reason (network, timeout, `429`, `5xx`) is returned as a retryable 503, never as missing access; any other refusal of a check is returned as 403 with the API's status and code. If the API ever accepts the empty create, the server stops sending that request and refuses every write until it is updated, and logs `hub_grant_write_probe_accepted` with the account and the created application for the operator. A proven grant is cached per SHA-256 of the token for two minutes, at most 1000 entries; a refusal is not cached. `feedback_submit` is not checked, and stdio is never checked: there the owner sets the token.
