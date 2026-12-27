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

// Each line follows a branch of the original 1792 × 768 print.
const branches = [
  'M 210 374 C 396 374 486 296 638 221 C 784 150 972 184 1150 217 S 1365 280 1460 331 Q 1545 381 1656 379',
  'M 210 374 C 408 385 504 293 643 284 C 834 257 909 299 1110 299 S 1327 304 1445 352 Q 1539 385 1656 379',
  'M 210 374 C 434 403 478 340 651 347 C 850 351 934 402 1136 373 S 1362 372 1461 382 Q 1543 387 1656 379',
  'M 210 374 C 454 379 570 397 708 424 S 1003 477 1136 447 C 1374 390 1497 413 1656 379',
  'M 210 374 C 396 371 493 424 650 488 C 803 552 1018 565 1170 522 C 1344 476 1470 390 1656 379',
] as const;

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

function ReleasePost(): ReactNode {
  const article = useRef<HTMLElement>(null);
  const cover = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const frame = cover.current;
    if (frame === null) return;
    const motion = gsap.matchMedia(article);
    motion.add('(prefers-reduced-motion: no-preference)', () => {
      const scroll = new Lenis({
        autoRaf: true,
        smoothKeyboard: true,
        lerp: 0.075,
      });
      gsap.from('header', { y: 24, duration: 0.85, ease: 'power2.out' });
      gsap.from('header', { opacity: 0.55, duration: 0.65 });
      gsap.from('img', { opacity: 0.36, delay: 0.08, duration: 1 });
      // Animate the SVG attribute so fractional path lengths aren't rounded to pixels.
      const light = gsap.to(frame.querySelectorAll('path'), {
        attr: { 'stroke-dashoffset': -1 },
        ease: 'none',
        duration: 2.166,
        delay: 0.26,
        stagger: { from: 'center', amount: 0.16 },
      });

      // Drive both tweens from the same scroll position, including native touch
      // scrolling. Only replay the light when the reader returns to the cover.
      const crop = gsap.to(frame.children, {
        scale: 1.24,
        yPercent: 10,
        ease: 'none',
        paused: true,
      });
      const reading = gsap.to('[data-reading-progress]', {
        xPercent: 100,
        ease: 'none',
        paused: true,
      });
      let wasVisible = true;
      const update = () => {
        const { top, bottom, height } = frame.getBoundingClientRect();
        const visible = bottom > 0 && top < window.innerHeight;
        if (visible && !wasVisible) light.restart();
        wasVisible = visible;
        crop.progress(Math.min(1, scroll.scroll / height));
        reading.progress(scroll.progress);
      };
      const resize = () => scroll.resize();
      window.addEventListener('resize', resize);
      scroll.on('scroll', update);
      update();
      return () => {
        window.removeEventListener('resize', resize);
        scroll.destroy();
      };
    });
    return () => motion.revert();
  }, []);

  return (
    <div className="mx-auto max-w-[1120px]">
      <Nav />
      <main>
        <article ref={article} className="font-sans">
          <div
            aria-hidden="true"
            data-reading-progress
            className="bg-accent pointer-events-none fixed top-0 right-full z-50 h-[3px] w-full"
          />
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
          <div ref={cover} className="overflow-clip sm:mx-7">
            <div className="relative">
              <img
                src={artwork}
                alt=""
                width={1792}
                height={768}
                className="aspect-[390/232] h-auto w-full object-cover sm:aspect-[7/3]"
              />
              <svg
                aria-hidden="true"
                viewBox="0 0 1792 768"
                preserveAspectRatio="xMidYMid slice"
                className="pointer-events-none absolute inset-0 size-full drop-shadow-[0_0_6px_#68d6ff]"
                fill="none"
                stroke="#e6f7ff"
                strokeWidth="4"
                strokeDasharray="0.14 1.2"
              >
                {branches.map((d) => (
                  <path key={d} d={d} pathLength={1} strokeDashoffset="0.14" />
                ))}
              </svg>
            </div>
          </div>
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
