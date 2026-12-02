# THA-48 and THA-93 verification record

What ran for the last three parts of
[THA-48](https://linear.app/thaddeus-run/issue/THA-48), ThadHub's file browser,
and for [THA-93](https://linear.app/thaddeus-run/issue/THA-93), private access
and permission-aware browsing, and what each run showed. The parts are a version
in the address of a file page, a grant that leaves paths out, and a repository
an admin makes public. [ThadHub's trust boundary](thadhub-trust-boundary.md)
says who reads what.

## Where it ran

The KVM dev host (Linux 7.0 x64, 4 vCPU, 7.7 GB RAM, no swap) on 2026-12-02,
under `alchemy dev` (Alchemy 2.0.0-beta.87, local workerd) with Postgres 17.12
from `embedded-postgres`, Bun 1.3.14 and Playwright's Chromium. Nothing ran
against production at `hub.thaddeus.run`.

## What ran

| Suite                                          | Result   |
| ---------------------------------------------- | -------- |
| `packages/authority` (`bun test`)              | 85 pass  |
| `packages/migrate` (`bun test`)                | 109 pass |
| `ee/hub/test/browse.test.ts`, new              | 26 pass  |
| `ee/hub/test/e2e/browser.test.ts`, 4 new       | 14 pass  |
| `ee/hub/test/policy.test.ts`, 3 new            | 6 pass   |
| `ee/hub/test/tenant-id-migration.test.ts`      | 10 pass  |
| `ee/hub/test/repo-pages.test.ts`               | 14 pass  |
| `ee/hub/test/conformance.test.ts`              | 28 pass  |
| `ee/hub/test/e2e/matrix.test.ts`, the real CLI | 14 pass  |
| `ee/hub/test/rename.test.ts`                   | 24 pass  |
| `ee/hub/test/orgs.test.ts`                     | 13 pass  |
| `ee/hub/test/authorize.test.ts`                | 7 pass   |
| `ee/hub/test/tenant-object.test.ts`            | 7 pass   |

The other hub suites did not run on this host. CI's `hub` job runs them all.

`browse.test.ts` sets up two organizations on one stage. In `acme`, Alice is
admin and Bob holds read on `acme/app`, a repository of three versions with a
`.env`, a `src/auth/login.ts`, a 300 KiB file added in version 2 and a file
deleted in version 2. `acme/internal` is a second repository. Carol is admin of
`beta`, which has its own `beta/app`. A fourth reader has no cookie.

## THA-48: a version in the address

| Check                                                                               | Observed                                                                                              |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `/api/tree/acme/app` and the same with `?at=1`, `?at=3`                             | Version 3 of 3 with a revision; version 1 of 3 with another revision and the file deleted since.      |
| `/api/raw/…/src/a.ts` with and without `?at=1`; `old.txt` with and without          | Text of version 3 and of version 1. `old.txt` at version 1; 404 at the head.                          |
| `?at=` with `0`, `4`, `abc`, `-1`, `1.5` and nothing, on the tree and the raw route | 404 `{"error":"not_found"}` each time.                                                                |
| The file page at the head and at `?at=1`                                            | "version 3" and a link to `?at=3`; "version 1", "the latest is version 3", a raw link with `?at=1`.   |
| The 300 KiB file at `?at=2`                                                         | Its text is not in the page. The raw route sends all of it as an attachment.                          |
| In Chromium: "Link to this version", then version 1, then another file in the tree  | The address gains `?at=2`. Version 1 shows the older text, and the next file opens with `?at=1` kept. |
| In Chromium: the tree at `/tree/` and at `/tree/src/a.ts`                           | Every folder closed. Opened by address, `src` is open and `secret` is not.                            |
| In Chromium: the tree at `/tree/secret`, a folder                                   | `secret` is open and `src` is not.                                                                    |

## THA-93: read permissions and exclusions

| Check                                                                                   | Observed                                                                                    |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Alice saves Bob's grant as `**` except `.env` and `src/auth/**`, while Bob is signed in | 204. The tenant policy holds the exclusions. Bob's next tree lists three files.             |
| Bob asks for both excluded files, at the head and at `?at=1`, and for a missing file    | 404 with the same body for all five.                                                        |
| Bob's tree at version 1, and two pages of excluded files                                | The tree leaves both out. Both pages are 404, and a page he may open names neither file.    |
| Bob opens version 3's change, by API and by page                                        | One file listed, 2 hidden, "2 files hidden", and no excluded name or text in either answer. |
| Alice saves an exclusion of `**`, `../up`, `a/*/b`                                      | 400 `bad_grants` each time, and Bob's grant is unchanged.                                   |
| Alice removes the exclusions, then saves them again                                     | Bob reads `.env` on his next request, then gets 404 again.                                  |
| In Chromium: Alice types `src/a.ts` under "except" on the members page and saves        | Bob's page for it is 404 and his tree does not list it. Cleared again, it is 200.           |

Symbols, search and subscriptions do not exist in ThadHub yet, so nothing was
checked for them.

## THA-48: public repositories

| Check                                                                                 | Observed                                                                                                         |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Before anything is public: the visitor and Carol ask for `acme/app`                   | The visitor gets 401 from the API and 307 to `/sign-in` from the page. Carol gets 404.                           |
| Bob, Carol, the visitor and a cross-origin request try to make it public              | 403, 404, 401 and 403. An unknown repository is 404 and a body of `"yes"` is 400. It stays private.              |
| Alice makes it public                                                                 | 204. The policy gains one `worker` with read on `app` and `**`. Admins and members are unchanged.                |
| The visitor reads the tree, a file, a deleted file at `?at=1`, versions and a change  | All 200, with every file listed and nothing hidden. The page shows the text and a "Sign in" link.                |
| The visitor asks the public repository for a missing path and for version 9           | 404 `{"error":"not_found"}` from the API, and the not-found page.                                                |
| Five answers to the visitor                                                           | Each has `cache-control: private, no-store`.                                                                     |
| Carol and Bob read `.env`                                                             | Both get it. Bob's exclusions do not apply to a public repository.                                               |
| The visitor asks for the settings page, `acme/internal` and `beta/app`                | 307 to sign in, 401 and 401. Carol gets 404 for `acme/internal`, and her dashboard lists only `beta`.            |
| 121 visitor requests from one address in a minute                                     | 120 answer 200, then 429 `slow_down` for the tree and a file, and 307 to sign in for a page.                     |
| Another address, and Carol from the limited address                                   | Both 200.                                                                                                        |
| The organization's count is reset, then six addresses send 100 requests each          | All 600 answer 200. The next request, from a seventh address, gets 429. Bob and Carol still read.                |
| Eight saves of the visibility at once, four each way                                  | Each answers 204 or 409. Afterwards Postgres and the policy agree, and one more save each way leaves them exact. |
| Alice makes it public while the tenant fails the policy read that follows the publish | 204. The visitor reads it and the policy names the reader, so Postgres and the tenant agree.                     |
| The dev runtime restarts and the tenant object is evicted                             | The visitor reads version 2 of a file and the head. Private again, Bob's exclusions hold and `?at=1` opens.      |
| Alice makes it private while the visitor and Carol are reading                        | The visitor's next request is 401 and the page 307. Carol gets 404. The policy has no `worker`.                  |
| `acme/internal` is made public, then rolled back with the owner's key                 | The visitor reads it, then gets 401. `public_at` is null, and making it public again is 404.                     |
| In Chromium: "Make public", a visitor's window, then "Make private"                   | The visitor reads a file and a change without signing in, then lands on `/sign-in`.                              |

## What this did not show

- A Worker from before this change running against a database that has
  exclusions or public repositories. `ee/hub/README.md` says what such a
  rollback does; nothing exercised it.
- The public reader key wrapped by AWS KMS. Every run used the local root key.
- A repository of more than a few files. The limits on visitors were tried with
  one small repository.
- `repo-pages.test.ts` passed only with `bun --smol`. Without it, the host ran
  out of memory during the 8 MiB change test in four runs and the kernel killed
  the Worker. A sampler showed free memory fall to 218 MB just before the Worker
  process disappeared. That test is unchanged by this work.
