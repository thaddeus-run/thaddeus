import { createFileRoute } from '@tanstack/react-router';

import { deliveryCall } from '@/server/delivery';

const handle = ({
  params,
  request,
}: {
  params: { version: string };
  request: Request;
}) => deliveryCall(params.version, 'objects', request);

// Scoped selective-delivery object slice endpoint (THA-119 / THA-121).
export const Route = createFileRoute('/api/trusted/delivery/$version/objects')({
  server: {
    handlers: {
      POST: handle,
      GET: handle,
      PUT: handle,
      DELETE: handle,
      PATCH: handle,
    },
  },
});
