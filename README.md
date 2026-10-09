# Reports API

A JSON API that serves every customer organization in your Udibo Identity tenant
from one deployment. Each caller's organization comes from their verified access
token and scopes every query, their permissions decide what they may do, and a
grant on one report lets a member of that organization read it alone. A separate
bot reports who holds grants on a report.

```text
$ deno task demo
The reports API is running at http://127.0.0.1:8011, trusting a stand-in Udibo Identity tenant.

People:
  analyst   Acme Inc.: reads and adds its reports
  member    Acme Inc.: holds no role, and one report is shared with them
  outsider  Globex: reads Globex's reports and never Acme's
  impostor  Impostor Ltd, whose slug is Acme's id: reads only its own reports

Their access tokens, for bash or zsh. Each lasts an hour; restart the demo for new ones:
  export ANALYST=eyJ…
  …

Each request answers the status beside it:
  401  curl -i http://127.0.0.1:8011/reports  # no token
  200  curl -i http://127.0.0.1:8011/reports -H "Authorization: Bearer $ANALYST"  # Acme's reports
  403  curl -i http://127.0.0.1:8011/reports -H "Authorization: Bearer $MEMBER"  # member holds no reports:read in Acme
  404  curl -i http://127.0.0.1:8011/reports/<id> -H "Authorization: Bearer $OUTSIDER"  # Acme's report is not Globex's
  …
```

## What you get

- **A demo that needs no account.** `deno task demo` runs the API against a
  stand-in identity tenant on your machine, with four people in three
  organizations. It prints a token for each person and a curl for each thing
  worth trying, with the status it answers.
- **Routes closed by default.** Every route registered after the protected mount
  in `app.ts` requires a person's token with `openid` that names an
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
- **A reporting bot with one read permission.** `deno task report` signs in with
  its own machine credential and prints who holds a role on one report. It
  writes nothing.
- **Local tools.** `deno task token` signs you in to your tenant and prints a
  token for curl.
- **Production basics.** Host and Origin checks, `Cache-Control: no-store`, JSON
  errors, request logs that never include query values, a `/healthz` check, and
  a Dockerfile that runs as an unprivileged user.
