# Why api-service is built this way

The reasoning behind this starter, kept out of the [README](../README.md) so
that one stays a quickstart. It is yours to keep, rewrite or delete.

## Boundaries

The two registrations have different purposes. The API accepts user tokens with
`openid`; a bot cannot mint that scope. The reporting command never forwards a
user's JWT to tenant administration and never uses `/api/identity/*` with its
machine token. It reads grants only; organization creation, invitations and
grant writes are outside this version.

JWT validation checks signature, issuer, audience and expiry locally. It does
not look up immediate revocation; a valid token can remain usable until its
expiry. Keep access-token lifetimes short and host clocks synchronized. The
organization check compares the verified ID exactly, not a matching slug.
Permission claims are independent of OAuth scopes; both gates must pass.

The application is deliberately small: no browser UI, database, scheduler, token
persistence, or production request-logging pipeline is included. Supply those
according to your application's needs without logging credentials.
