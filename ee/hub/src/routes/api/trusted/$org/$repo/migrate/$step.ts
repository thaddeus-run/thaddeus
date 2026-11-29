import { createFileRoute } from '@tanstack/react-router';

import { machineRoute, migrateStep } from '@/server/machine';

// One step of moving a repository in from a Thaddeus server: prepare, begin,
// missing, put, verify, cutover, rollback or status. Every request is signed
// by a linked machine key.
export const Route = createFileRoute('/api/trusted/$org/$repo/migrate/$step')({
  server: {
    handlers: {
      POST: ({ params, request }) =>
        machineRoute(() =>
          migrateStep(params.org, params.repo, params.step, request)
        ),
    },
  },
});
