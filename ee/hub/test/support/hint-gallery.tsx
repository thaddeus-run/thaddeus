import type { ReactNode } from 'react';

import { Hint } from '../../src/components/hint';

// A usage table's first rows with a hint, as test/hint.test.tsx renders
// them on the server and test/support/hint-view.tsx hydrates them: a named
// row whose cell holds the "?", then rows its words open over. The page
// has no Tailwind, so the cell is placed `relative` inline, as the pages'
// `relative` class places it.
export function HintTable(): ReactNode {
  return (
    <table style={{ width: '40rem', marginTop: '2rem' }}>
      <tbody>
        <tr>
          <th scope="row" style={{ position: 'relative', padding: '0.5rem 0' }}>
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
