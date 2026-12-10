# Integrations Hub tool boundaries

| Surface                                                                                    | Authentication                              | Tools                                                                                                                     |
| ------------------------------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Developer Cabinet, the first-party UI API under `/api/v1/marketplace/developers/companies` | General bearer token and current user token | Developer accounts, owned applications, available rights, moderation submission, entity-frame declarations and statistics |
| Catalogue dictionaries and countries                                                       | General bearer token and current user token | Catalogue metadata                                                                                                        |
| Public application reviews                                                                 | No credentials                              | Paginated review listing                                                                                                  |
| Local server log                                                                           | Caller or session used for rate limiting    | Masked agent feedback                                                                                                     |

The HTTP proxy forwards the authenticated caller’s `X-Altegio-User-Token`. A local stdio process can read `ALTEGIO_USER_TOKEN`. The server reads its general bearer credential from `ALTEGIO_PARTNER_TOKEN`.

Account and application lists reflect the current caller’s access. For Developer Cabinet operations on an individual application, the server looks it up in the selected account’s application list. Application creation checks that list for an existing slug before writing. `integrations_hub_list_reviews` reads public reviews by application ID without credentials or an ownership check.

Every Altegio mutation takes `mode`. Use `plan` to inspect the request before sending it with `apply`. Four operations require an exact confirmation on apply:

| Operation                | Confirmation                                         |
| ------------------------ | ---------------------------------------------------- |
| Delete developer account | `DELETE DEVELOPER ACCOUNT <partner_id>`              |
| Update application       | `UPDATE APPLICATION <application_id>`                |
| Submit for moderation    | `SUBMIT APPLICATION <application_id> FOR MODERATION` |
| Replace entity frames    | `REPLACE FRAMES FOR APPLICATION <application_id>`    |

Developer Cabinet endpoints follow the first-party UI and may change. Submission sends the application for human review. Publication and moderation decisions belong to Marketplace administrators.

`feedback_submit` writes one masked `agent_feedback` event to the server log. It calls no Altegio API.
