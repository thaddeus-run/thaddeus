# Thaddeus

Thaddeus governs how signed changes enter shared source history. These terms
distinguish proposed changes from accepted history and define what delegation
limits count.

## Language

**Operation**: A signed file-change record attributed to an author. One
publication attempt can contain several operations. _Avoid_: Commit or push when
counting individual changes.

**Upload**: Transfer of proposed operations and their associated content to a
remote. Uploading does not establish that the proposal belongs to accepted
history. _Avoid_: Landing, acceptance.

**Landing**: Acceptance of proposed operations into a shared branch under its
authorization and policy rules. _Avoid_: Upload.

**Candidate**: What one landing would put on a view: the exact revision, the
head record it was built on and the paths it changes against that record.
Approvals and checks are recorded for one candidate. _Avoid_: Change or patch,
which say nothing about the base.

**Landing attempt**: The identifier a caller gives one landing so that retrying
it is safe. An attempt lands at most once on a view. _Avoid_: Request id, which
names one HTTP request.

**Evidence**: An approval or a check result the trusted service recorded for one
candidate under one policy version. A landing counts it only while the
candidate, its base and the policy version are unchanged. _Avoid_: Status, which
suggests it follows the latest code.

**Veto**: A reviewer's standing objection to landings on one view that change
any path in the reviewer's scope. It holds until the reviewer withdraws it or
loses review authority. _Avoid_: Rejection, which suggests one candidate.

**Operation budget**: A lifetime ceiling on how many of a delegated author's
operations may be accepted through landing within a repository. Uploaded
operations that have not landed and rejected landing attempts do not consume
this budget. _Avoid_: Push budget, monetary budget.

**Actor**: The identity signing an explanation of a change. Its signature binds
the explanation to that identity. _Avoid_: Operator when referring to the
signer.

**Operation author**: The identity that signed a file-change operation. An
explanation of that operation can have a different signer. _Avoid_: Actor when
the distinction between change authorship and explanation authorship matters.

**Provenance claim**: A signed explanation referring to an operation. Several
claims can refer to the same operation, and valid signatures do not establish
agreement between their explanations. _Avoid_: Definitive reason, superseding
explanation without an explicit supersession relationship.

**Actor kind**: The actor's signed declaration of what kind of participant it
is. The declaration alone establishes neither agent behavior nor permission to
write, land, or review. _Avoid_: Verified agent identity, authorization role.

**Reviewer authority**: Permission to submit a veto over changes within a
defined review scope. It is separate from access to the proposed content and
permission to upload changes. _Avoid_: Write delegation, read access.

**Release version**: The shared version identifying the first-party packages and
binaries shipped together as one Thaddeus release. The release tag names that
same version. _Avoid_: Independent package version for members of the shared
release.

**Workspace**: An isolated view over a shared repository that points at an
immutable base revision and holds only its own changes. Workspaces are separate
unless explicitly shared. _Avoid_: Branch, for the place an agent edits; clone,
which implies a second object store.

**Workspace base**: The one version of a view a workspace was opened on, and the
revision that version names. It never changes under the workspace. _Avoid_:
Parent or upstream, which suggest it follows the view.

**Overlay**: The paths whose content in a workspace differs from its base, which
is all a workspace stores of its own. _Avoid_: Diff or patch, which name the
text of a change.

**Workspace owner**: The key that created a workspace. It alone reaches the
workspace until it shares it, and it alone changes who the workspace is shared
with. _Avoid_: Author, which names who signed an operation; the member behind an
agent session, who is not the owner.

**Workspace member**: A key a workspace is shared with, holding read, edit or
both over the paths the owner named. _Avoid_: Member on its own, which names a
user's place in an organization; policy member.

**Expectation**: What an edit says a path must hold for the edit to apply: a
content id, no file, or the sequence the workspace is at. _Avoid_: Lock, which
suggests the path is held for the writer.

**Stale write**: A write refused because an expectation it names no longer
holds. Nothing of it applies. The refusal says what each path holds that failed
its expectation, or, for an expected sequence, the sequence the workspace is at.
_Avoid_: Conflict, which names a write that lost an append race and is sent
again unchanged.

**Text edit**: A change that replaces exact text in a file, which the service
applies to the content it reads itself. _Avoid_: Structured edit, which targets
a symbol; patch for the stored diff of a migrated version.

