// A refused live OS read shows a permission message; any other failed read keeps the load failure copy.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LiveOsCard, ZONE_LIVE_OS_COPY } from '../live-os-card';

describe('LiveOsCard', () => {
  afterEach(cleanup);

  it.each([
    [403, 'Permission denied'],
    [500, 'Failed to load the live OS setting. Try refreshing the page.'],
  ])('on a %i read shows "%s"', (status, text) => {
    render(<LiveOsCard {...ZONE_LIVE_OS_COPY} setting={null} isPending={false} error={{ status }} onSave={vi.fn()} />);

    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save Live OS' })).toBeNull();
  });
});
