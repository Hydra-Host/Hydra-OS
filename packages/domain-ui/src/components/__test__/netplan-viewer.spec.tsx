// @vitest-environment jsdom
// Proves the netplan toolbar wraps between its controls and never inside a button label.
import { NetplanPhaseSchema } from '@repo/api-client';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NetplanViewer } from '../netplan-viewer';

describe('NetplanViewer toolbar', () => {
  afterEach(cleanup);

  it('keeps each label on one line and moves whole controls to the next row', () => {
    render(
      <NetplanViewer
        phase={NetplanPhaseSchema.enum.live}
        yaml="network:"
        isLoading={false}
        onPhaseChange={vi.fn()}
        action={<button type="button">Save to Redis</button>}
      />,
    );
    const toolbar = screen.getByRole('button', { name: 'Save to Redis' }).parentElement;

    expect(toolbar?.className.split(' ')).toEqual(expect.arrayContaining(['flex-wrap', 'whitespace-nowrap']));
    expect(toolbar?.contains(screen.getByRole('button', { name: 'Copy YAML' }))).toBe(true);
  });

  it('gives the phase picker a fixed width, so it cannot squeeze the buttons', () => {
    render(
      <NetplanViewer phase={NetplanPhaseSchema.enum.deploy} yaml="network:" isLoading={false} onPhaseChange={vi.fn()} />,
    );

    expect(screen.getByRole('combobox', { name: 'Netplan phase' }).closest('.w-50')).not.toBeNull();
  });
});
