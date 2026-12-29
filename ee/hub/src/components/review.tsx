import { Link } from '@tanstack/react-router';
import type { ReviewRequirement } from '@thaddeus.run/authority';
import { type ReactNode, useState } from 'react';

import { When } from './when';
import type { Decision, ReviewItem } from '@/trusted/review';

const escalations = {
  human_review: 'A human must approve this change.',
  attempt_limit:
    'The integration agent ran out of attempts. A human must approve.',
  veto: 'A standing veto blocks landing.',
};

function SemanticReview({ review }: { review: ReviewRequirement }): ReactNode {
  return (
    <div>
      <p>
        Semantic review · {review.classification}
        {'reason' in review && ` · ${review.reason.replaceAll('_', ' ')}`}
        {review.path && (
          <>
            {' '}
            · <code>{review.path}</code>
          </>
        )}
      </p>
      {review.requirement === 'auto' ? (
        <p>Cleared automatically under policy {review.policyVersion}.</p>
      ) : review.requirement === 'approval' ? (
        <p>Requires independent approval.</p>
      ) : review.reviewers.length > 0 ? (
        <p>
          Requires one of these human reviewers ·{' '}
          <code>{review.reviewers.join(', ')}</code>
        </p>
      ) : (
        <p className="text-refuse">
          No eligible reviewer.{' '}
          {'reason' in review && review.reason === 'authorship'
            ? 'Create and propose a new checkpoint to record authorship.'
            : 'Ask an admin to check the review policy.'}
        </p>
      )}
    </div>
  );
}

function Requirements({ item }: { item: ReviewItem }): ReactNode {
  const { state } = item;
  if (state.kind === 'conflict')
    return (
      <p>
        Base moved to v{state.version} · <code>{state.head}</code>. Propose a
        new checkpoint.
      </p>
    );
  if (state.kind === 'landed')
    return (
      <>
        <p>
          Landed in v{state.version} under policy {state.landingPolicy}
          {item.proposal.view === 'main' && (
            <>
              {' '}
              ·{' '}
              <Link
                className="lnk"
                from="/$org/$repo/workspaces"
                to="/$org/$repo/why/$version"
                params={{ version: String(state.version) }}
              >
                Why this version changed
              </Link>
            </>
          )}
        </p>
        <p>
          Signed head <code>{state.head}</code>
        </p>
        <p>
          Integrated by <code>{state.by}</code> · attempt{' '}
          <code>{state.attempt}</code>
        </p>
        <p>
          Evidence ·{' '}
          {state.evidence.length === 0
            ? 'None cited'
            : state.evidence.join(', ')}
        </p>
      </>
    );
  return (
    <>
      <p>
        Policy {state.policyVersion} · {state.approvals} of{' '}
        {state.requiredApprovals} required independent approvals
      </p>
      <p className="text-muted">
        If you land this proposal, your own approval does not count.
      </p>
      {state.escalation && (
        <p className="text-refuse">{escalations[state.escalation]}</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        Checks
        {state.checks.length === 0 && ' · None required'}
        {state.checks.map((check) => (
          <span key={check.name} className="tag">
            {check.name} · {check.outcome}
            {check.run > 0 && ` · run ${check.run}`}
          </span>
        ))}
      </div>
    </>
  );
}

// The parent keys decisions by proposal and policy. A poll can update checks
// while someone types, but a different candidate never inherits the draft.
export function Review({
  item,
  url,
  refresh,
}: {
  item: ReviewItem;
  url: string;
  refresh: () => void;
}): ReactNode {
  const { checkpoint, proposal, attemptedAt, state, vetoes } = item;
  const [reason, setReason] = useState('');
  const [attempt, setAttempt] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  async function submit(decision: Decision): Promise<void> {
    setBusy(true);
    setError('');
    setReceipt('');
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...decision,
          position: proposal.position,
          proposal: proposal.id,
        }),
      });
      if (!res.ok) {
        setError(
          res.status === 401
            ? 'Your session ended. Sign in again.'
            : res.status === 404
              ? 'Permission denied or proposal unavailable. Check your workspace share and review or veto grant.'
              : res.status === 409
                ? 'The proposal or policy changed. Refresh and review it again.'
                : `Decision refused (${res.status}). Try again.`
        );
        return;
      }
      const { id } = await res.json<{ id: string }>();
      const label =
        decision.action === 'approve'
          ? 'Approval recorded'
          : decision.action === 'veto'
            ? 'Veto recorded'
            : 'Veto withdrawn';
      setReceipt(`${label} · ${id}`);
      setReason('');
      setAttempt(crypto.randomUUID());
      refresh();
    } catch {
      setError(
        'Connection lost. Refresh to check whether the decision was recorded.'
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel space-y-3 p-4 wrap-anywhere">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-semibold">{checkpoint.name}</h3>
        <span className="tag">
          {proposal.view} v{proposal.base.version}
        </span>
        <span className="tag tag-accent">{state.kind}</span>
        <When at={proposal.proposedAt} />
      </div>
      <div className="space-y-1">
        <p>
          Candidate <code>{proposal.revision}</code>
        </p>
        <p>
          Base head <code>{proposal.base.head}</code>
        </p>
        <p>
          Checkpoint #{checkpoint.seq} · <code>{checkpoint.id}</code>
        </p>
        <p>
          Proposed by {proposal.proposedBy.kind}{' '}
          <code>{proposal.proposedBy.subject}</code>
        </p>
        <p>
          Integration attempt <code>{proposal.id}</code> ·{' '}
          {attemptedAt === null ? 'Not attempted' : <When at={attemptedAt} />}
        </p>
        <details>
          <summary className="cursor-pointer">
            {proposal.changed} changed{' '}
            {proposal.changed === 1 ? 'path' : 'paths'}
          </summary>
          {item.paths.map((path) => (
            <div key={path}>
              <code>{path}</code>
            </div>
          ))}
        </details>
      </div>
      {state.review !== undefined && <SemanticReview review={state.review} />}
      <Requirements item={item} />
      {'policyVersion' in state && (
        <div className="space-y-2 border-t pt-3">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() =>
              void submit({
                action: 'approve',
                policyVersion: state.policyVersion,
              })
            }
          >
            Approve
          </button>
          {vetoes.length === 0 && (
            <>
              <p className="text-muted">
                A veto blocks future landings on {proposal.view} that touch any
                of these paths until withdrawn or revoked.
              </p>
              <div className="flex flex-wrap gap-2">
                <input
                  className="input max-w-md"
                  aria-label="Veto reason"
                  placeholder="Veto reason"
                  value={reason}
                  maxLength={2000}
                  disabled={busy}
                  onChange={(e) => setReason(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy || reason.trim() === ''}
                  onClick={() =>
                    void submit({
                      action: 'veto',
                      policyVersion: state.policyVersion,
                      reason,
                      attempt,
                    })
                  }
                >
                  Veto
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {vetoes.map((veto) => (
        <div className="flex flex-wrap items-center gap-3" key={veto.id}>
          <span>Your veto · {veto.reason}</span>
          <button
            type="button"
            className="btn btn-quiet"
            disabled={busy}
            onClick={() => void submit({ action: 'withdraw', veto: veto.id })}
          >
            Withdraw veto
          </button>
        </div>
      ))}
      {error !== '' && (
        <p className="text-refuse" role="alert">
          {error}
        </p>
      )}
      {receipt !== '' && <p role="status">{receipt}</p>}
    </section>
  );
}
