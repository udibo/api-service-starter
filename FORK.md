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

Then follow the [README](README.md) to point it at your tenant.

## Rename

- **Your permission.** `reports:read` is the permission `main.ts` requires on
  `/reports` and appears in the README's tenant setup.
- **The resource type.** `REPORT_RESOURCE_TYPE` in your environment names the
  type your tenant registers; the README uses `report`.

## Replace

- **The `/reports` handler.** It answers a fixed sample. Replace it with your
  storage, and keep the rule that every query is scoped to
  `API_ORGANIZATION_ID`.
- **`report.ts`.** It prints who holds grants on one resource. Keep the shape —
  its own machine credential, a scope allowlist, never a user's token — and
  replace what it does with the answer.

## Keep

- **The resource server in `main.ts`.** Local token checks against your tenant's
  JWKS, the `openid` scope, the permission, and the organization compared by id,
  never by slug.
- **The host and origin checks.** They refuse requests addressed to any other
  host and cross-origin browser calls.
- **`env.ts` and `config.ts`.** A missing value fails the boot, and an issuer or
  resource URL that is not HTTPS (or loopback in development) is refused.

## Tests

Keep `app.test.ts`: `deno task test` runs this starter's own tests, and they
come with the fork. They start the API against a fake tenant from
`@udibo/oauth2/testing` and cover the permission, the organization boundary, the
slug that spells another organization's id, the `openid` scope, the audience and
the read-only method. They need nothing but Deno.

The fake answers what an app asks a tenant for — sign-in, introspection,
UserInfo, memberships and `/api/check` — and Udibo runs one contract suite
against both it and the real identity service, so the two answer alike. It does
not model your tenant's resource-grants API, so `report.ts` is not in it; test
that against a real tenant.

## What is where

```text
env.ts               # reads and validates the environment
config.ts            # the API's settings, read once at startup
main.ts              # the Hono app: host checks, resource server, /reports
report.ts            # the reporting command               -> deno task report
app.test.ts          # this API's own tests                 -> deno task test
```
