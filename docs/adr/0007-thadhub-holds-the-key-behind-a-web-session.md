# ThadHub holds the key behind a web session

A person uses ThadHub in a browser with an ordinary sign-in and a cookie. The
browser holds no key. ThadHub creates one web key for each user, keeps its
private half encrypted under the root key provider, and signs every authority
request for that user's web sessions with it. The
[authority design](../superpowers/specs/2026-11-06-tha-150-trusted-service-authority-design.md)
had the browser hold a non-extractable WebCrypto key and sign each request
itself. That put key handling in front of every sign-in and tied a user to one
browser profile, which [THA-54](https://linear.app/thaddeus-run/issue/THA-54)
rules out for ordinary use.

The authority contract does not change. The web key is a member of the tenant's
policy like any other key, a session credential is still bound to a holder, and
every use is still signed with a single-use nonce. An agent's stolen credential
stays useless without the agent's key.

Two things are given up. A stolen cookie works until the web session expires or
someone revokes it, because no key in the browser stands behind it. Short
sessions, an idle limit and server-side revocation contain that. And the ThadHub
process can act as any signed-in user.
[ADR 0003](0003-trusted-code-processing-service.md) already trusts the service
with repository plaintext, so this adds no party a user did not already trust.

A user's own machines keep their own keys and link only the public half to the
profile. ThadHub never holds those. A record made through the web names the web
key under `requestedBy` and carries no actor signature, as
[ADR 0006](0006-the-service-records-actors-may-sign.md) requires.
