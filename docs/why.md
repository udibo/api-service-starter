# Why api-service is built this way

The reasoning behind this starter, kept out of the [README](../README.md) so
that one stays a quickstart. It is yours to keep, rewrite or delete.

## Default-deny

Hono runs middleware registered with `use` for every route registered after it.
`app.ts` mounts the protected routes with `app.route("/", api)`, and `api`'s
first middleware is the token and organization check, so every route `app`
registers after that line is behind it whether or not its author remembered.
Only the routes above the mount are public. The mount copies `api`'s routes as
they stand, so a route added to `api` below it is never served at all.

A token is not the whole check: a route must also decide what the caller may do
there. `routes.test.ts` walks `app.routes` and calls every route it does not
list as public twice, once with no token, which must answer `401`, and once as a
member of an organization who holds no permission, which must answer `403`,
`404` or `405`. A route that takes a parameter is called on a row that
`seedRowsToProbe` adds to that member's organization: for an id that does not
exist, a route with no permission check answers `404` just as a refusal does, so
the test fails for a route with a parameter it adds no row for. A route added
anywhere without a permission check of its own fails the test. The alternative,
attaching the check path by path, makes the next endpoint someone adds public.

## One deployment, every customer

Each of your customers is an organization in your Udibo Identity tenant. A
person picks one when they sign in, and the token names it as `org_id`. The API
takes the organization from there and nowhere else: not from the URL, where a
caller could change it, not from the body, and never by slug, since a slug is a
display handle another organization can take — the tests include an organization
whose slug is another's id. Every query filters by that id, and ids are chosen
by the server, so a caller cannot aim a write at another organization's row.

A token that names no organization is refused rather than answered for none or
for all of them.

## Permissions from the token, one report from the tenant

The token carries the caller's permissions in their organization, so listing and
adding reports need no call to your tenant.

A grant on a single report cannot ride a token: it would have to be known when
the token was signed, and there are too many reports to put in one. So
`GET /reports/:id` asks your tenant's `/api/check` whether the caller holds
`reports:read` on that report, forwarding their own token. That answer covers
tenant-wide roles and grants on that report, and not the caller's roles in their
organization, so the API admits the organization's readers from the token first
and asks only for everyone else. The check is live: revoking a grant ends access
on the next request, where a token would keep it until it expires.

A report the caller may not read answers `404`, exactly as a report that does
not exist or belongs to another organization, so the API never confirms that an
id exists to someone who cannot see it. If your tenant cannot answer the check,
the API answers `502` rather than guessing. If it answers that the caller's
token is no longer valid, because it was revoked, the API answers `401` with a
Bearer `invalid_token` challenge, as it does for any other bad token, so the
client signs in again instead of retrying a tenant that is up.

## What a local token check cannot see

The API validates each token itself — signature, issuer, audience, expiry and
scope — against your tenant's published keys, with no call per request. It
therefore cannot see a token revoked before it expires; access lasts until then,
except on a request that asks the live check above, which refuses it. Keep
access-token lifetimes short, and set the application's lifetime in your tenant
to the longest you would accept a revoked person keeping access.

`clockSkewSeconds` is `0`, so a token is refused the moment its expiry passes by
this host's clock. A host whose clock runs ahead of your tenant's cuts every
token short by that much, and refuses tokens outright once it is ahead by a
whole token lifetime. One whose clock lags accepts each token for that much
longer past its expiry. Your tenant's access tokens carry no not-before time, so
a lagging clock does not refuse fresh ones; from an issuer that does set one, a
host whose clock lags refuses every fresh token until its clock reaches that
time. Keep your hosts' clocks synchronized rather than widening the leeway: a
wider leeway is a longer window after expiry, too.

Permission claims and OAuth scopes are separate gates, and both must pass. A
machine credential never carries `openid`, so it is refused.

## The bot

The reporting command is a different application from the one people sign in to.
It uses its own confidential credential with an explicit scope allowlist, never
forwards a person's token, and never calls the Management API. It can read
grants only because an administrator assigned it `resource_grants.read`, which
is separate from your permission registry, and revoking that stops its next run.
It writes nothing; creating organizations, inviting people and placing grants
stay with administrators.

## What the code depends on

The API relies on the token's `iss`, `aud`, `exp`, `scope`, `sub`, `client_id`,
`org_id` and `permissions` claims, and on `/api/check` for a single report.
`JwksTokenReader` validates tokens from any issuer that publishes its keys, so
those claims and that one endpoint are what another identity provider would have
to supply.
