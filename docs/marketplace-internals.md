# Biz.ERP Marketplace internals

This is the implementation reference for projects integrating with Altegio Integrations Hub. The underlying Biz.ERP module, routes, namespaces, tables, and DTOs retain their legacy Marketplace names. It is intentionally dry: facts, contracts, limits, and source paths. Verified against Biz.ERP `c6a74fd7ea8` on 2026-09-19 and public API docs `1a60136b5`.

The server manages accounts and application declarations in Developer Cabinet. Each application belongs to one developer account. The caller’s account membership determines which applications Developer Cabinet returns.

## Authentication

Developer Cabinet requests and catalogue dictionaries use the API host and these headers:

```http
Accept: application/vnd.api.v2+json
Authorization: Bearer <PARTNER_TOKEN>, User <USER_TOKEN>
```

Public review reads omit the Authorization header. Tool responses redact credentials, including application tokens and tokens nested in developer account metadata.

## Developer account and application contracts

Developer account endpoints (first-party UI API, not published as a stable external API):

```text
GET    /api/v1/marketplace/developers/companies
POST   /api/v1/marketplace/developers/companies
PUT    /api/v1/marketplace/developers/companies/{partnerId}
DELETE /api/v1/marketplace/developers/companies/{partnerId}
```

Create fields: `title`, `description`, `name`, `phone`, `email`, `website_url`; `legal_type` defaults to `llc`. Bind an existing partner system in the Developer Cabinet UI. Update additionally accepts `country_id`, `company_name`, `reg_number`, `privacy_policy_url` but still reads the complete base fields. Sources: `CreatePartnerDto.php`, `UpdatePartnerDto.php`.

Current Biz.ERP normalizes a bare domain in `website_url` and `privacy_policy_url` by prepending `https://`; it also accepts an explicit URL scheme. The MCP deliberately requires an explicit HTTPS URL so an automated caller cannot accidentally select an insecure or ambiguous destination.

Application endpoints:

```text
GET  /api/v1/marketplace/developers/companies/{partnerId}/applications
POST /api/v1/marketplace/developers/companies/{partnerId}/applications
PUT  /api/v1/marketplace/developers/companies/{partnerId}/applications/{applicationId}
GET  /api/v1/marketplace/developers/companies/{partnerId}/applications/available_rights
PUT  /api/v1/marketplace/developers/companies/{partnerId}/applications/{applicationId}/moderation
POST /api/v1/marketplace/developers/companies/{partnerId}/applications/{applicationId}/moderation/start
```

Create requires title, short description, category ID, country IDs, website URL, price string, nonnegative trial days, channel IDs, a flat permission map, a slug using letters, digits or underscores, and monetization type (`free`, `paid`, or `freemium`). Most permission entries are `0|1` flags, but the authoritative application response also contains integer IDs and day-limit fields such as `-1` for unlimited history; full-card updates must round-trip those integer values unchanged. Optional/default technical fields are icon, callback URL, registration redirect URL, personal-data access, multiple locations, iframe, private/nonpublic flag, and nonpublic webhook URL. Update is a full replacement-style payload and adds long description, feature strings, promo materials `{type: image|video, content}`, FAQ `{question, answer}`, and validated functionality slugs. Read the current application first; omission may clear values. Source: `CreateApplicationDto.php`, `UpdateApplicationDto.php`, `MarketplacePermissionsDict.php`.

Media upload is embedded in the application write rather than exposed as a separate Marketplace upload tool. A non-null `icon` is treated as a base64 image data URL and uploaded into the `marketplace` image folder; omit the field to preserve the current icon instead of sending the hosted icon URL returned by reads. The icon path writes the decoded bytes verbatim: `ImageFileService::createFromBase64()` strips the `data:image/...;base64,` prefix, calls `base64_decode()` in non-strict mode, and `file_put_contents()`s the result without decoding it as an image. A non-data-URL string is therefore stored as a corrupt file under a fresh `.png` name, replacing both the card icon and the application system user's avatar. Round-tripping a read's `icon` URL produced exactly that on two live applications on 2026-09-19, so this server rejects any `icon` that is not a base64 image data URL. For an image promo material, `content` containing `base64` is uploaded and replaced with the stored relative URL. Existing Marketplace-hosted image paths/URLs are normalized and preserved. Video promo `content` is stored as a reference; the endpoint does not upload video bytes. The server does not generate media and deliberately does not wrap the unrelated generic multipart `/api/v1/image/upload` route. Sources: `DevelopersAccountApplicationService.php`, `ImageFromBinaryCreator.php`, `PromoMaterialDto.php`.

