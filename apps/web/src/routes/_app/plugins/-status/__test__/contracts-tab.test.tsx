// the contracts tab shows the holder of each contract, the reason and the candidates that do not hold it.
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ContractsTab } from '../contracts-tab';
import { rowOf, STATUS } from './status-fixture';

describe('ContractsTab', () => {
  it('shows the holder, the reason, the other candidates, where it runs and who defines it', () => {
    render(<ContractsTab bindings={STATUS.bindings} layers={STATUS.configLayers} />);

    const cells = within(rowOf('hydraos/geocoder/v1'))
      .getAllByRole('cell')
      .map((cell) => cell.textContent);
    expect(cells).toEqual([
      'hydraos/geocoder/v1defined by hydraos · runs on hub',
      'geocoder-a',
      'bind (operator file)',
      'geocoder-c',
    ]);
  });

  it('shows a contract that no plugin holds', () => {
    render(<ContractsTab bindings={STATUS.bindings} layers={STATUS.configLayers} />);

    const unbound = within(rowOf('hydraos/mail/v1'));
    expect(unbound.getByText('(none)')).toBeInTheDocument();
    expect(unbound.getByText('no candidate')).toBeInTheDocument();
  });

  it('says so when no plugin provides a contract', () => {
    render(<ContractsTab bindings={[]} layers={STATUS.configLayers} />);

    expect(screen.getByText('No plugin provides a contract.')).toBeInTheDocument();
  });
});
