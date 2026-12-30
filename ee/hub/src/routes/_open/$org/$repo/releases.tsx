import {
  createFileRoute,
  Link,
  useNavigate,
  useRouter,
} from '@tanstack/react-router';
import { type FormEvent, type ReactNode, useState } from 'react';

import { Loading, PENDING } from '@/components/loading';
import { RepoHeader } from '@/components/repo-header';
import { Caution, CHECKED_BY, type Shown, TrustMark } from '@/components/trust';
import { Page, Scroller } from '@/components/ui';
import { When } from '@/components/when';
import {
  Key,
  SECTION,
  SECTION_TITLE,
  ServiceKey,
} from '@/components/why-records';
import { getReleases } from '@/server/fns';
import type {
  PresentedServiceRelease,
  Releases,
  ServiceTag,
  SourceTag,
  Tag,
} from '@/server/releases';
import type { ReleaseArtifact, ReleaseCandidate } from '@/trusted/releases';

// A tag may contain slashes. Keep it in the query and authorize every
// navigation, even one back to a tag the reader has opened before.
export const Route = createFileRoute('/_open/$org/$repo/releases')({
  validateSearch: (search): { tag?: string } =>
    typeof search.tag === 'string' ? { tag: search.tag } : {},
  beforeLoad: async ({ params, search }) => ({
    releases: await getReleases({ data: { ...params, tag: search.tag } }),
  }),
  head: () => ({ meta: [{ title: 'Releases · ThadHub' }] }),
  ...PENDING,
  pendingComponent: () => <Loading>Loading releases…</Loading>,
  component: ReleasePage,
});

type SourceDetail = Extract<Releases, { kind: 'detail' }>;
type ServiceDetail = Extract<Releases, { kind: 'service-detail' }>;

function sourceSignature(entry: SourceTag): Shown {
  return {
    record: 'actor-claim',
    state: entry.state,
    signer: entry.state === 'verified' ? entry.signer : null,
    id: entry.state === 'verified' ? entry.id : null,
    verifier: {
      name: 'ThadHub, when it read the release',
      assumption:
        'ThadHub checked the release ID, signature, repository and tag. The source server enforces who can publish. Check artifact bytes against the signed digest yourself.',
    },
  };
}

function serviceSignature(entry: ServiceTag): Shown {
  return {
    record: 'service-record',
    state: entry.state,
    signer:
      entry.state === 'verified' ? <ServiceKey did={entry.service} /> : null,
    id: entry.state === 'verified' ? entry.id : null,
    verifier: CHECKED_BY.tenant,
  };
}

function tagMark(entry: Tag): Shown {
  return entry.origin === 'service'
    ? serviceSignature(entry)
    : sourceSignature(entry);
}

function ReleasePage(): ReactNode {
  const {
    me,
    releases: { page, public: isPublic },
  } = Route.useRouteContext();
  const params = Route.useParams();
  const isDetail = page.kind === 'detail' || page.kind === 'service-detail';
  return (
    <Page>
      <RepoHeader
        {...params}
        current="releases"
        public={isPublic}
        visitor={me === null}
      />
      <div className="bar">
        <h1>Releases</h1>
        {isDetail && (
          <Link
            className="lnk"
            to="/$org/$repo/releases"
            params={params}
            search={{}}
          >
            All tags
          </Link>
        )}
      </div>
      <Scroller>
        {page.kind === 'failed' && <LoadFailure />}
        {page.kind === 'list' && (
          <div className="space-y-4">
            {page.candidate !== null && (
              <CreateReleasePanel
                key={`${params.org}/${params.repo}/${page.candidate.head}/${page.candidate.policyVersion}`}
                candidate={page.candidate}
              />
            )}
            {page.sourceFailed && <LoadFailure />}
            <TagList
              key={`${params.org}/${params.repo}/${page.next ?? ''}/${page.tags.length}`}
              first={page}
            />
          </div>
        )}
        {page.kind === 'detail' && <SourceReleaseDetails {...page} />}
        {page.kind === 'service-detail' && <ServiceReleaseDetails {...page} />}
      </Scroller>
    </Page>
  );
}

