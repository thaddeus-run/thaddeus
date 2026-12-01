import { createFileRoute } from '@tanstack/react-router';

import { machineRoute, migrateStep } from '@/server/machine';

// One step of moving a repository in from a Thaddeus server: prepare, open,
// evidence, finish, missing, upload, patches, verify, cutover, rollback or
// status. Every request is signed by a linked machine key. The steps of
// thaddeus 0.1.12-alpha and older, begin and put, answer 410 cli_too_old.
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
