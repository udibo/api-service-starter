# JSON API and reporting automation

A read-only Hono API for one organization's sample reports, plus a separate
backend command that reads who holds grants on one resource in your tenant. The
API validates tenant-issued JWTs and the `reports:read` permission claim. The
automation authenticates as its own bot and needs an administrator-assigned
`resource_grants.read` permission.

## Configure your tenant

1. Register the customer permission `reports:read`. Create a role carrying it
   and assign that role to the intended people inside your organization.
2. Register a public, first-party application with the authorization-code grant,
   JWT access tokens, its client's callback URL, and an audience equal to this
   API's exact external URL ending in `/reports`.
3. Your client uses PKCE S256 and state, requests `openid profile`, and selects
   the organization through the hosted authorization endpoint's `organization`
   slug parameter. Send the resulting access token in the Authorization header.
4. Register a separate confidential application with the client-credentials
   grant and an explicit `identity:organizations:read` scope allowlist. Leave
   its token format and audience at their tenant defaults. Generate a secret and
   keep it only in the automation's server environment.
5. A tenant owner or administrator assigns `resource_grants.read` to that
   application with PUT
   `/api/identity/{tenantId}/applications/{id}/machine-permissions` on the Udibo
   host, authenticated as that administrator and with a JSON body whose
   `permissions` array contains `resource_grants.read`. This dedicated API is
   documented in the resource-grant section of the permissions guide. A customer
   role with the same key grants no machine-management authority.
6. Register a resource type, such as `report`. For a nonempty demonstration, an
   administrator can place a customer-role grant on the `quarterly` resource
   from the dashboard (**Access control → Resources**) or through the Management
   API. This template creates no grant itself.

## Environment and commands

Set these values in the template's `.env` (never commit a populated secret):

| Value                     | Meaning                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------- |
| `UDIBO_ISSUER`            | Your tenant origin, such as `https://<tenant-id>.udibo.com`; used by both commands |
| `API_RESOURCE_URL`        | The API's canonical external URL ending in `/reports`                              |
| `API_ORGANIZATION_ID`     | Exact organization ID served by the API                                            |
| `UDIBO_BOT_CLIENT_ID`     | The separate reporting application's client ID                                     |
| `UDIBO_BOT_CLIENT_SECRET` | Its confidential client secret; required only by the reporting command             |
| `REPORT_RESOURCE_TYPE`    | The resource type registered in your tenant                                        |
| `REPORT_RESOURCE_ID`      | Your application's resource identifier, for example `quarterly`                    |

Run `deno task serve` for the JSON API. The committed development listener uses
`127.0.0.1:8011`; set `DENO_SERVE_ADDRESS` for deployment, terminate HTTPS at
your proxy, and preserve the configured Host header. HTTP is accepted only for
loopback development. Requests without Origin or from this API's own origin are
accepted; cross-origin browser clients are outside this starter's scope.

GET `/reports` without a token returns 401. With a token for the configured
organization and `reports:read`, it returns the organization ID and a sample
quarterly report. A member without that permission gets 403. Replace the sample
with your storage, retaining the organization boundary on every query.

Run `deno task report` separately for automation. It obtains a machine token
from your tenant and calls GET `/api/resource-grants?type=…&id=…` on that same
tenant origin. Its JSON output contains the resource and its grants. A resource
without grants produces an empty list. Missing bot authority, invalid
credentials, or an invalid resource causes a nonzero exit, a generic diagnostic,
and no report. Protect the output as authorization data; the command never
prints its secret or access token. Revoking the bot permission blocks the next
report invocation.

## Next

- [`docs/why.md`](docs/why.md) — why it is built this way: the two registrations
  and what each may do, the limits of local token checks. Read it before you
  change the parts it covers; delete it whenever you like.
- [`FORK.md`](FORK.md) — making it yours: what to rename, what to delete, and
  what to keep.
