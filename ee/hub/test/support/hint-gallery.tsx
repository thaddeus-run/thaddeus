import type { ReactNode } from 'react';

import { Hint } from '../../src/components/hint';

// A long machine label, which puts its "?" past the words' width.
export const LONG_NAME =
  'alice-workstation-in-the-berlin-office-third-floor-desk-12';

// A usage table's first rows with a hint, as test/hint.test.tsx renders
// them on the server and test/support/hint-view.tsx hydrates them: a named
// row whose cell holds the "?", then rows its words open over; then a wide
// table whose row has a long name. The page has no Tailwind, so each cell
// is placed `relative` and its text left inline, as the pages' classes do.
export function HintTable(): ReactNode {
  return (
    <>
      <ShortTable />
      <table style={{ width: '60rem', marginTop: '2rem' }}>
        <tbody>
          <tr>
            <td style={{ position: 'relative', padding: '0.5rem 0' }}>
              {LONG_NAME}
              <Hint
                name={LONG_NAME}
                text="What the CLI or an agent transferred with the key this member linked on this machine."
              />
            </td>
          </tr>
          {['five', 'six', 'seven', 'eight'].map((n) => (
            <tr key={n}>
              <td style={{ padding: '0.5rem 0' }}>{n}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function ShortTable(): ReactNode {
  return (
    <table style={{ width: '40rem', marginTop: '2rem' }}>
      <tbody>
        <tr>
          <th
            scope="row"
            style={{
              position: 'relative',
              padding: '0.5rem 0',
              textAlign: 'left',
            }}
          >
            Machine requests
            <Hint
              name="Machine requests"
              text="The CLI or an agent on a linked machine finding this organization."
            />
          </th>
        </tr>
        {['one', 'two', 'three', 'four'].map((n) => (
          <tr key={n}>
            <td style={{ padding: '0.5rem 0' }}>{n}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
