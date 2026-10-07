# Making api-service yours

## Get a copy

Choose **Use this template** on
[udibo/api-service-starter](https://github.com/udibo/api-service-starter) to
start a repository of your own, or clone it:

```bash
git clone https://github.com/udibo/api-service-starter.git my-app
```

Then, inside `my-app`, install and check it:

```bash
deno install
```

```bash
deno task check
```

`deno.json` already carries the two settings a repository root needs.
`minimumDependencyAge` refuses a third-party release in its first three days,
which is when a compromised one is most often caught, while taking `@udibo/*`
releases the day they ship; the second keeps npm packages in a local
`node_modules`. This repository's CI runs the same install, check, build and
`deno task test` on every change.

Then run `deno task demo`, and follow the [README](README.md) to point it at
your Udibo Identity tenant.

## Rename

- **Your permissions and resource type.** `vocabulary.ts` names them:
  `REPORTS_READ`, `REPORTS_WRITE` and `REPORT_TYPE`. Rename them there, and
  register the new names in your tenant.
- **Your origin.** `API_URL` is the audience your tenant's application
  registration names; change both together.
- **The service name.** `OTEL_SERVICE_NAME` in `.env` and the `Dockerfile`, and
  `service` in the `GET /` answer in `app.ts`.

## Replace

- **Reports.** `db/schema.ts` is the table, `data/reports.ts` the queries and
  `app.ts` the routes. Replace them with yours, and keep two rules: every row
  has an organization id, and every query filters by the one in the caller's
  token. After changing the schema, generate a migration with
  `deno task db:generate <name>`, and make `seedRowsToProbe` in `routes.test.ts`
  add one of your rows in place of a report.
- **`report.ts`.** It prints who holds grants on one report. Keep the shape —
  its own machine credential, a scope allowlist, one administrator-assigned
  permission, never a person's token — and replace what it does with the answer.

## Delete

- **`demo.ts`**, once you have a tenant, with the `demo` task and `demo`
  permission set in `deno.json`, the `deno task demo` tests in `app.test.ts`,
  and `demo.ts` in the `build` task. The missing-setting message in `env.ts`
  still suggests `deno task demo`; drop that sentence, and the test in
  `app.test.ts` that expects it.
- **`token.ts`**, once you have a client of your own, with the `token` task and
  its test, and `token.ts` in the `build` task.
- **`db/seed.ts`**, once you have real data, with the `db:seed` task and its
  test. `demo.ts` seeds through it, so delete the two together or keep both.

## Keep

- **The default-deny shape of `app.ts`.** `/healthz` and `/` come before the
  protected routes are mounted; everything after `app.route("/", api)` requires
  a person's token with `openid` that names an organization. Add your routes to
  `api` above the mount, each with its own permission check. Add a public route
  only above the mount, and list it in `routes.test.ts` in the same change: that
  test fails when any other route answers without a token, or answers a member
  who holds no permission. A route that takes a parameter, such as
  `/projects/:id`, also needs a row that its `seedRowsToProbe` adds and a path
  to it, so the test calls the route on a row that exists.
- **The organization from the token, by id.** Never read it from the URL, the
  body or a slug.
- **The live check on one report.** A grant on a single report never rides a
  token, so `GET /reports/:id` asks your tenant. Unknown reports, other
  organizations' reports and reports the caller may not read all answer the same
  `404`.
- **The host and origin checks.** They refuse requests addressed to any other
  host and browser calls from other sites. `/healthz` sits above them so a load
  balancer can probe it by address.
- **`env.ts` and `config.ts`.** A missing value stops the boot with one line
  naming every problem, and an issuer or origin that is not HTTPS (or loopback
  in development) is refused.
- **`clockSkewSeconds = 0`.** See [`docs/why.md`](docs/why.md) for what it
  costs.

## Tests

`deno task test` runs this API's own tests, and they come with the fork. They
start the API against a stand-in tenant from `@udibo/oauth2/testing` and a
throwaway database on the Postgres in `DATABASE_URL`, and cover the permissions,
the organization boundary, the slug that spells another organization's id, the
per-report grant, the `openid` scope, the audience, the methods each route
declares, the host and origin checks and the boot's refusals. They also run
`deno task demo` and check every curl it prints, drive `deno task token` through
a browser sign-in, and run the seed twice to show it adds to one organization
once. `routes.test.ts` is the default-deny check: it calls every route with no
token and as a member who holds no permission, on a row that exists for each
route that takes a parameter.

The stand-in answers what an API asks a tenant for — sign-in, tokens, JWKS,
UserInfo, memberships and `/api/check` — and Udibo runs one contract suite
against both it and the real identity service, so the two answer alike. The
tests here do not cover `report.ts`, but the stand-in can. Register a machine
application with `addClient`, giving it a `secret`,
`grants: ["client_credentials"]`, `scopes: ["identity:organizations:read"]` and
`machinePermissions: ["resource_grants.read"]`, and add grants with `grant`. Its
`GET /api/resource-grants` then lists them to that application's token.

## What is where

```text
app.ts               # the API: public routes, then the protected ones
main.ts              # serves app.ts                          -> deno task serve
config.ts            # the API's settings, read once at startup
env.ts               # reads settings and reports every problem at once
vocabulary.ts        # permission and resource type names your tenant registers
data/reports.ts      # the organization-scoped queries
db/                  # schema, migrations, sample reports, Postgres client
report.ts            # the reporting bot                      -> deno task report
token.ts             # browser sign-in for a token            -> deno task token
demo.ts              # the API against a stand-in tenant      -> deno task demo
app.test.ts          # this API's own tests                   -> deno task test
routes.test.ts       # the default-deny check                 -> deno task test
Dockerfile           # the production image
compose.yaml         # local Postgres
```