- **Tested.** `deno task test` runs this API's own suite against a stand-in
  identity tenant and throwaway Postgres databases, with Docker and no account.
  This repository's GitHub Actions workflow runs `deno task check`,
  `deno task build` and `deno task test` on every push to `main` and every pull
  request; the runs are at
  [github.com/udibo/api-service-starter/actions](https://github.com/udibo/api-service-starter/actions).
  Upstream, where the starter is developed, its access checks are also
  mutation-tested: each listed check is broken on purpose, and the build fails
  unless a named test catches the break.

Limits to know before you build: a browser app on another origin cannot call
this API directly, so it goes through that app's server (see
[Calling it from a browser](#calling-it-from-a-browser)). A machine credential
is refused on every protected route. A token stays valid until it expires,
except on the one route that asks your tenant live.

## Try it without a tenant

You need Deno 2 and Docker.

```bash
docker compose up -d
```

```bash
deno task demo
```

The demo starts a stand-in Udibo Identity tenant on your machine, adds four
people in three organizations, and serves the API on `http://127.0.0.1:8011`
with a few reports. It prints an access token for each person, as `export` lines
for bash or zsh, and a curl for each thing worth trying, with the status it
answers beside it:

- `analyst` reads and adds Acme's reports.
- `member` belongs to Acme with no role, so the list refuses them; one report is
  shared with them, and they can read that one.
- `outsider` reads Globex's reports and gets `404` for Acme's.
- `impostor` belongs to an organization whose slug is Acme's id, and sees only
  its own reports.

Tokens last an hour; restart the demo for new ones. In PowerShell, set each
token with `$env:ANALYST = "…"` and use `$env:ANALYST` in the curl.

The demo keeps its reports in a database of its own beside your development one.
`deno task demo --reset` starts it again from empty. The database name in
`DATABASE_URL` must be 1–58 UTF-8 bytes so the `_demo` suffix fits without
Postgres truncating it; the demo refuses longer names before connecting. The
stand-in answers sign-in, tokens and permission checks the way a real tenant
does. The demo registers no machine application with it, so `deno task report`
needs a real tenant.

## Run it against your Udibo Identity tenant

You need a Udibo Identity tenant. [udibo.com](https://www.udibo.com) shows
whether sign-up is open and how to get an account. Until you have one,
`deno task demo` runs this API against a stand-in on your machine.

### Set up your tenant

1. Register the permissions `reports:read` and `reports:write`, and create roles
   carrying them.
2. Put each person in their organization: invite them from the organization's
   **Invitations** tab. Only an account that has verified the invited address
   can accept, by signing in on your tenant's host and opening
   `/organization-invite`. Membership alone carries no permission, so give each
   person their role inside the organization: **Directory → Organizations**, the
   organization, **Members**, then **App roles** beside the person, where you
   select a role under **Assign a role** and choose **Assign**. The Management
   API does the same with `POST /api/identity/<tenant-id>/users/<user-id>/roles`
   and `{"roleId":"…","organizationId":"…"}`. The next token they get carries
   its permissions.
3. Register the resource type `report`. The API asks about it when someone
   without `reports:read` opens a report, and the bot reads grants on it.
4. Register a public, first-party application with the authorization-code grant
   and JWT access tokens. Set its audience to this API's origin exactly as you
   set `API_URL`, such as `https://api.example.com`, with no path or trailing
   slash. Add the redirect URI `http://127.0.0.1/callback` for
   `deno task token`, which your tenant accepts on any port, and your own
   client's callback.

### Configure and start the API

`.env` holds development defaults that are safe to commit. Put your tenant's
values, and any secret, in `.env.local`, which Git and Docker both ignore; the
tasks read it after `.env`, so it wins.

| Value                     | Meaning                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `UDIBO_ISSUER`            | Your Udibo Identity tenant's origin, such as `https://<tenant-id>.udibo.com`         |
| `API_URL`                 | This API's origin, and the audience its tokens carry; `.env` has the development one |
| `DATABASE_URL`            | The Postgres database for reports; `.env` points at the one in `compose.yaml`        |
| `UDIBO_CLIENT_ID`         | The public application's client ID, for `deno task token`                            |
| `UDIBO_BOT_CLIENT_ID`     | The reporting bot's client ID, for `deno task report`                                |
| `UDIBO_BOT_CLIENT_SECRET` | The bot's secret. Keep it in `.env.local` or your host's environment only            |
| `DENO_SERVE_ADDRESS`      | Where the API listens; `.env` uses `tcp:127.0.0.1:8011`                              |
| `OTEL_DENO`               | `true` exports traces, metrics and logs over OpenTelemetry                           |
| `OTEL_SERVICE_NAME`       | The service name those traces carry                                                  |

A missing or invalid value stops the API before it listens, with one line naming
every problem.

```bash
docker compose up -d
```

```bash
deno task db:migrate
```

```bash
deno task serve
```

### Check it

Sign in and get a token, naming the slug of an organization you belong to:

```bash
deno task token acme
```

It prints an address to open in your browser, then an `export TOKEN=…` line. Run
that line, then:

```bash
curl -i http://127.0.0.1:8011/reports
```

`401`, with `WWW-Authenticate: Bearer` and
`{"error":"access_denied","error_description":"authentication required"}`.

```bash
curl -i http://127.0.0.1:8011/reports -H "Authorization: Bearer $TOKEN"
```

`200` with `{"organizationId":"<your organization's id>","reports":[]}` when you
hold `reports:read` there. Without it, `403` with
`{"error":"insufficient_permissions","error_description":"requires permission: reports:read"}`.
A token that names no organization gets `403` with
`"error_description":"Requires an organization: sign in again and choose one"`.

```bash
curl -i -X POST http://127.0.0.1:8011/reports -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"title":"First report","body":"Hello."}'
```

`201` with the new report when you hold `reports:write`. The server chooses its
id, and the organization is always the token's, whatever the body says.

To start an organization with two sample reports instead, pass the
`organizationId` the API answered with:

```bash
deno task db:seed <organization-id>
```

It adds them only to an organization that has no reports yet.

### Share one report

A member without `reports:read` in the organization can read one report once an
administrator grants them a role carrying `reports:read` on that report:
resource type `report`, and the report's id as the resource id. Place the grant
from your tenant's dashboard (**Access control → Resources**) or through the
Management API. Revoking it ends their access on their next request. The grant
never reaches outside the report's organization, because every lookup is scoped
by the organization in the caller's token.

### The reporting bot

1. Register a separate confidential application with the client-credentials
   grant and an explicit `identity:organizations:read` scope allowlist. Leave
   its token format and audience at their defaults. Generate a secret and put it
   in `.env.local` as `UDIBO_BOT_CLIENT_SECRET`.
2. A tenant owner or administrator assigns the bot `resource_grants.read`: on
   the bot application's dashboard page, check **Read resource grants** under
   **Machine permissions** and save. A customer role with the same name grants
   no machine authority. The same assignment is a Management API call on
   `udibo.com`, made with the administrator's own access token carrying the
   `identity:organizations:write` scope:

   ```bash
   curl -i -X PUT "https://udibo.com/api/identity/<tenant-id>/applications/<bot-client-id>/machine-permissions" \
     -H "Authorization: Bearer <administrator-access-token>" \
     -H "Content-Type: application/json" \
     -d '{"permissions":["resource_grants.read"]}'
   ```

   Sending `{"permissions":[]}` revokes it, including for tokens the bot already
   holds.
3. Run it with a report's id:

   ```bash
   deno task report <report-id>
   ```

It prints the report's grants as JSON, and an empty `grants` list for a report
nobody has been granted. Protect that output as authorization data. It never
prints its secret or token. When it fails, it exits nonzero, prints nothing on
stdout, and says why on stderr: an unregistered `report` type or an invalid id,
a bot not yet assigned `resource_grants.read`, or credentials your tenant did
not accept.

## Telemetry

`.env` turns on Deno's built-in
[OpenTelemetry](https://docs.deno.com/runtime/fundamentals/open_telemetry/)
export (`OTEL_DENO=true`). It sends traces, metrics and logs over OTLP/HTTP to
the `OTEL_EXPORTER_OTLP_ENDPOINT` it sets, `http://localhost:4318`. This starter
bundles no collector, so nothing receives them until you run one. To see them
locally, start Grafana's all-in-one collector, then open Grafana at
<http://localhost:3000>:

```bash
docker run -p 3000:3000 -p 4317:4317 -p 4318:4318 grafana/otel-lgtm:0.8.1
```

Set `OTEL_DENO=false` in `.env.local` to turn it off. `deno task demo` always
runs with it off.

## Deploy

`Dockerfile` builds an image that serves the API on port 8011 as the `deno`
user, with a health check against `/healthz`. It reads configuration from the
environment only, running `serve:prod`'s command; `.env` and `.env.local` stay
out of the image, so a value you forget fails the boot. The build caches every
dependency, and the container starts with `--cached-only`, so it boots without
network access to a package registry.

Production takes every `OTEL_*` value from its environment, not from `.env`. The
image sets `OTEL_DENO=true`: add
`-e OTEL_EXPORTER_OTLP_ENDPOINT=<your collector's OTLP/HTTP URL>` to receive the
telemetry, or `-e OTEL_DENO=false` to export none.

```bash
docker build -t reports-api .
```

```bash
docker run --rm -e DATABASE_URL=… reports-api deno task db:migrate
```

```bash
docker run -p 8011:8011 -e UDIBO_ISSUER=… -e API_URL=… -e DATABASE_URL=… reports-api
```

Apply migrations as a release step before the new version serves. Terminate
HTTPS at your proxy and pass the Host header through unchanged: the API answers
only the host in `API_URL`, except `/healthz`, which answers any host so a load
balancer can probe it by address.

## Calling it from a browser

The API refuses a request whose `Origin` is not its own, so a browser app on
another origin cannot call it directly. Call it from that app's server instead:
a backend-for-frontend holds the person's session, attaches their access token,
and forwards the request, as the b2b-saas starter's `routes/api/main.ts` does
with `bff.attachToken()`. Register that app's application with this API's origin
as its audience, so the tokens it attaches are ones this API accepts. That keeps
the access token out of the page, where any script running there could read it.

A token without `openid`, such as a machine credential, is refused, so your
customers' own systems cannot call this API with client credentials.

## Next

- [`docs/why.md`](docs/why.md) — why it is built this way: default-deny, the
  organization from the token, the live check, what local token checks cannot
  see, and the bot's single permission. Read it before you change the parts it
  covers; delete it whenever you like.
- [`FORK.md`](FORK.md) — making it yours: what to rename, what to delete, and
  what to keep.