Moderation instructions accept `connect_instruction` and `payment_instruction` (empty or 3–1000 characters). `moderation/start` records the owner's submission; it does not itself publish. A separate Marketplace administrator workflow makes the publication decision and is not exposed by this MCP.

Public dictionaries:

```text
GET /api/v1/marketplace/applications/categories
GET /api/v1/marketplace/applications/channels
GET /api/v1/marketplace/applications/functionalities
GET /api/v1/countries
```

These routes belong to the public catalogue surface, but the current production gateway rejects unauthenticated requests; the MCP sends the caller's normal Developer Cabinet authorization. Categories `analytics` and `ai_bots` exist. Category selection affects discovery only; it does not grant permissions or UI placement. Existing application slugs may contain underscores even though the create validator's human-facing message describes Latin letters and numbers; preserve such slugs during full-card updates.

## Permissions and system user

`MarketplacePermissionsDict` is the only reliable current permission catalogue. It spans timetable/history/phones/statistics; appointment client, services, goods, payment, consumables and custom fields; general settings, users, staff, positions, schedules, notifications and webhooks; client contacts/history/comments/files/accounts; finance transactions/accounts/cash/POS/receipts/Z reports/salary/online payments; loyalty; online-booking privacy; overview, analytics and reports; inventory and tips.

Request the minimum tree required by concrete Business Management API calls. Application activation assigns it to the technical system user at the installed location. Changes after moderation are constrained by the application edit/re-moderation process; do not silently broaden access during rollout.

## Settings iframe and redirects

`registration_redirect_url` is opened after connect and from Settings. `is_iframe=true` embeds it in the application card; false opens it externally. With `is_iframe=true` the owner is also routed to that tab after Connect instead of a new browser tab, and the mass/group grant flows render their redirect in the same tab (`MarketplaceProductDefault.vue`). The URL receives `salon_id` (or `salon_ids` in the multi-location grant flow) and, when personal-data transfer is enabled, `user_data` and `user_data_sign`.

`MarketplaceApplicationUniqueFieldsTransformer` rebuilds that URL per viewing user on every card open, so the card's URL is a per-request artifact, not the stored configuration value.

Despite the name, `user_data` is **base64 of JSON, not ciphertext**: `UserDataEncryptor::encryptWithSign()` returns `base64($json)` and `hash_hmac('sha256', $json, <partner token>)`, and the AES path in the same class is not used here. The payload is `UserTransformer` plus the location title — `{id, name, phone, email, is_approved, avatar, salon_name}` — and carries no API token. The signature covers the payload only: `salon_id` on the same URL is unsigned, and the payload has no nonce or expiry. Verify the HMAC in constant time, then check the person against the location before trusting the pair; see [embedded-surfaces.md](embedded-surfaces.md).

The Settings iframe has `clipboard-write`, no `sandbox`, fills the tab, and uses a fallback height for cross-origin content. Application to Biz.ERP messages:

```ts
{action: 'show_modal', payload?: {maximized?: boolean, scrollIntoView?: ScrollLogicalPosition}}
{action: 'close_modal'}
{action: 'set_modal_scroll_offset', payload: number}
{action: 'open_app_category_page'}
{action: 'show_toast', payload: {type, options}}
{action: 'open_tab', payload: string}
```

Biz.ERP to application:

```ts
{action: 'close_modal'}
{action: 'send_iframe_offset', payload: {top, left, right, bottom, width, height, x, y, windowHeight}}
```

The generic Settings channel sends with `targetOrigin='*'` and checks `event.source`, not `event.origin`. This is separate from entity frames, whose channel is origin-bound. The embedded application must validate origin and message shape. Sources: `vue-app/src/util/iframeChannelBase/index.ts`, `MarketplaceSettingsTabIframeChannel.ts`, `MarketplaceProductDefaultSettingsTab.vue`.

