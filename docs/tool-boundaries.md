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

- Creation needs an `idempotency_key`. `integrations_hub_v3_create_app` is the only tool that creates an application: this server no longer creates v1 applications.
- `integrations_hub_v3_update_app` needs a confirmation phrase when the patch changes `setup_url` or `webhook_url`, because that affects every installed business.
- `integrations_hub_v3_replace_app_scopes` replaces the whole scope list. Narrowing revokes the removed scopes from live installations at once; widening deletes pending installations, and existing locations get the new scopes only by reinstalling. The plan shows the current and proposed lists; apply needs the confirmation phrase.
- `integrations_hub_v3_replace_app_redirect_uris` replaces the whole list of redirect URIs of the OAuth client, up to 10. It takes effect at once: team members can no longer sign in through an address left out, and with `[]` nobody can sign in to the application. The plan shows the current and proposed lists; apply needs the confirmation phrase.
- `integrations_hub_v3_submit_publication` needs a confirmation phrase; the country list cannot change after submission. A `422 validation_failed` returns the card's `readiness.sections`.
- `integrations_hub_v3_replace_app_frames` replaces the whole set of places where the application opens in Altegio. A place left out is deleted, and the change reaches businesses that already installed the application. The plan shows the current and proposed sets and names the places deleted or turned off and every changed field of the places kept, because an omitted field is reset. The API has no concurrent-edit check, so the last write wins; apply needs the confirmation phrase.
- `integrations_hub_v3_create_image_upload` has no plan mode: it only issues an upload address with a token that works once, for 15 minutes, and stores nothing. The caller sends the file itself to `upload_url` (`POST /api/direct_uploads`, outside `/api/v3`). The answer carries the upload token on purpose; this server does not log it.
- `integrations_hub_v3_update_publication_locale` changes one language card. The plan shows the current and proposed value of every field sent. The API has no concurrent-edit check, so for those fields the last write wins, over edits made in the Developer Hub too. Disabling a language keeps its texts and needs no confirmation phrase.
- Category and country ids for the publication card come from the v1 tool `integrations_hub_get_catalog_metadata`.

Not available through this server for v3 applications: the OAuth client and webhook secrets. `developer_hub_url` in the answers of get and create opens the Installation token tab of the Developer Hub, where both are. Installations, payments, refunds and hooks of a v3 application are called by the application with its own token.

## Integrations Hub grant check

The server itself checks the Integrations Hub grant, for the v1 and the v3 tools alike. With `INTEGRATIONS_HUB_REQUIRE_HUB_GRANT` on, HTTP mode asks the API what the token of every tool call can reach, before the tool runs: `GET /oauth/accessible-resources` on the API host (the host of `ALTEGIO_API_V3_BASE`, outside `/api/v3`) with the caller's token. The Hub grant is the element of that list with `"type": "developer_member"`:

- read tools and any `plan` need `marketplace_apps:read` in its `scopes`;
- a write tool of v1 or v3 in `apply` mode, and a write tool without a plan mode (`integrations_hub_v3_create_image_upload`), needs `marketplace_apps:write`.

Each need is that one scope, exactly as the API judges its own routes: a write scope does not stand in for the read scope. Altegio adds the read scope to every grant that carries the write scope, so a grant with write alone does not come from a sign-in.

A token without that element, such as a token issued for another MCP server, has no Hub access. Locations, chains, other element types and other scopes in the list are ignored. No request is sent to find out what a token may do other than this `GET`. The only other request a token may cause before the check is the identity lookup for the platform proxy (`GET /api/v1/user/data`, once per token an hour and again a minute after a failed lookup, see the README): it reads who the caller is and never decides access.

A missing grant is refused with 403 before any v1 or v3 request of the tool; the identity lookup above may already have run. The answer is never kept: every tool call asks again, so a withdrawn grant stops the next call and a new grant works at once. This adds one `GET` to every tool call; calls of one token that overlap share one request. Without a confirmed grant no tool runs: a list that cannot be fetched for a passing reason (network, timeout, `408`, `429`, `5xx`) is returned as a retryable 503 with the API's `Retry-After`, never as missing access and never as access; a token the API no longer accepts (`401`: expired or revoked) is answered with HTTP `401` instead of a tool result, so the host refreshes the token and repeats the call. Its `WWW-Authenticate: Bearer` challenge carries `error="invalid_token"`, the `realm` and the `resource_metadata` address of the route's protected-resource document, both built from `MCP_PUBLIC_BASE_URL`; any other refusal, and a redirect, which is not followed, is returned as 403 with the API's status and code; a `200` whose body is not the list is returned as 502. `feedback_submit` is not checked, and stdio is never checked: there the owner sets the token.
