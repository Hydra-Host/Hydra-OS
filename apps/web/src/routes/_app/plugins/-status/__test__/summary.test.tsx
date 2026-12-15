// the summary shows the four tiles and the config layers lowest first, from plain props.
import { statusSummary } from '@repo/api-client';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SummaryTiles } from '../summary';
import { STATUS } from './status-fixture';

describe('SummaryTiles', () => {
  it('shows the plugin, attention, contract and SDK tiles', () => {
    render(<SummaryTiles summary={statusSummary(STATUS)} layers={STATUS.configLayers} />);

    expect(screen.getByText('Plugins').parentElement).toHaveTextContent('1 of 2enabled');
    expect(screen.getByText('Contracts').parentElement).toHaveTextContent('1 of 2bound');
    expect(screen.getByText('Plugin SDK').parentElement).toHaveTextContent('1.7.0');

    const attention = screen.getByText('Needs attention').parentElement;
    expect(attention).toHaveTextContent('4');
    expect(attention).toHaveTextContent('error');
    expect(attention).toHaveTextContent('+ 1 note');
  });

  it('lists the config layers lowest first with the kind of each', () => {
    render(<SummaryTiles summary={statusSummary(STATUS)} layers={STATUS.configLayers} />);

    const layers = screen.getAllByRole('listitem');
    expect(layers).toHaveLength(2);
    expect(within(layers[0]).getByText('1. @hydrahost/preset-recommended@1.7.0')).toBeInTheDocument();
    expect(within(layers[0]).getByText('base preset')).toBeInTheDocument();
    expect(within(layers[1]).getByText('2. /etc/hydraos/plugins.json')).toBeInTheDocument();
    expect(within(layers[1]).getByText('operator file')).toBeInTheDocument();
  });

  it('names a clean hub and an empty layer chain', () => {
    const clean = { ...STATUS, plugins: [], grants: [], bindings: [], notices: [], configLayers: [] };
    render(<SummaryTiles summary={statusSummary(clean)} layers={clean.configLayers} />);

    expect(screen.getByText('no error or warning')).toBeInTheDocument();
    expect(screen.getByText('(none)')).toBeInTheDocument();
  });
});
