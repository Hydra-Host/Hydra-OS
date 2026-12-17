import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { FullPageLoader } from '../full-page-loader';

describe('FullPageLoader', () => {
  it('announces its label as a status with a spinner', () => {
    render(<FullPageLoader label="Checking secure session" />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Checking secure session');
    expect(status.querySelector('svg')).toHaveClass('animate-spin');
  });
});
