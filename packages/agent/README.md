# @thaddeus.run/agent

Agents as first-class principals for **Thaddeus** (Pillar 09 and THA-116).

An agent is a `did:key`, distinct from the human operator who delegates to it.
An operator signs a `Delegation` specifying scoped `paths`, lifetime
`maxChanges` and `maxSpend` (`spendUnit: 'land'`), optional rolling
`maxChangesPerHour` / `rollingWindowMs`, and optional UTC `not_before` /
`not_after` validity bounds.

- `DelegationLedger` provides durable, atomic, multi-node-safe grant,
  revocation, expiry, rolling-window, and budget accounting over any
  `ConditionalBackend` via `@thaddeus.run/store`'s `DelegationBudgetBackend`
  contract. See
  [`docs/delegation-budgets.md`](../../docs/delegation-budgets.md).
- `AgentRegistry` and `delegationPolicy` remain available for lightweight
  in-memory and single-process enforcement.
