import { createFileRoute } from '@tanstack/react-router';
import { gsap } from 'gsap';
import Lenis from 'lenis';
import 'lenis/dist/lenis.css';
import { type ReactNode, useLayoutEffect, useRef } from 'react';

import { Footer } from '@/components/site/footer';
import { Nav } from '@/components/site/nav';
import { release, site } from '@/content/site';

const summary =
  'Agents can now edit code and land a change without checking out the repository.';
const docs = `${site.links.github}/blob/${release.tag}/docs`;
const artwork = '/parallel-workspaces.webp';

export const Route = createFileRoute('/blog/thaddeus-0-15')({
  head: () => ({
    meta: [
      { title: release.title },
      { name: 'description', content: summary },
      { property: 'og:type', content: 'article' },
      { property: 'og:title', content: release.title },
      { property: 'og:description', content: summary },
      { property: 'og:image', content: `https://thaddeus.run${artwork}` },
    ],
  }),
  component: ReleasePost,
});

function RenameCover(): ReactNode {
  const scene = useRef<HTMLDivElement>(null);
  const cover = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const track = scene.current;
    const frame = cover.current;
    if (track === null || frame === null) return;

    const motion = gsap.matchMedia(scene);
    motion.add('(prefers-reduced-motion: no-preference)', () => {
      const scroll = new Lenis({
        autoRaf: true,
        smoothKeyboard: true,
        syncTouch: true,
        lerp: 0.065,
        syncTouchLerp: 0.065,
        touchInertiaExponent: 1.8,
        // A two-finger pinch belongs to the browser.
        virtualScroll: ({ event }) =>
          !('touches' in event) || event.touches.length < 2,
      });

      const print = gsap
        .timeline({ paused: true, defaults: { ease: 'power1.inOut' } })
        .to('[data-upper]', { yPercent: -100, duration: 0.37 }, 0)
        .to('[data-lower]', { yPercent: 100, duration: 0.37 }, 0);

      // Finish the patch even when the reader stops scrolling mid-word.
      const patch = gsap
        .timeline({ paused: true, defaults: { ease: 'power1.inOut' } })
        .to('[data-name]', { yPercent: -50, duration: 0.28 })
        .to('[data-version]', { yPercent: -50, duration: 0.2 }, 0.31);

      // Open as the print comes fully into view. The extra space in the track
      // keeps the code in view while the first paragraph scrolls up below it.
      const progress = () => {
        const bounds = track.getBoundingClientRect();
        const height = frame.getBoundingClientRect().height;
        const start = gsap.utils.clamp(
          0,
          320,
          window.innerHeight - height - 24
        );
        const distance = start + bounds.height - height;
        return distance > 0 ? Math.max(0, (start - bounds.top) / distance) : 0;
      };
      const update = () => {
        const position = progress();
        print.time(position);
        if (position >= 0.6) patch.play();
        else patch.reverse();
      };
      patch.progress(progress() >= 0.6 ? 1 : 0);
      window.addEventListener('resize', update);
      scroll.on('scroll', update);
      update();
      return () => {
        window.removeEventListener('resize', update);
        scroll.destroy();
      };
    });
    return () => motion.revert();
  }, []);

  return (
    <div
      ref={scene}
      aria-hidden="true"
      className="release-demo mx-auto select-none"
    >
      <div
        ref={cover}
        className="release-print overflow-clip bg-[#041d56] font-mono whitespace-pre text-[#d6e8ff]"
      >
        <div className="absolute inset-x-[5.64%] top-[6%] flex justify-between sm:inset-x-[6%] sm:top-[7.68%]">
          web / main
          <div className="h-[1lh] overflow-clip">
            <div data-version>
              <div>version 3</div>
              <div>version 4</div>
            </div>
          </div>
        </div>
        <div className="absolute inset-x-[5.64%] top-[18.9%] h-px bg-[#345387] sm:inset-x-[6%]" />
        {[
          { file: 'src/lib.rs', prefix: 'pub fn ', suffix: '() {}' },
          { file: 'src/main.rs', prefix: 'fn main() { ', suffix: '(); }' },
        ].map(({ file, prefix, suffix }) => (
          <div key={file} className="release-file">
            <div className="text-[#a7c9ff]">{file}</div>
            <div className="flex">
              {prefix}
              <div className="h-[1lh] overflow-clip">
                <div data-name>
                  <div>
                    <span className="inline-block bg-[#164ca6] text-white">
                      run
                    </span>
                    {suffix}
                  </div>
                  <div>
                    <span className="inline-block bg-[#aadaff] text-[#041d56]">
                      start
                    </span>
                    {suffix}
                  </div>
                </div>
              </div>
            </div>
          </div>
        ))}
        <div
          data-upper
          className="absolute inset-x-0 top-0 h-1/2 overflow-clip"
        >
          <img
            src={artwork}
            alt=""
            width={1792}
            height={768}
            className="h-[200%] w-full object-cover"
          />
        </div>
        <div
          data-lower
          className="absolute inset-x-0 bottom-0 h-1/2 overflow-clip"
        >
          <img
            src={artwork}
            alt=""
            width={1792}
            height={768}
            className="absolute bottom-0 h-[200%] w-full object-cover"
          />
        </div>
      </div>
    </div>
  );
}

