import { verifyDelegation } from '@thaddeus.run/agent';
import { verifySymbolOp } from '@thaddeus.run/graph';
import { PublicIdentity } from '@thaddeus.run/identity';
import {
  decodeHeadRecord,
  type HeadRecord,
  isServedHead,
  type Op,
  type ServedHead,
  verifyHeadChain,
  verifyHeadSnapshot,
  verifyServedHead,
  verifyServedHeadLog,
} from '@thaddeus.run/log';
import { verifyRelease } from '@thaddeus.run/platform';
import { verifyProvenance } from '@thaddeus.run/provenance';
import { verifyContribution } from '@thaddeus.run/reputation';
import {
  reviewerCapabilityId,
  type ReviewEvent,
  ReviewLog,
  verifyReviewerCapability,
  verifyReviewRevocation,
  verifyVeto,
  verifyVetoWithdrawal,
  type Veto,
  vetoId,
} from '@thaddeus.run/review';
import {
  decodeBundle,
  decodeContribution,
  decodeDelegation,
  decodeRelease,
  decodeReviewRecord,
} from '@thaddeus.run/server/protocol';
import { address, ALG, verifyCapability } from '@thaddeus.run/store';

export interface VerificationOptions {
  /** Independently trusted receipts. Each pins both keys and one view's history. */
  readonly checkpoints?: readonly unknown[];
  readonly trustedHosts?: readonly string[];
}

type Failure =
  | 'bad_signature'
  | 'inconsistent_binding'
  | 'rollback'
  | 'known_checkpoint_omission'
  | 'unverifiable_host';

export interface VerificationReport {
  readonly repo: string;
  readonly code: 'verified' | Failure;
  readonly message: string;
  readonly limitation: string;
  readonly unresolvedVetoTargets: readonly string[];
  readonly compared: readonly string[];
  readonly checkpoints: readonly ServedHead[];
  readonly counts: {
    views: number;
    ops: number;
    capabilities: number;
    releases: number;
    vetoes: number;
    delegations: number;
    contributions: number;
    attestations: number;
  };
}

type ReadPages = (path: string) => Promise<unknown[]>;
type Page = Record<string, unknown>;

// Fetch and HTTP refusals keep the client's usual errors. In particular,
// fetch can throw TypeError, just like the untrusted record decoders.
class ReadFailure extends Error {}

class Finding extends Error {
  constructor(
    readonly code: Failure,
    message: string
  ) {
    super(message);
  }
}

function binding(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Finding('inconsistent_binding', what);
}

function signature(ok: boolean, what: string): void {
  if (!ok)
    throw new Finding('bad_signature', `${what} signature did not verify`);
}

function record(value: unknown): Page {
  binding(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'Expected a record'
  );
  return value as Page;
}

function array(value: unknown): unknown[] {
  binding(Array.isArray(value), 'Expected a collection');
  return value;
}

function wire(value: unknown): string {
  binding(typeof value === 'string', 'Expected an encoded record');
  return value;
}

// A strict read must distinguish an empty page from a truncated response.
async function pages(read: ReadPages, path: string): Promise<Page[]> {
  const responses = await read(path).catch((cause: unknown) => {
    if (cause instanceof Error && 'code' in cause) {
      if (cause.code === 'missing_operation')
        throw new Finding('inconsistent_binding', cause.message);
      if (
        cause.code === 'unavailable' &&
        cause.message === 'served head unavailable'
      )
        throw new Finding('unverifiable_host', cause.message);
    }
    throw new ReadFailure(path, { cause });
  });
  return responses.map((value) => {
    const page = record(value);
    binding(Object.hasOwn(page, 'nextCursor'), 'Missing pagination marker');
    return page;
  });
}

function reject(code: string, what: string): never {
  if (code === 'bad_signature' || code === 'invalid_operation')
    throw new Finding('bad_signature', what);
  if (code === 'rollback') throw new Finding('rollback', what);
  if (code === 'wrong_signer') throw new Finding('unverifiable_host', what);
  throw new Finding('inconsistent_binding', `${what} (${code})`);
}

