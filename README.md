# Reports API

A JSON API that serves every customer organization in your Udibo Identity tenant
from one deployment, on Hono and Postgres. Each caller's organization comes from
their verified access token and scopes every query, their permissions decide
what they may do, and a grant on one report lets a member of that organization
read it alone. A separate bot reports who holds grants on a report.

[Set up your tenant](#set-up-your-tenant) · [Run locally](#run-it) · [Make it yours](#make-it-yours) · [Walkthrough](https://www.udibo.com/docs/identity/api-service-template)

## What you get

- **Routes closed by default.** Every route registered after the protected mount
  in `server/app.ts` requires a person's token with `openid` that names an
  organization. A test fails when a route outside its short list of public ones
  answers without a token, or answers a member who holds no permission. It calls
  each route that takes a parameter on a row that exists.
- **One deployment for every customer.** The organization is read from the token
  by id, never from the URL or the body, and every query is scoped to it.
  Reports are Postgres rows keyed by that id.
- **Three routes.** `GET /reports` lists the organization's reports,
  `POST /reports` adds one with a validated body, and `GET /reports/:id` answers
  the organization's readers, or a member given a role on that one report,
  checked live with your tenant.
- **A reporting bot with one read permission.** `pnpm grant-report` signs in
  with its own machine credential and prints who holds a role on one report. It
  writes nothing.
- **Local tools.** `pnpm access-token` signs you in to your tenant and prints a
  token for curl.
- **Production basics.** Host and Origin checks, `Cache-Control: no-store`, JSON
  errors, request logs that never include query values, error logs that never
  include report contents, and a `/healthz` check.

Limits to know before you build: a browser app on another origin cannot call
this API directly, so it goes through that app's server (see
[Calling it from a browser](#calling-it-from-a-browser)). A machine credential
is refused on every protected route. A token stays valid until it expires:
your tenant is asked live only when a member without `reports:read` opens one
report, so a revoked token or role still reads the organization's reports
until then.

## What you need

- Node.js 26 and pnpm.
- A Postgres database. With Postgres running locally, use
  `createdb -h localhost -U postgres api_service` once or point `DATABASE_URL`
  at an existing empty database. The example uses `postgres:postgres@localhost:5432`.
- A Udibo Identity tenant. [Create an account](https://www.udibo.com/create-account),
  then create a tenant from the dashboard.

## Set up your tenant

1. Register the permissions `reports:read` and `reports:write`, and create roles
   carrying them.
2. Put each person in their organization: invite them from the organization's
   **Invitations** tab. Membership alone carries no permission, so give each
   person their role inside the organization: **People → Organizations**, the
   organization, **Members**, then **App roles** beside the person, where you
   select a role under **Assign a role** and choose **Assign**. The next token
   they get carries its permissions.
3. Register the resource type `report`. The API asks about it when someone
   without `reports:read` opens a report, and the bot reads grants on it.
4. Register a public, first-party application with the authorization-code grant
   and JWT access tokens. Set its audience to this API's origin exactly as you
   set `API_URL`, such as `https://api.example.com`, with no path or trailing
   slash. Add the redirect URI `http://127.0.0.1/callback` for
   `pnpm access-token`, which your tenant accepts on any port, and your own
   client's callback.

## Run it

```bash
pnpm install --frozen-lockfile
pnpm env:init
```

`pnpm env:init` creates `.env` from `.env.example` and leaves an existing
file untouched. Check `DATABASE_URL` and fill in the tenant
settings below before starting the server. Keep `.env` out of Git.

```bash
pnpm db:migrate
pnpm dev                # http://localhost:8011
```

| Variable                  | Value                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `UDIBO_ISSUER`            | Your tenant's origin, such as `https://<tenant-id>.udibo.com`                       |
| `API_URL`                 | This API's origin, and the audience its tokens carry; written exactly as registered |
| `DATABASE_URL`            | The Postgres this API keeps its reports in                                          |
| `PORT`                    | Optional. Where the server listens; `8011` by default                               |
| `UDIBO_CLIENT_ID`         | The public application's client ID, for `pnpm access-token`                         |
| `UDIBO_BOT_CLIENT_ID`     | The reporting bot's client ID, for `pnpm grant-report`                              |
| `UDIBO_BOT_CLIENT_SECRET` | The bot's secret. Keep it in `.env` or your host's environment only                 |

`UDIBO_ISSUER` and `API_URL` must be HTTPS origins, or HTTP on a loopback host
for development. A missing or invalid value stops the API before it listens,
with one line naming every problem.

## Check it

Sign in and get a token, naming the slug of an organization you belong to:

```bash
pnpm access-token acme
```

It prints an address to open in your browser, then an `export TOKEN=…` line. Run
that line, then:

```bash
curl -i http://localhost:8011/reports
```

`401`, with `WWW-Authenticate: Bearer`.

```bash
curl -i http://localhost:8011/reports -H "Authorization: Bearer $TOKEN"
```

`200` with `{"organizationId":"<your organization's id>","reports":[]}` when you
hold `reports:read` there. Without it, `403` with
`{"error":"insufficient_permissions","error_description":"requires permission: reports:read"}`.
A token that names no organization gets `403` with
`"error_description":"Requires an organization: sign in again and choose one"`.

```bash
curl -i -X POST http://localhost:8011/reports -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"title":"First report","body":"Hello."}'
```

`201` with the new report when you hold `reports:write`. The server chooses its
id, and the organization is always the token's, whatever the body says.

To start an organization with two sample reports instead, pass the
`organizationId` the API answered with:

```bash
pnpm db:seed <organization-id>
```

It adds them only to an organization that has no reports yet.

## Share one report

A member without `reports:read` in the organization can read one report once an
administrator grants them a role carrying `reports:read` on that report:
resource type `report`, and the report's id as the resource id. Place the grant
from your tenant's dashboard (**Access → Resources**) or through the
Management API. Revoking it ends their access on their next request. The grant
never reaches outside the report's organization, because every lookup is scoped
by the organization in the caller's token.

If your tenant answers that live check with `429`, the API answers `429` too
with the tenant's `Retry-After` and grants nothing: the answer is "not yet", not
a failure of the API. It never retries for you. A rate limit clears after the
seconds `Retry-After` names, and a monthly or daily usage limit on hosted checks
sets `Retry-After` to the reset itself, so a client should wait that long and
not retry in a loop. Any other answer but `200` is still a `502`, and a `401`
still means the token is no longer valid.

## The reporting bot

1. Register a separate confidential application with the client-credentials
   grant and an explicit `identity:organizations:read` scope allowlist. Leave
   its token format and audience at their defaults. Generate a secret and put it
   in `.env` as `UDIBO_BOT_CLIENT_SECRET`.
2. A tenant owner or administrator assigns the bot `resource_grants.read`: on
   the bot application's dashboard page, check **Read resource grants** under
   **Machine permissions** and save. A customer role with the same name grants
   no machine authority. Clearing it revokes it, including for tokens the bot
   already holds.
3. Run it with a report's id:

   ```bash
   pnpm grant-report <report-id>
   ```

It prints the report's grants as JSON, and an empty `grants` list for a report
nobody has been granted. Protect that output as authorization data. It never
prints its secret or token. When it fails, it exits nonzero, prints nothing on
stdout, and says why on stderr: an unregistered `report` type or an invalid id,
a bot not yet assigned `resource_grants.read`, or credentials your tenant did
not accept.

## Deploy it

Any host that runs Node 26 and reaches Postgres works:

```bash
pnpm install --frozen-lockfile --prod
DATABASE_URL=<postgres url> pnpm db:migrate   # a release step, before traffic
node server/index.ts                           # with the variables above set
```

Node runs the TypeScript sources directly, so there is no build step. Terminate
HTTPS at your proxy and pass the Host header through unchanged: the API answers
only the host in `API_URL`, except `/healthz`, which answers any host so a load
balancer can probe it by address.

## Calling it from a browser

The API refuses a request whose `Origin` is not its own, so a browser app on
another origin cannot call it directly. Call it from that app's server instead:
a backend-for-frontend holds the person's session, attaches their access token,
and forwards the request. Register that app's application with this API's
origin as its audience, so the tokens it attaches are ones this API accepts.
That keeps the access token out of the page, where any script running there
could read it.

A token without `openid`, such as a machine credential, is refused, so your
customers' own systems cannot call this API with client credentials.

## Test it

```bash
pnpm test
```

The tests serve a stand-in identity tenant (`createFakeTenant` from
`@udibo/oauth2/testing`) on a loopback port, create a throwaway `test_<hex>`
schema in the Postgres `TEST_DATABASE_URL` (else `DATABASE_URL`) names, apply
the migrations, and drop it afterwards. `pnpm check` runs the linter, the
formatter check and the type checker.

## Make it yours

- `server/vocabulary.ts` holds the permission and resource-type names your
  tenant must register.
- `server/db/schema.ts` holds the table. Replace `reports` with yours, keep an
  organization id on every row, and run `pnpm db:generate` for a migration.
- `server/data/reports.ts` is where the organization filter lives. Keep it on
  every query: it is the only thing between one customer's data and another's.
- `server/app.ts` is where authorization happens. Add routes to `api`, each with
  its own permission check, and keep `server/app.test.ts`'s default-deny probe
  and its cross-organization refusals when you change it.
- Tokens are checked locally against your tenant's signing keys: signature,
  issuer, audience and expiry, with no clock leeway. Local checks cannot see a
  revoked token, role or grant. Only `GET /reports/:id`'s live check can, and
  it runs only for a caller whose token lacks `reports:read`. Keep token
  lifetimes short: a new application with JWT access tokens defaults to 10
  minutes. The `pnpm access-token` login has no refresh token, so run it again
  when its token expires.
- `pnpm-workspace.yaml` refuses any dependency version published less than
  three days ago, `@udibo/oauth2` included: when you raise a version, pick a
  release at least that old, then commit the updated `pnpm-lock.yaml`.
- Delete `LICENSE`, or replace it with your own if you plan to open-source
  your project. This starter is MIT-0, so you owe Udibo no attribution, and a
  private project needs no license file: without one, your code stays all
  rights reserved.