function LoadFailure() {
  return (
    <p className={SECTION} role="alert">
      Could not load releases from the source.{' '}
      <button type="button" className="lnk" onClick={() => location.reload()}>
        Try again
      </button>
    </p>
  );
}

interface ArtifactDraft {
  name: string;
  uri: string;
  sha256: string;
  size: string;
  mediaType: string;
}

function CreateReleasePanel({
  candidate,
}: {
  candidate: ReleaseCandidate;
}): ReactNode {
  const params = Route.useParams();
  const navigate = useNavigate();
  const router = useRouter();
  const [tag, setTag] = useState('');
  const [notes, setNotes] = useState('');
  const [artifacts, setArtifacts] = useState<ArtifactDraft[]>([]);
  const [attempt, setAttempt] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);

  function rotateAttempt(): void {
    setAttempt(crypto.randomUUID());
    setError('');
    setStale(false);
  }

  function updateArtifact(
    index: number,
    field: keyof ArtifactDraft,
    value: string
  ): void {
    setArtifacts((prev) =>
      prev.map((row, i) => (i === index ? { ...row, [field]: value } : row))
    );
    rotateAttempt();
  }

  function addArtifact(): void {
    setArtifacts((prev) => [
      ...prev,
      { name: '', uri: '', sha256: '', size: '', mediaType: '' },
    ]);
    rotateAttempt();
  }

  function removeArtifact(index: number): void {
    setArtifacts((prev) => prev.filter((_, i) => i !== index));
    rotateAttempt();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!candidate.eligible || busy) return;
    const trimmedTag = tag.trim();
    if (trimmedTag === '') {
      setError('Enter a release tag.');
      return;
    }
    const parsedArtifacts: ReleaseArtifact[] = [];
    for (const row of artifacts) {
      const sizeText = row.size.trim();
      const size = sizeText === '' ? null : Number(sizeText);
      if (size !== null && (!Number.isSafeInteger(size) || size < 0)) {
        setError('Artifact size must be a non-negative integer or blank.');
        return;
      }
      parsedArtifacts.push({
        name: row.name.trim(),
        uri: row.uri.trim(),
        sha256: row.sha256.trim().toLowerCase(),
        size,
        mediaType: row.mediaType.trim() === '' ? null : row.mediaType.trim(),
      });
    }
    setBusy(true);
    setError('');
    setStale(false);
    try {
      const res = await fetch(
        `/api/releases/${encodeURIComponent(params.org)}/${encodeURIComponent(params.repo)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tag: trimmedTag,
            view: candidate.view,
            version: candidate.version,
            head: candidate.head,
            revision: candidate.revision,
            policyVersion: candidate.policyVersion,
            evidence: candidate.evidence,
            notes: notes.trim() === '' ? null : notes,
            artifacts: parsedArtifacts,
            attempt,
          }),
        }
      );
      if (res.ok) {
        const payload = await res.json<{ release: { tag: string } }>();
        await navigate({
          to: '/$org/$repo/releases',
          params,
          search: { tag: payload.release.tag },
        });
        return;
      }
      let message = `Could not create release (${res.status}).`;
      let code = '';
      try {
        const body = await res.json<{ error?: string; message?: string }>();
        if (typeof body.error === 'string') code = body.error;
        if (typeof body.message === 'string' && body.message !== '') {
          message = body.message;
        }
      } catch {
        // Keep fallback status message.
      }
      if (res.status === 401) {
        message = 'Your session ended. Sign in again.';
      } else if (res.status === 404) {
        message = 'Permission denied or repository unavailable.';
      }
      setError(message);
      setStale(
        res.status === 409 &&
          (code === 'stale_head' ||
            code === 'stale_result' ||
            code === 'stale_evidence')
      );
    } catch {
      setError('Could not reach ThadHub. Retry to send the same attempt.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={SECTION} data-testid="create-release">
      <h2 className={SECTION_TITLE}>Create release</h2>
      <p className="text-muted mb-3 text-[13px]">
        Bind a new release tag to the current tested revision and policy.
        ThadHub signs the service record and attributes it to your session
        without requiring a browser key.
      </p>
      <dl className="facts mb-3">
        <dt className="text-muted">Target</dt>
        <dd>
          {candidate.view} · version {candidate.version}{' '}
          <Link
            className="lnk"
            to="/$org/$repo/why/$version"
            params={{ ...params, version: String(candidate.version) }}
          >
            Why
          </Link>
        </dd>
        <dt className="text-muted">Head</dt>
        <dd className="font-mono text-[12.5px] wrap-anywhere">
          {candidate.head}
        </dd>
        <dt className="text-muted">Revision</dt>
        <dd className="font-mono text-[12.5px] wrap-anywhere">
          {candidate.revision}
        </dd>
        <dt className="text-muted">Policy</dt>
        <dd>version {candidate.policyVersion}</dd>
        <dt className="text-muted">Checks</dt>
        <dd className="flex flex-wrap gap-1.5">
          {candidate.checks.length === 0 ? (
            <span className="text-muted">None recorded</span>
          ) : (
            candidate.checks.map((c) => (
              <span key={c.name} className="tag">
                {c.name} · {c.outcome}
              </span>
            ))
          )}
        </dd>
        <dt className="text-muted">Evidence</dt>
        <dd>
          {candidate.evidence.length}{' '}
          {candidate.evidence.length === 1 ? 'record' : 'records'}
        </dd>
      </dl>
      {!candidate.eligible && candidate.reason !== null && (
        <p
          className="text-refuse mb-3"
          role="alert"
          data-testid="release-blocker"
        >
          {candidate.reason}
        </p>
      )}
      <form className="space-y-3" onSubmit={(e) => void onSubmit(e)}>
        <div>
          <label
            className="text-muted mb-1 block text-[13px]"
            htmlFor="rel-tag"
          >
            Tag
          </label>
          <input
            id="rel-tag"
            name="tag"
            type="text"
            className="input font-mono"
            placeholder="v1.0.0"
            value={tag}
            disabled={!candidate.eligible || busy}
            onChange={(e) => {
              setTag(e.target.value);
              rotateAttempt();
            }}
            required
          />
        </div>
        <div>
          <label
            className="text-muted mb-1 block text-[13px]"
            htmlFor="rel-notes"
          >
            Release notes
          </label>
          <textarea
            id="rel-notes"
            name="notes"
            className="input min-h-20"
            placeholder="Optional release notes"
            value={notes}
            disabled={!candidate.eligible || busy}
            onChange={(e) => {
              setNotes(e.target.value);
              rotateAttempt();
            }}
          />
        </div>
        {artifacts.length > 0 && (
          <div className="space-y-2">
            {artifacts.map((row, index) => (
              <div
                key={index}
                className="border-rule grid gap-2 rounded border p-3 sm:grid-cols-2"
              >
                <input
                  type="text"
                  className="input font-mono text-[13px]"
                  placeholder="Artifact name"
                  aria-label={`Artifact ${index + 1} name`}
                  value={row.name}
                  disabled={!candidate.eligible || busy}
                  onChange={(e) =>
                    updateArtifact(index, 'name', e.target.value)
                  }
                  required
                />
                <input
                  type="text"
                  className="input font-mono text-[13px]"
                  placeholder="URI (https://...)"
                  aria-label={`Artifact ${index + 1} URI`}
                  value={row.uri}
                  disabled={!candidate.eligible || busy}
                  onChange={(e) => updateArtifact(index, 'uri', e.target.value)}
                  required
                />
                <input
                  type="text"
                  className="input font-mono text-[13px] sm:col-span-2"
                  placeholder="SHA-256 (64 lowercase hex characters)"
                  aria-label={`Artifact ${index + 1} SHA-256`}
                  value={row.sha256}
                  disabled={!candidate.eligible || busy}
                  onChange={(e) =>
                    updateArtifact(index, 'sha256', e.target.value)
                  }
                  required
                />
                <input
                  type="text"
                  className="input font-mono text-[13px]"
                  placeholder="Size in bytes (optional)"
                  aria-label={`Artifact ${index + 1} size`}
                  value={row.size}
                  disabled={!candidate.eligible || busy}
                  onChange={(e) =>
                    updateArtifact(index, 'size', e.target.value)
                  }
                />
                <div className="flex gap-2">
                  <input
                    type="text"
                    className="input font-mono text-[13px]"
                    placeholder="Media type (optional)"
                    aria-label={`Artifact ${index + 1} media type`}
                    value={row.mediaType}
                    disabled={!candidate.eligible || busy}
                    onChange={(e) =>
                      updateArtifact(index, 'mediaType', e.target.value)
                    }
                  />
                  <button
                    type="button"
                    className="btn btn-quiet btn-sm"
                    disabled={busy}
                    onClick={() => removeArtifact(index)}
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            className="btn"
            disabled={!candidate.eligible || busy}
          >
            {busy ? 'Creating release…' : 'Create release'}
          </button>
          <button
            type="button"
            className="btn btn-quiet"
            disabled={!candidate.eligible || busy}
            onClick={addArtifact}
          >
            Add artifact
          </button>
          {stale && (
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => void router.invalidate()}
            >
              Refresh target
            </button>
          )}
        </div>
        {error !== '' && (
          <p className="text-refuse" role="alert" data-testid="release-error">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

// Source cursors are single-use. Keep them out of the URL and authorize
// each continuation like the first page. Drop the list on refusal.
function TagList({ first }: { first: Extract<Releases, { kind: 'list' }> }) {
  const params = Route.useParams();
  const [more, setMore] = useState<typeof first | 'failed'>();
  const [loading, setLoading] = useState(false);
  if (more === 'failed') return <LoadFailure />;
  const page = more ?? first;
  if (page.tags.length === 0) {
    if (page.sourceFailed) {
      return more !== undefined ? <LoadFailure /> : null;
    }
    return <p className={SECTION}>No releases yet.</p>;
  }

  async function load(cursor: string) {
    setLoading(true);
    try {
      const result = await getReleases({ data: { ...params, cursor } });
      if (result.page.kind === 'list') {
        const seen = new Set(page.tags.map((t) => t.tag));
        setMore({
          ...result.page,
          tags: [
            ...page.tags,
            ...result.page.tags.filter((t) => !seen.has(t.tag)),
          ],
        });
      } else {
        const serviceTags = page.tags.filter((t) => t.origin === 'service');
        if (serviceTags.length > 0) {
          setMore({
            ...page,
            tags: serviceTags,
            next: null,
            sourceFailed: true,
          });
        } else {
          setMore('failed');
        }
      }
    } catch {
      setMore('failed');
    } finally {
      setLoading(false);
    }
  }

  const next = page.next;
  return (
    <>
      {more !== undefined && more.sourceFailed && <LoadFailure />}
      <ul className="panel divide-rule divide-y">
        {page.tags.map((entry) => (
          <li
            key={entry.tag}
            className="flex flex-wrap items-center gap-3 px-5 py-3"
          >
            <Link
              to="/$org/$repo/releases"
              params={params}
              search={{ tag: entry.tag }}
              className="font-mono font-medium wrap-anywhere hover:underline"
            >
              {entry.tag}
            </Link>
            <TrustMark v={tagMark(entry)} of={`release ${entry.tag}`} />
            {entry.state === 'verified' && (
              <span className="text-muted ml-auto text-[13px] wrap-anywhere">
                {entry.view}
                {entry.origin === 'service' ? ` · v${entry.version}` : ''} ·{' '}
                <When at={entry.at} />
              </span>
            )}
          </li>
        ))}
      </ul>
      {next !== null && (
        <button
          className="btn mt-3"
          type="button"
          disabled={loading}
          onClick={() => void load(next)}
        >
          {loading ? 'Loading releases…' : 'More tags'}
        </button>
      )}
    </>
  );
}

function ArtifactManifest({
  artifacts,
}: {
  artifacts: readonly ReleaseArtifact[];
}): ReactNode {
  return (
    <section className={SECTION}>
      <h2 className={SECTION_TITLE}>Artifact manifest</h2>
      {artifacts.length === 0 && <p>No artifacts.</p>}
      {artifacts.map((artifact, index) => (
        <dl
          key={index}
          className="facts border-rule border-t py-3 font-mono wrap-anywhere"
        >
          <dt>Name</dt>
          <dd>{artifact.name}</dd>
          <dt>URI</dt>
          <dd>{artifact.uri}</dd>
          <dt>SHA-256</dt>
          <dd>{artifact.sha256}</dd>
          <dt>Size</dt>
          <dd>
            {artifact.size === null ? 'Unknown' : `${artifact.size} bytes`}
          </dd>
          <dt>Media type</dt>
          <dd>{artifact.mediaType ?? 'Unknown'}</dd>
        </dl>
      ))}
    </section>
  );
}

function SourceReleaseDetails({ entry, release }: SourceDetail): ReactNode {
  const mark = sourceSignature(entry);
  return (
    <div className="space-y-4">
      <section className={SECTION}>
        <div className={SECTION_TITLE}>
          <h2 className="font-mono wrap-anywhere">{entry.tag}</h2>
          <TrustMark v={mark} of={`release ${entry.tag}`} />
        </div>
        <Caution v={mark} />
        {release !== null && (
          <>
            <p className="text-muted mb-3 text-[13px] wrap-anywhere">
              {release.view} · <When at={release.at} /> ·{' '}
              {release.commits.length}{' '}
              {release.commits.length === 1 ? 'commit' : 'commits'}
            </p>
            <dl className="facts">
              <dt>Signed by</dt>
              <dd className="font-mono wrap-anywhere">{release.signed_by}</dd>
              <dt>Release ID</dt>
              <dd className="font-mono wrap-anywhere">{release.id}</dd>
            </dl>
            <a
              className="lnk mt-3 inline-block"
              download="release.json"
              href={
                'data:application/json,' +
                encodeURIComponent(JSON.stringify(release))
              }
            >
              Download signed release
            </a>
          </>
        )}
      </section>
      {release !== null && (
        <>
          <section className={SECTION}>
            <h2 className={SECTION_TITLE}>Release notes</h2>
            <p className="wrap-anywhere whitespace-pre-wrap">
              {release.notes ?? 'No release notes.'}
            </p>
          </section>
          <ArtifactManifest artifacts={release.artifacts} />
        </>
      )}
    </div>
  );
}

function ServiceReleaseDetails({ entry, release }: ServiceDetail): ReactNode {
  const params = Route.useParams();
  const mark = serviceSignature(entry);
  const attributed: Shown = { ...mark, state: 'attributed' };
  return (
    <div className="space-y-4">
      <section className={SECTION} data-testid="service-release">
        <div className={SECTION_TITLE}>
          <h2 className="font-mono wrap-anywhere">{entry.tag}</h2>
          <TrustMark v={mark} of={`release ${entry.tag}`} />
        </div>
        <Caution v={mark} />
        {release !== null && (
          <ServiceReleaseMeta
            release={release}
            attributed={attributed}
            params={params}
          />
        )}
      </section>
      {release !== null && (
        <>
          <section className={SECTION} data-testid="release-evidence">
            <h2 className={SECTION_TITLE}>Auditable evidence</h2>
            {release.evidence.length === 0 ? (
              <p className="text-muted">No evidence records.</p>
            ) : (
              <ul className="divide-rule divide-y">
                {release.evidence.map((rec) => (
                  <li key={rec.id} className="py-2.5 text-[13px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="tag">
                        {rec.check !== null
                          ? `check · ${rec.check.name} · ${rec.check.outcome}${rec.check.run === undefined ? '' : ` · run ${rec.check.run}`}`
                          : 'approval'}
                      </span>
                      <span className="text-muted">
                        policy {rec.policyVersion} · <When at={rec.at} />
                      </span>
                    </div>
                    <div className="text-muted mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span>
                        Recorded by <Key k={rec.requestedBy} />
                        {` · ${rec.actorKind}`}
                      </span>
                      {rec.onBehalfOf !== null && (
                        <span>
                          on behalf of <Key k={rec.onBehalfOf} />
                        </span>
                      )}
                      <span className="font-mono text-[12px] wrap-anywhere">
                        {rec.id}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className={SECTION}>
            <h2 className={SECTION_TITLE}>Release notes</h2>
            <p className="wrap-anywhere whitespace-pre-wrap">
              {release.notes ?? 'No release notes.'}
            </p>
          </section>
          <ArtifactManifest artifacts={release.artifacts} />
        </>
      )}
    </div>
  );
}

function ServiceReleaseMeta({
  release,
  attributed,
  params,
}: {
  release: PresentedServiceRelease;
  attributed: Shown;
  params: { org: string; repo: string };
}): ReactNode {
  return (
    <>
      <p className="text-muted mb-3 text-[13px] wrap-anywhere">
        {release.view} · version {release.version} · <When at={release.at} /> ·
        policy {release.policyVersion}
      </p>
      <dl className="facts">
        <dt className="text-muted">Requested by</dt>
        <dd data-testid="release-requested-by">
          <Key k={release.requestedBy} />
          <span className="text-muted">{` · ${release.kind}`}</span>{' '}
          <TrustMark
            v={attributed}
            of={`who requested release ${release.tag}`}
          />
        </dd>
        {release.onBehalfOf !== null && (
          <>
            <dt className="text-muted">On behalf of</dt>
            <dd>
              <Key k={release.onBehalfOf} />
            </dd>
          </>
        )}
        <dt className="text-muted">Signed by</dt>
        <dd data-testid="release-signed-by">
          {release.signedBy.length === 0 ? (
            <span>Nobody. No person or agent signed this release.</span>
          ) : (
            <ul>
              {release.signedBy.map((k) => (
                <li key={k.did}>
                  <TrustMark
                    v={{
                      state: 'verified',
                      record: 'actor-claim',
                      id: null,
                      signer: <Key k={k} />,
                      verifier: CHECKED_BY.tenant,
                    }}
                    of="the actor’s signature"
                  />{' '}
                  <Key k={k} />
                </li>
              ))}
            </ul>
          )}
        </dd>
        <dt className="text-muted">Revision</dt>
        <dd className="font-mono wrap-anywhere">
          {release.revision}
          {release.view === 'main' && (
            <>
              {' '}
              <Link
                className="lnk font-sans"
                to="/$org/$repo/tree/$"
                params={{ ...params, _splat: '' }}
                search={{ at: release.version }}
              >
                Files
              </Link>{' '}
              ·{' '}
              <Link
                className="lnk font-sans"
                to="/$org/$repo/why/$version"
                params={{ ...params, version: String(release.version) }}
              >
                Why
              </Link>
            </>
          )}
        </dd>
        <dt className="text-muted">Head</dt>
        <dd className="font-mono wrap-anywhere">{release.head}</dd>
        <dt className="text-muted">Policy</dt>
        <dd>version {release.policyVersion}</dd>
        <dt className="text-muted">Release ID</dt>
        <dd className="font-mono wrap-anywhere">{release.id}</dd>
        <dt className="text-muted">Attempt</dt>
        <dd className="font-mono wrap-anywhere">{release.attempt}</dd>
      </dl>
      <a
        className="lnk mt-3 inline-block"
        download="release.json"
        href={
          'data:application/json,' + encodeURIComponent(JSON.stringify(release))
        }
      >
        Download release JSON
      </a>
    </>
  );
}