**Checkpoint**: A named, durable binding of a workspace's exact revision to the
change journal entry that produced it, used for review, execution and
integration. _Avoid_: Commit, before the record is proposed for landing;
autosave, which is unnamed.

**Proposal**: A checkpoint offered for landing on the view its workspace's base
came from. It fixes one candidate, and its id is the landing attempt, so landing
it again lands nothing twice. _Avoid_: Pull request or merge request, which
suggest a branch that follows new commits.

**Stale base**: A workspace whose base is no longer the head of its view, so
nothing it proposes can land. The change is made again in a workspace on the
newest version. _Avoid_: Stale write, which is about one path or the workspace's
own sequence.

**Revision**: The exact content of every path in a workspace at one point,
identified by that content alone. _Avoid_: Snapshot, commit, version.

**Change journal**: A workspace's append-only record of committed transactions.
Each entry names the revision it started from and the revision it produced.
_Avoid_: Operation log, which names the shipped signed operation history.

**Transaction**: One all-or-nothing change to a workspace that may mix file
edits and structured edits. It commits as one change journal entry together with
the content it produced. _Avoid_: Commit, operation.

**File edit**: A change that writes, deletes or moves a path using exact bytes
the caller supplies. _Avoid_: Text operation.

**Structured edit**: A change that targets a symbol rather than a path, such as
a rename or a function edit. The content it produced, not its intent, is what
the workspace holds. _Avoid_: SymbolOp, which names the shipped rename record;
refactor.

**Symbol graph**: The symbols, references and imports that one analyzer version
derives from one revision, with symbol ids taken from the change journal. It can
always be rebuilt and never decides what the content is. _Avoid_: Semantic index
or semantic model, when either suggests a separate authority.

**Analyzer**: The versioned parser and name resolver for one language family
that builds the symbol graph. _Avoid_: Extractor, which names the shipped
regular-expression spike.

**Symbol id**: The identifier that stays with a symbol across renames and moves
that edits declare. It is minted once and never derived from the symbol's
current name. _Avoid_: Symbol name, locator.

**Locator**: A symbol's address at one revision: its file, enclosing
declarations, name and kind. _Avoid_: Symbol id, which survives renames.

**Trusted service**: A Thaddeus-hosted or customer-hosted service authorized to
read repository plaintext for scoped requests while keeping storage encrypted
and access audited. _Avoid_: Untrusted remote or mirror, which name the shipped
keyless server; host-blind, which no longer describes the hosted path.

**Tenant**: An isolation unit in a trusted service with its own versioned
policy. Credentials, revocations, data keys, audit records and history belong to
exactly one tenant. _Avoid_: Organization or account, which name product
concepts.

**Scope**: One of the five separate authorities a credential can carry: read,
edit, execute, review and integrate. None implies another. _Avoid_: Role,
permission level.

**Credential**: A short-lived grant the trusted service signs, bound to one
holder key, one tenant, and scopes over repositories and paths. Every use is
signed by the holder and checked against the current policy. _Avoid_: Token or
API key, which suggest a bearer secret.

**Session credential**: A credential of kind human, issued for a person's use of
the trusted service. _Avoid_: Session on its own, which no longer says whether
the credential or the web session is meant.

**User**: A person's ThadHub profile, reached by signing in. A user can belong
to several tenants and can link several keys. _Avoid_: Member, which names a
user's place in one organization; account.

**Member**: A user's place in one organization, with its admin flag and its
grants. A user in two organizations is two members. _Avoid_: User, which names
the person across organizations; policy member, which names one key's entry in a
tenant's policy.

**Organization**: The space in ThadHub that owns repositories and decides who
may do what in them. Its handle is the first part of every repository address,
and exactly one tenant backs it. _Avoid_: Tenant, which names the isolation unit
inside the trusted service; workspace, which is where an agent edits.

**Linked key**: A key attached to a user's profile, so that what it does counts
as that user's. Each machine has its own, and ThadHub keeps one for the user's
web use. Only the web key's private half is ever held by ThadHub. _Avoid_:
Identity, which names a single key pair.