// Verify the listing, detail and pull against one owner tip. A second read of
// the same service is useful for consistency but supplies no independent pin.
async function inspectView(
  read: ReadPages,
  head: HeadRecord,
  listed: unknown,
  signer: string | undefined,
  pin: ServedHead | undefined
) {
  const { repo, view, owner } = head;
  const name = encodeURIComponent(view);
  const detail = await pages(read, `views/${name}`);
  const pull = await pages(read, `pull?view=${name}`);
  const chain = detail.flatMap((page) =>
    array(page.chain).map(decodeHeadRecord)
  );
  const history = verifyHeadChain(chain, { repo, view, owner });
  if (!history.ok) reject(history.code, view);
  binding(chain.at(-1)?.id === head.id, 'Listed head differs from history');
  const pulled = pull.flatMap((page) =>
    array(page.chain).map(decodeHeadRecord)
  );
  binding(
    pulled.length === chain.length &&
      pulled.every((h, i) => h.id === chain[i].id),
    'Pull history differs from view history'
  );
  const tips = [listed];
  for (const page of [...detail, ...pull]) {
    binding(
      page.view === view && decodeHeadRecord(page.head).id === head.id,
      'View changed between pages'
    );
    tips.push(page.servedHead);
  }

  const entries = detail.flatMap((page) =>
    page.servedHeads === undefined ? [] : array(page.servedHeads)
  );
  let receipt: ServedHead | undefined;
  if (entries.length > 0 || tips.some((value) => value !== undefined)) {
    const tip = tips.find(isServedHead);
    binding(tip !== undefined, 'Malformed service receipt');
    const scope = { repo, view, owner, signer: signer ?? tip.signer };
    for (const value of tips) {
      const result = verifyServedHead(value, scope);
      if (!result.ok) reject(result.code, 'Service receipt');
      binding(result.checkpoint.sig === tip.sig, 'Service receipts disagree');
    }
    const result = verifyServedHeadLog(entries, {
      ...scope,
      chain,
      checkpoint: pin,
    });
    if (!result.ok) {
      if (
        pin !== undefined &&
        (result.code === 'equivocation' ||
          result.code === 'gap' ||
          entries.length === 0 ||
          (result.code === 'rollback' && head.version >= pin.version)) &&
        !entries.some((entry) => isServedHead(entry) && entry.sig === pin.sig)
      )
        throw new Finding(
          'known_checkpoint_omission',
          `Missing trusted receipt for ${view} at sequence ${pin.sequence}`
        );
      if (pin !== undefined && result.code === 'rollback')
        throw new Finding(
          'rollback',
          `${view} served version ${head.version}, behind trusted version ${pin.version}`
        );
      reject(result.code, `Service history for ${view}`);
    }
    binding(
      result.checkpoint.sig === tip.sig,
      'Service history differs from the served tip'
    );
    receipt = result.checkpoint;
  } else if (pin !== undefined) {
    throw new Finding(
      'known_checkpoint_omission',
      `Missing service history for ${view}`
    );
  }

  return { chain, receipt, bundle: inspectBundle(head, pull) };
}

// Rebuild the signed operation closure before checking the records that refer to it.
function inspectBundle(head: HeadRecord, pull: Page[]) {
  const collect = (field: string) =>
    pull.flatMap((page) => array(page[field]).map(wire));
  const bundle = decodeBundle({
    ops: collect('ops'),
    objects: collect('objects'),
    caps: collect('caps'),
    veto: collect('veto'),
    review: collect('review'),
    prov: collect('prov'),
    symop: collect('symop'),
  });
  const snapshot = verifyHeadSnapshot(head, bundle.ops);
  if (!snapshot.ok) reject(snapshot.code, `${head.view}: ${snapshot.message}`);
  const ops = new Map(bundle.ops.map((op) => [op.id, op]));
  // Recall rotates the ciphertext id. The plaintext id remains the signed link.
  const needed = new Set(
    bundle.ops.flatMap((op) =>
      op.payload !== null ? [op.payload.plaintext_id] : []
    )
  );
  for (const obj of bundle.objects) {
    binding(
      needed.delete(obj.plaintext_id) &&
        obj.alg === ALG &&
        obj.nonce instanceof Uint8Array &&
        obj.nonce.length === 24 &&
        address(obj.ciphertext) === obj.id,
      'Unbound or damaged ciphertext'
    );
  }
  binding(needed.size === 0, 'Missing operation payload');
  const objects = new Set(bundle.objects.map((obj) => obj.plaintext_id));
  for (const cap of bundle.caps) {
    signature(verifyCapability(cap), 'Capability');
    binding(objects.has(cap.object), 'Capability has no matching object');
    PublicIdentity.fromDid(cap.grantee);
  }
  for (const claim of bundle.prov) {
    signature(verifyProvenance(claim), 'Provenance');
    binding(ops.has(claim.op), 'Provenance has no matching operation');
  }
  for (const op of bundle.symop)
    signature(verifySymbolOp(op), 'Symbol operation');
  return bundle;
}

