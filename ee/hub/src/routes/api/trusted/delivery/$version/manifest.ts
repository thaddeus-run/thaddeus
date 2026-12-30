import { createFileRoute } from '@tanstack/react-router';

import { deliveryCall } from '@/server/delivery';

const handle = ({
  params,
  request,
}: {
  params: { version: string };
  request: Request;
}) => deliveryCall(params.version, 'manifest', request);

// Scoped selective-delivery manifest endpoint (THA-119 / THA-121).
export const Route = createFileRoute('/api/trusted/delivery/$version/manifest')(
  {
    server: {
      handlers: {
        POST: handle,
        GET: handle,
        PUT: handle,
        DELETE: handle,
        PATCH: handle,
      },
    },
  }
);