**Web session**: ThadHub's record that one browser is signed in as one person,
from sign-in until logout, expiry or revocation. The browser holds only an
opaque reference to it. Ending a web session revokes the session credential
behind it. _Avoid_: Session credential, which the authority issues; login.

**Exclusion**: A path pattern a grant leaves out of the paths it names. It wins
over every other grant of the same scope in the same repository. _Avoid_: Deny
rule, blocklist.

**Public repository**: A ThadHub repository an admin opened to everyone: anyone
with its address reads all of it without signing in. Every other repository is
private. _Avoid_: Open source, which is about a license.

**Public reader**: The key ThadHub holds for one organization and signs with
when someone without a grant reads one of its public repositories. The tenant
policy names it as a worker with read on each public repository. _Avoid_:
Anonymous user, guest.

**Agent session**: A credential a member issues to an agent key it runs, cut
from the member's own grants. Revoking the member revokes it. _Avoid_:
Delegation, which names the shipped signed grant for uploads.

**Agent credential file**: The one file an agent is given: its own key, the
agent session a member opened for it, and where the service is. A renewal
replaces the session in the same file and keeps the key. _Avoid_: API key or
token, which suggest a bearer secret.

**Service record**: A record the trusted service signs about what it did and for
whom, such as a history advancement. It names who asked but is never that
actor's signature. _Avoid_: Attestation by the agent, signed by the agent.

**Actor claim**: An actor's own signature over the exact content of a service
record. Only actor claims are presented as signatures by the actor. _Avoid_:
Service record.

**Trust mark**: The bracketed word the CLI and ThadHub show next to a signed
record, naming its verification state: `[verified]`, `[attributed]`, `[stale]`,
`[revoked]`, `[unverified]`, `[unverifiable]` or `[omitted]`. Only `[verified]`
means the record can be relied on as signed. `[attributed]` marks who a service
record says asked, which is never that person's signature. _Avoid_: Badge or
check mark, which suggest a pass whatever the state.

**Migration consent**: A repository owner's signed authorization to move one
keyless repository into one trusted service. It names the service, the target
tenant and repository, the exact source history and an expiry. _Avoid_:
Credential, which the service issues rather than the owner.

**Evidence**: The original signed records of a migrated repository, kept
unchanged: head chains, operations, ciphertext, capabilities and the signed
records around them. _Avoid_: Backup, which suggests a copy anyone may restore
from without checking it.

**Cutover**: The step that makes a verified migrated copy the repository's
history in the trusted service. The keyless source is not changed by it.
_Avoid_: Switch-over or move, which suggest the source is gone.

**Rollback**: Withdrawing a migrated copy so the keyless source is the only copy
again. It is possible only while no trusted history goes past what was migrated.
_Avoid_: Revert, which names undoing a change in history.

**Storage**: The bytes ThadHub holds for one organization, as stored: each
repository's sealed content and migration records, and the organization's own
records such as audit records and policy versions. _Avoid_: Size, which names
the plaintext length of one file.

**Transfer**: The bytes of request and response bodies that travel between
ThadHub and a caller, on any address under one organization. _Avoid_: Bandwidth,
which is a rate; upload, which names sending proposed operations to a remote.

**Usage limit**: A ceiling on an organization's storage or transfer, or on one
user's transfer across every organization they reach, past which ThadHub refuses
new work. _Avoid_: Quota, which names the keyless server's per-owner ceilings;
rate limit, which bounds requests per minute.

**Immutable object**: Stored bytes whose name fixes them, such as content filed
under its content address or a revision filed under its id. A cache may keep it.
_Avoid_: Blob, which says nothing about whether it can change; record, for
heads, policies and states that a later write replaces.

**Derived result**: Output a versioned piece of code computed from immutable
objects, such as file facts or a symbol graph. It is keyed by those objects'
addresses and the code's version, so it never goes stale. _Avoid_: Index or
projection of a head, which follows something that moves.

**Performance target**: A number a build is held to, as distinct from a
measurement, which names the environment and the run that observed it. _Avoid_:
Capability, result or benchmark when no run is linked.

**Cold open**: Loading a repository that already exists on local disk into a
usable state, with nothing cached in memory. _Avoid_: Startup, cold start.

**Cold checkout**: Producing a usable local copy of a repository from a server
into an empty directory. _Avoid_: Cold install, which names installing the tool;
cold open, which starts from local disk.
