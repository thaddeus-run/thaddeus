import { createFileRoute, Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { About } from '@/components/site/about';
import { Features } from '@/components/site/features';
import { Footer } from '@/components/site/footer';
import { Glossary } from '@/components/site/glossary';
import { Hero } from '@/components/site/hero';
import { HowItWorks } from '@/components/site/how-it-works';
import { Ledger } from '@/components/site/ledger';
import { Nav } from '@/components/site/nav';
import { Security } from '@/components/site/security';
import { release } from '@/content/site';

export const Route = createFileRoute('/')({
  component: LandingPage,
});

function LandingPage(): ReactNode {
  return (
    <div className="mx-auto max-w-[1120px]">
      <Nav />
      <main>
        <Link
          to={release.path}
          className="group border-rule bg-tint focus-visible:outline-accent flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b px-2 py-3 text-xs leading-5 outline-offset-[-3px] sm:gap-x-[18px] sm:text-[13px]"
        >
          <span className="flex items-center gap-2.5">
            <span className="bg-accent size-1.5 rounded-full" />
            {release.title}
          </span>
          <span className="text-accent group-hover:underline">[read post]</span>
        </Link>
        <Hero />
        <Ledger />
        <HowItWorks />
        <Features />
        <Security />
        <Glossary />
        <About />
      </main>
      <Footer />
    </div>
  );
}