// Review history is repository-wide. Grants and targets may arrive on a
// different page or view, so resolve their links only after collecting them.
async function inspectReviews(
  repo: string,
  owner: string,
  ops: Map<string, Op>,
  events: ReviewEvent[],
  vetoes: Map<string, Veto>
) {
  const log = new ReviewLog(repo, owner);
  const grants = new Map<string, string>();
  for (const event of events) {
    switch (event.kind) {
      case 'grant':
        signature(verifyReviewerCapability(event.capability), 'Reviewer grant');
        grants.set(
          reviewerCapabilityId(event.capability),
          event.capability.reviewer
        );
        break;
      case 'revoke':
        signature(
          verifyReviewRevocation(event.revocation),
          'Review revocation'
        );
        break;
      case 'veto':
        signature(verifyVeto(event.veto), 'Veto');
        vetoes.set(vetoId(event.veto), event.veto);
        break;
      case 'withdraw':
        signature(verifyVetoWithdrawal(event.withdrawal), 'Veto withdrawal');
        break;
    }
    // A withdrawal changes status, but cannot make an out-of-scope
    // veto valid. Check original authority before applying withdrawals.
    if (event.kind !== 'withdraw') await log.import(event);
  }
  for (const event of events) {
    if (event.kind === 'withdraw') {
      const { actor, veto } = event.withdrawal;
      const target = vetoes.get(veto);
      binding(
        event.withdrawal.repo === repo &&
          (actor === owner || actor === target?.reviewer),
        'Unbound withdrawal'
      );
    }
  }
  const unresolved = new Set<string>();
  for (const veto of vetoes.values()) {
    const op = ops.get(veto.op);
    const reviewer =
      veto.grant === undefined || veto.grant === 'owner'
        ? owner
        : grants.get(veto.grant);
    binding(
      (veto.repo === undefined || veto.repo === repo) &&
        veto.reviewer === reviewer &&
        /^[0-9a-f]{64}$/.test(veto.op),
      'Veto does not match repository or reviewer authority'
    );
    // A reviewer can block an uploaded operation before it reaches any view.
    if (op === undefined) unresolved.add(veto.op);
    else
      binding(
        log.status(veto, op) !== 'unauthorized',
        'Veto outside review scope'
      );
  }
  return [...unresolved];
}

// A release may be signed by a delegate. Its heads and complete commit
// set must still describe a revision the repository owner actually signed.
function inspectReleases(
  repo: string,
  records: unknown[],
  histories: Map<string, HeadRecord[]>,
  ops: Map<string, Op>
) {
  const tags = new Set<string>();
  const releases = new Map<string, string>();
  for (const raw of records) {
    const entry = record(raw);
    const release = decodeRelease(wire(entry.record));
    signature(verifyRelease(release), 'Release');
    binding(
      release.repo === repo &&
        encodeURIComponent(release.tag) === entry.key &&
        !tags.has(release.tag),
      'Release does not match repository or tag'
    );
    const heads = new Set(release.heads);
    const revision = histories
      .get(release.view)
      ?.find(
        (h) =>
          h.heads.length === heads.size && h.heads.every((id) => heads.has(id))
      );
    const commits = release.commits.map((id) => {
      const op = ops.get(id);
      binding(op !== undefined, 'Missing release operation');
      return op;
    });
    binding(
      revision !== undefined &&
        verifyHeadSnapshot(revision, commits, { opsVerified: true }).ok,
      'Release differs from signed history'
    );
    tags.add(release.tag);
    releases.set(release.id, release.signed_by);
  }

  return releases;
}