function ReleasePost(): ReactNode {
  return (
    <div className="mx-auto max-w-[1120px]">
      <Nav />
      <main>
        <article className="font-sans">
          <header className="flex flex-col items-center gap-4 px-6 pt-12 pb-9 text-center sm:gap-5 sm:pt-[76px] sm:pb-[52px]">
            <time
              dateTime="2026-12-26"
              className="text-muted font-mono text-[13px] leading-5"
            >
              December 26, 2026
            </time>
            <h1 className="text-[clamp(34px,10.8vw,66px)] leading-[1.08] font-medium tracking-[-0.05em] text-balance">
              {release.title}
            </h1>
            <p className="max-w-[580px] text-lg leading-[1.42] tracking-[-0.015em] sm:text-[22px]">
              {summary}
            </p>
          </header>
          <RenameCover />
          <div className="release-story mx-auto max-w-[704px] space-y-10 px-6 pt-10 text-[17px] leading-7 tracking-[-0.008em] sm:space-y-12 sm:pt-16 sm:pb-6 sm:text-[19px] sm:leading-[31px]">
            <section>
              <p>
                We started with an empty directory. We gave a coding agent a
                credential, a connection to Thaddeus through the Model Context
                Protocol and one task.
              </p>
              <blockquote className="border-accent text-accent border-l-2 px-[18px] py-[5px] font-mono text-[15px] leading-[25px] tracking-[-0.015em] sm:px-6 sm:text-[17px] sm:leading-7">
                Rename the function run to start in the web repository,
                everywhere it is used, and land the change. You have no checkout
                of it.
              </blockquote>
              <p>
                The agent found the definition in <code>src/lib.rs</code> and
                the call in <code>src/main.rs</code>. It changed both in a
                single patch, saved a checkpoint and landed version 4. We opened
                a fresh workspace and read the files back. Both used start.
              </p>
              <p>
                The working copy lived on the server. When the agent opened a
                workspace, Thaddeus recorded which version of main it started
                on. Workspaces on that version share the same base files. Each
                workspace stores its own edits.
              </p>
              <p>
                A checkpoint gives that work a name. Suppose you ask the agent
                to add a test after it proposes the rename. You can still open
                the exact code it proposed, even after the agent saves the test.
                To include the test in your review, the agent needs to propose a
                new checkpoint.
              </p>
            </section>
            <section>
              <h2>Two agents, one repository</h2>
              <p>
                In a second test, we started two agents on version 3. Both
                proposed a change. The first one landed, but we cut the
                connection before the agent got an answer.
              </p>
              <p>
                The first agent sent the same request again. Thaddeus recognized
                the proposal and returned version 4. There was still only one
                new entry in the history.
              </p>
              <p>
                Then we restarted the server. When the second agent tried to
                land, Thaddeus returned <code>stale_base</code>. Its proposal
                was for version 3, and main had moved on. The agent opened a
                workspace on version 4, reapplied its change and landed version
                5. Both changes were there.
              </p>
              <p>
                That distinction matters for approvals, too. You can require a
                passing check and a review before a change lands. Thaddeus
                records the version the reviewer saw and the code the check ran
                against. If the base changes, the old approval cannot carry over
                to the new proposal.
              </p>
            </section>
            <section>
              <h2>Which function did you mean?</h2>
              <p>
                Our example had one function named run. In a larger project, a
                search for run might turn up a test helper, a command line tool
                and dozens of unrelated calls. How do you tell an agent it can
                change just one of them?
              </p>
              <p>
                On a service with the workspace analyzer, Thaddeus uses the
                TypeScript compiler to connect JavaScript and TypeScript
                declarations to their callers. You can see which calls a rename
                would affect, then limit an agent&apos;s access to specific
                declarations by ID. The analyzer flags references it can&apos;t
                resolve.
              </p>
              <p>
                After an edit, the analyzer revisits the files that depend on
                the one you changed. We tried this on Thaddeus itself. When we
                edited <code>limits.ts</code>, it parsed one file, checked 21
                files that import it directly or indirectly, and reused its work
                for the other 259.
              </p>
              <a href={`${docs}/tha-36-verification.md`}>
                Read the analyzer results
              </a>
            </section>
            <section>
              <h2>How much code travels?</h2>
              <p>
                The agent read three 2 KiB files, patched them and landed the
                change. We ran the test ten times at each repository size on the
                same machine. The table shows the average number of bytes per
                change in HTTP request and response bodies, excluding headers
                and framing.
              </p>
              <table className="w-full text-right text-sm leading-6 tracking-normal">
                <caption className="sr-only">
                  Mean HTTP request and response body bytes per change
                </caption>
                <thead className="text-muted">
                  <tr>
                    <th scope="col">Files in repo</th>
                    <th scope="col">Sent</th>
                    <th scope="col">Received</th>
                  </tr>
                </thead>
                <tbody className="font-mono sm:text-base">
                  <tr>
                    <th scope="row">1,000</th>
                    <td>895 B</td>
                    <td>13,470 B</td>
                  </tr>
                  <tr>
                    <th scope="row">10,000</th>
                    <td>895 B</td>
                    <td>13,470 B</td>
                  </tr>
                </tbody>
              </table>
              <p>
                The server still has more work to do in a larger repository.
                Each landing writes a record that lists every path. In this
                test, that record grew from 92 KB to 920 KB.
              </p>
              <a href={`${docs}/tha-169-verification.md`}>
                See the experiment and measurements
              </a>
            </section>
            <section>
              <h2>What else shipped</h2>
              <p>
                You can bring local branches and their history into Thaddeus
                with <code>thaddeus git import</code>. When you export published
                history back to Git, Thaddeus checks the original commit and
                tree IDs.
              </p>
              <p>
                In ThadHub, you can search private repositories by text or exact
                symbol name. Results respect your read permissions and link to
                the revision you searched, even if the file changes before you
                open it.
              </p>
              <p>
                If you prefer your own editor, <code>thaddeus folder pull</code>{' '}
                brings selected paths from the standalone trusted service into a
                local folder. It preserves local edits. Run{' '}
                <code>thaddeus folder checkpoint</code> to save them back to the
                workspace.
              </p>
              <p>
                On the standalone service, <code>thaddeus bisect</code> runs a
                local test against checkpoints to find where a regression
                started. With <code>thaddeus revert</code>, you can stage the
                inverse of an accepted change for review.
              </p>
              <p>
                You can also run <code>thaddeus serve</code> with an
                S3-compatible bucket. To move an existing store, stop the server
                and use <code>thaddeus store-copy</code>. It compares every key
                after the move.
              </p>
            </section>
            <section>
              <h2>Try it with your own agent</h2>
              <p>
                On ThadHub, give your agent read and edit access to the paths it
                needs. It can propose a checkpoint for you to review. Grant it{' '}
                <code>integrate</code> access only if you want it to land
                changes itself.
              </p>
              <div className="flex flex-wrap gap-x-7 gap-y-3">
                <a href={`${docs}/agent-guide.md`}>Set up an agent</a>
                <a href={`${site.links.github}/releases/tag/${release.tag}`}>
                  Release notes for {release.tag}
                </a>
              </div>
            </section>
          </div>
        </article>
      </main>
      <Footer />
    </div>
  );
}