## Entity frames

Declarations are full replacement:

```text
GET  /api/v1/marketplace/developers/companies/{partnerId}/applications/{applicationId}/frames
POST /api/v1/marketplace/developers/companies/{partnerId}/applications/{applicationId}/frames
```

```json
{ "frames": [{ "title": "Agent", "url": "https://agent.example/frame", "slug": "employee" }] }
```

Allowed slugs are `employee`, `client`, `visit`; title length 3–100; URL must be valid. Per location across all applications: employee 1, client 1, visit 5.

The rollout release removes the historical frontend feature constant and application/test-location allowlists. It does not add backfill: saving declarations does not update already installed applications. New values are copied only during a later installation.

Protocol after gates are enabled:

```ts
// iframe -> Biz.ERP
{type: 'iframe_ready'}
{type: 'iframe_request_entity'}
// Biz.ERP -> iframe
{type: 'yclients_response_entity', payload: {entity_type, entity}}
```

Employee payload: ID and name parts. Client adds phone, birthdate, sex, comer. Visit adds date, employee, client. The entity channel derives `targetOrigin` from the declared frame URL and accepts messages only from the iframe window and that exact origin. A redirect to another origin breaks `postMessage`.

## Statistics, conversion, reviews, and short links

Developer statistics:

```text
GET /api/v1/marketplace/developers/companies/{partnerId}/applications/main_stats
GET /api/v1/marketplace/developers/companies/{partnerId}/applications/conversion_stats
```

Main series: category views, app views, pendings, activations, new payments, uninstalls. Conversion slugs: `open_pending`, `show_open`, `active_payed`, `pending_active`, `pending_payed`; granularities day/week/month. The spelling `payed` is the wire enum and should be normalized only in presentation.

Public review reads are under `/api/v1/marketplace/applications/{applicationId}/reviews` and `/best`. User-side create/delete routes exist inside a location-scoped Marketplace API, but they represent customer behavior, not developer management.

Developer application output includes generated short links `info` and `review`. Redirect handlers are `/d/{token}`, `/e/{token}`, and `/m/{token}` with differing login/location behavior. There is no general developer endpoint to arbitrarily create these links.

## Source index

Developer/application contracts:

- `src/Application/Http/Controllers/Api/Marketplace/DevelopersAccountCompanyController.php`
- `src/Application/Http/Controllers/Api/Marketplace/DevelopersAccountApplicationController.php`
- `src/More/Marketplace/DevelopersAccount/Validation/{CreatePartnerDto,UpdatePartnerDto,CreateApplicationDto,UpdateApplicationDto}.php`
- `src/More/Marketplace/DevelopersAccount/Transformers/{MarketplacePartnerTransformer,MarketplaceApplicationDeveloperTransformer}.php`

Frames and web UI:

- `src/More/Marketplace/DevelopersAccount/Enum/ApplicationFrameSlug.php`
- `vue-app/src/util/frameSettings.ts`
- `vue-app/src/util/iframeChannelBase/index.ts`
- `vue-app/src/util/marketplace/MarketplaceSettingsTabIframeChannel.ts`
- `vue-app/src/util/integration/EntityExtendedIntegrationChannelBase.ts`

Analytics and caches:

- `src/More/Marketplace/Analytics/Services/{MainMarketplaceStatisticsService,MarketplaceConversionsService}.php`
- `src/More/Marketplace/Analytics/Storages/{MarketplaceApplicationStatisticsStorage,MarketplaceConversionsStorage}.php`
- `src/More/Marketplace/SystemUsers/Services/SystemUsersCacheDataProvider.php`
- `src/More/Marketplace/Applications/Services/MarketplaceApplicationReviewService.php`

Published developer references:

- `biz.erp.api.docs/docs/en/developers/openapi.yaml`
- `biz.erp.api.docs/docs/en/developers/marketplace-quickstart.md`
- `biz.erp.api.docs/docs/en/paths/marketplace/*.yml`
