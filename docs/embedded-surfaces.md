# Embedded UI surfaces

The application card can embed a Settings page. Developers can also declare tabs for employee, client and visit cards. The observations below were recorded on 2026-09-21.

| Surface                                   | Where                         | What it takes                                                | State 2026-09-21                                                                                                            |
| ----------------------------------------- | ----------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Settings tab in the application card      | Marketplace → card → Settings | `is_iframe=true` + `registration_redirect_url`               | Available to any application                                                                                                |
| Entity tabs (`employee`/`client`/`visit`) | Employee card, booking window | Frame declarations, copied into a location at _install_ time | Declarations API answers in production (`200`, `data: []` for a fresh application); frontend rollout not visually confirmed |

## Settings tab identity

`MarketplaceApplicationUniqueFieldsTransformer` exposes
`unique_fields.registration_redirect_url`, which `MarketplaceRedirectUrlBuilder::build`
**rebuilds per viewing user on every card open**. Reading the stored application config
returns the bare URL; the card serves the built one:

```text
<registration_redirect_url>?salon_id=<id>&user_data=<base64 json>&user_data_sign=<hex>
# the multi-location grant flow sends salon_ids=<csv> instead of salon_id
```

**`user_data` is base64 of JSON, not ciphertext**, despite the field name and despite
`UserDataEncryptor` also having a real AES-256-CBC `encrypt()` that this path does not
call. `encryptWithSign()` returns `base64(json)` plus
`hash_hmac('sha256', <json bytes>, <partner token>)` — so the signature, not the encoding,
is the security property. Verify it with a constant-time compare over the _decoded_ bytes.

Payload is `UserTransformer` plus the location name:
`{id, name, phone, email, is_approved, avatar, salon_name}`. It contains **no Altegio API
token**, and it is only sent when `is_personal_data_access_needed` is on.

Two consequences worth designing around:

- There is no nonce and no expiry in the payload, and it travels in a URL. Treat it as
  one-time login material: exchange it immediately for your own session, bind it to the
  location it arrived with, and keep it out of logs.
- `salon_id`/`salon_ids` sit next to the signature but are **not covered by it**. Check
  the person against the location before trusting the pair.

### Sessions inside an iframe

A cross-site iframe does not receive a `SameSite=Lax` cookie, and third-party cookies are
blocked outright in some browsers, so a cookie session cannot carry an embedded surface.
What works: verify the hand-off while rendering the frame and embed a short-lived bearer
token in that document, then authorize API calls with it.

Framing headers are the application's job. `X-Frame-Options` cannot express an allowlist
(`ALLOW-FROM` is dead), so serve the framed routes with
`Content-Security-Policy: frame-ancestors https://app.alteg.io …` and omit
`X-Frame-Options` on those routes only. The Altegio side sets no `sandbox` attribute, and
the Settings channel posts with `targetOrigin: '*'` while checking only `event.source` —
so the embedded page must validate `event.origin` itself.

## Turning the Settings tab on without losing the card

`is_iframe` changes more than the rendering: with it on, `MarketplaceProductDefault.vue`
routes the owner to the Settings tab after Connect (`$router.push`) instead of opening the
redirect in a new browser tab, and the mass/group grant flows call `setRedirectUrl(...)`
so the same tab shows the built URL. One entry point can therefore serve both the
post-install screen and the permanent settings surface.

The application update is a **full replacement** (`PUT
/api/v1/marketplace/developers/companies/{partnerId}/applications/{applicationId}`), and
omissions clear values. The recipe that changed exactly two fields on a live card,
verified by diffing the record before and after:

1. `GET …/companies/{partnerId}/applications` and take the application object.
2. Keep: `title`, `short_description`, `category_id`, `country_ids`, `website_url`,
   `price`, `trial_duration`, `channels`, `permissions`, `callback_url`,
   `registration_redirect_url`, `is_personal_data_access_needed`,
   `is_multiple_salons_allowed`, `is_iframe`, `slug`, `is_nonpublic`,
   `nonpublic_webhook_url`, `monetization_type`, `full_description`,
   `features_description`, `promo_materials`, `questions`, `functionalities`.
3. Drop: `icon` (round-tripping the hosted URL corrupts it — omit to keep the current
   one), `application_token`, `system_user_id`, `short_links`, `id`,
   `marketplace_partner_id`, `created_at`, `moderated_at`, `moderation`.
4. `status` exists in `UpdateApplicationDto` but the update service never reads it; omit.
5. Diff the record afterwards and assert only the intended fields moved.

Moderation state is unaffected by this: an unmoderated draft keeps `moderated_at: null`
and stays installable on your own locations.

## Not verified here

- Entity frames end to end: the declarations endpoint answers, the code gates are gone on
  `master`, but no `employee`/`client`/`visit` tab was opened in a production UI.
- The Settings `postMessage` bridge (`show_modal`, `show_toast`, `open_tab`) from a real
  embedded page.
