// the grants tab shows the granted items of each plugin, the layer that grants them and the missing items.
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { GrantsTab } from '../grants-tab';
import { rowOf, STATUS } from './status-fixture';

describe('GrantsTab', () => {
  it('shows the granted items, the layer that grants them and the items that no layer grants', () => {
    render(<GrantsTab grants={STATUS.grants} layers={STATUS.configLayers} />);

    const cells = within(rowOf('csp:https://geo.example'))
      .getAllByRole('cell')
      .map((cell) => cell.textContent);
    expect(cells).toEqual(['geocoder-a', 'csp:https://geo.example', '@hydrahost/preset-recommended', 'db:full']);
  });

  it('says so when no enabled plugin declares a capability', () => {
    render(<GrantsTab grants={[]} layers={STATUS.configLayers} />);

    expect(screen.getByText('No enabled plugin declares a capability.')).toBeInTheDocument();
  });
});