/** Audit the public clone protocol without trusting any server validity labels. */
export async function verifyRepository(
  repo: string,
  options: VerificationOptions,
  read: ReadPages
): Promise<VerificationReport> {
  const counts = {
    views: 0,
    ops: 0,
    capabilities: 0,
    releases: 0,
    vetoes: 0,
    delegations: 0,
    contributions: 0,
    attestations: 0,
  };
  const checkpoints: ServedHead[] = [];
  const compared: string[] = [];
  let unresolvedVetoTargets: string[] = [];
  const report = (
    code: VerificationReport['code'],
    message: string
  ): VerificationReport => ({
    repo,
    code,
    message,
    counts,
    checkpoints,
    compared,
    unresolvedVetoTargets,
    limitation:
      'A second clone from the same host cannot rule out unknown withheld commits.',
  });
  try {
    const pins = new Map<string, ServedHead>();
    let owner: string | undefined;
    let signer: string | undefined;
    for (const raw of options.checkpoints ?? []) {
      binding(isServedHead(raw), 'Malformed checkpoint');
      const checked = verifyServedHead(raw, {
        repo,
        view: raw.view,
        owner: owner ?? raw.owner,
        signer: signer ?? raw.signer,
      });
      if (!checked.ok) reject(checked.code, 'Checkpoint');
      binding(!pins.has(raw.view), 'Expected one checkpoint per view');
      pins.set(raw.view, checked.checkpoint);
      owner = raw.owner;
      signer = raw.signer;
    }
    const views = new Map<string, { head: HeadRecord; receipt: unknown }>();
    for (const page of await pages(read, 'views')) {
      const receipts =
        page.servedHeads === undefined ? {} : record(page.servedHeads);
      const listed = record(page.views);
      binding(
        Object.keys(receipts).every((view) => Object.hasOwn(listed, view)),
        'Receipt for an unlisted view'
      );
      for (const [view, value] of Object.entries(listed)) {
        const head = decodeHeadRecord(value);
        owner ??= head.owner;
        binding(
          head.owner === owner &&
            head.repo === repo &&
            head.view === view &&
            !views.has(view),
          'View does not match repository, owner or name'
        );
        views.set(view, {
          head,
          receipt: Object.hasOwn(receipts, view) ? receipts[view] : undefined,
        });
      }
    }
    for (const view of pins.keys())
      if (!views.has(view))
        throw new Finding('known_checkpoint_omission', `Missing view ${view}`);
    binding(owner !== undefined && views.has('main'), 'Missing main view');

    const histories = new Map<string, HeadRecord[]>();
    const ops = new Map<string, Op>();
    const caps = new Set<string>();
    const events: ReviewEvent[] = [];
    const vetoes = new Map<string, Veto>();
    function addVeto(veto: Veto) {
      signature(verifyVeto(veto), 'Veto');
      vetoes.set(vetoId(veto), veto);
    }
    for (const [view, listed] of views) {
      const pin = pins.get(view);
      const { chain, receipt, bundle } = await inspectView(
        read,
        listed.head,
        listed.receipt,
        signer,
        pin
      );
      if (receipt !== undefined) {
        signer ??= receipt.signer;
        checkpoints.push(receipt);
        if (pin !== undefined) compared.push(view);
      }
      histories.set(view, chain);
      for (const op of bundle.ops) ops.set(op.id, op);
      for (const cap of bundle.caps) caps.add(address(cap.sig));
      for (const veto of bundle.veto) addVeto(veto);
      for (const event of bundle.review ?? []) events.push(event);
    }
    counts.views = views.size;
    counts.ops = ops.size;
    counts.capabilities = caps.size;
    const records = async (path: string, field = 'records') =>
      (await pages(read, path)).flatMap((page) => array(page[field]));
    for (const raw of await records('vetoes')) {
      const entry = record(raw);
      if (entry.legacy === true)
        addVeto(decodeReviewRecord<Veto>(wire(entry.record)));
      else events.push(decodeReviewRecord(wire(entry.record)));
    }
    unresolvedVetoTargets = await inspectReviews(
      repo,
      owner,
      ops,
      events,
      vetoes
    );
    counts.vetoes = vetoes.size;

    const agents = new Set<string>();
    for (const raw of await records('grants?verify=1')) {
      const entry = record(raw);
      const grant = decodeDelegation(wire(entry.record));
      signature(verifyDelegation(grant), 'Delegation');
      binding(
        grant.operator === owner &&
          grant.agent === entry.key &&
          !agents.has(grant.agent),
        'Delegation does not match owner or agent'
      );
      PublicIdentity.fromDid(grant.agent);
      agents.add(grant.agent);
      counts.delegations++;
    }
    const releases = inspectReleases(
      repo,
      await records('releases?verify=1'),
      histories,
      ops
    );
    counts.releases = releases.size;

    const hosts = new Set(options.trustedHosts);
    if (pins.size > 0 && signer !== undefined) hosts.add(signer);
    let untrusted: string | undefined;
    for (const raw of await records('contributions', 'contributions')) {
      const proof = decodeContribution(wire(raw));
      const checked = verifyContribution(proof);
      signature(checked.authentic, 'Contribution');
      counts.contributions++;
      signature(checked.attested, 'Attestation');
      counts.attestations++;
      const subject =
        proof.kind === 'merge'
          ? ops.get(proof.ref)?.author
          : proof.kind === 'release'
            ? releases.get(proof.ref)
            : vetoes.get(proof.ref)?.reviewer;
      binding(
        proof.repo === repo && proof.subject === subject,
        'Contribution does not match its signed record'
      );
      if (!hosts.has(proof.host)) untrusted = proof.host;
    }
    if (pins.size === 0)
      return report(
        'unverifiable_host',
        'Internal checks passed. Supply an independently trusted checkpoint.'
      );
    if (checkpoints.length !== views.size)
      return report(
        'unverifiable_host',
        'A view has no signed service receipt.'
      );
    if (compared.length !== views.size)
      return report(
        'unverifiable_host',
        'Supply an independent checkpoint for each published view.'
      );
    if (untrusted !== undefined)
      return report(
        'unverifiable_host',
        `Untrusted attestation host ${untrusted}`
      );
    return report(
      'verified',
      `Internal checks passed. Matched checkpoints for ${compared.join(', ')}.`
    );
  } catch (error) {
    if (error instanceof ReadFailure) throw error.cause;
    if (error instanceof Finding) return report(error.code, error.message);
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'bad_signature'
    )
      return report('bad_signature', error.message);
    return report(
      'inconsistent_binding',
      error instanceof Error ? error.message : 'Malformed repository data'
    );
  }
}
