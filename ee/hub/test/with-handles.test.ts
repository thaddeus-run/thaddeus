import { expect, test } from 'bun:test';

import { withHandles } from '../src/server/orgs';

// withHandles rewrites refusal messages from a tenant object before a person
// reads them. These cases need no hub: the function only edits text.

const id = 'org-0123456789abcdef0123456789abcdef0123';
const foreign = 'org-fedcba9876543210fedcba9876543210fedc';

test('a tenant ID becomes its handle, and an unknown one becomes "another organization"', () => {
  expect(
    withHandles(`the credential is for ${foreign}, not ${id}`, [
      { id, handle: 'acme' },
    ])
  ).toBe('the credential is for another organization, not acme');
});

test('the ID of a renamed organization made before tenant IDs is left alone', () => {
  // Such an ID is a handle the organization used to have, and it can be a
  // short word that also occurs inside a DID or as an English word.
  const message = 'did:key:z6MkAxBq holds nothing in key';
  expect(withHandles(message, [{ id: 'key', handle: 'keyring' }])).toBe(
    message
  );
  const words = 'did:key:z6Mk holds nothing in in';
  expect(withHandles(words, [{ id: 'in', handle: 'inco' }])).toBe(words);
});
