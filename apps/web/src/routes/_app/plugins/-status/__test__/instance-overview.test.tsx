// the instance overview shows the cross-plugin facts of the status document from plain props.
import { attentionItems } from '@repo/api-client';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { InstanceOverview } from '../instance-overview';
import { STATUS } from './status-fixture';

function renderOverview() {
  const onOpenPlugin = vi.fn();
  render(<InstanceOverview status={STATUS} attention={attentionItems(STATUS)} onOpenPlugin={onOpenPlugin} />);
  return onOpenPlugin;
}

describe('InstanceOverview', () => {
  it('shows the summary tiles, the config layers and the attention list', () => {
    renderOverview();

    expect(screen.getByText('Plugin SDK').parentElement).toHaveTextContent('1.7.0');
    expect(screen.getByText('1. @hydrahost/preset-recommended@1.7.0')).toBeInTheDocument();
    expect(screen.getByText('geocoder-b is off: not configured: token.')).toBeInTheDocument();
  });

  it('shows the contracts first and the grants in a second tab', async () => {
    renderOverview();

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Contracts', 'Grants']);
    expect(screen.getByText('hydraos/mail/v1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Grants' }));

    expect(await screen.findByRole('cell', { name: 'geocoder-a' })).toBeInTheDocument();
  });

  it('opens the plugin of an attention item', () => {
    const onOpenPlugin = renderOverview();

    fireEvent.click(screen.getByRole('button', { name: 'Open geocoder-b' }));

    expect(onOpenPlugin).toHaveBeenCalledWith('geocoder-b');
  });
});
