# @thaddeus.run/agent

Agents as first-class principals for **Thaddeus** (Pillar 09 and THA-116).

An agent is a `did:key`, distinct from the human operator who delegates to it.
An operator signs a `Delegation` specifying scoped `paths`, lifetime
`maxChanges` and `maxSpend` (`spendUnit: 'land'`), optional rolling
`maxChangesPerHour` / `rollingWindowMs`, and optional UTC `not_before` /
`not_after` validity bounds.

- `DelegationLedger` enforces grants, revocation, expiry and budgets through
  `@thaddeus.run/store`'s `DelegationBudgetBackend`. Coordination across nodes
  requires shared conditional writes. `MemoryBackend` and `FileBackend`
  coordinate writers in one process. The server still requires one server per
  store for other writes. See
  [`docs/delegation-budgets.md`](../../docs/delegation-budgets.md).
- `AgentRegistry` and `delegationPolicy` remain available for lightweight
  in-memory and single-process enforcement.
