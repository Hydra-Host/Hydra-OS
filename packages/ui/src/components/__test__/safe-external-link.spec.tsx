import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { SafeExternalLink } from '../safe-external-link';

describe('SafeExternalLink', () => {
  it.each(['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<script>alert(1)</script>', '//evil.example'])(
    'renders %s as text with no link',
    (href) => {
      const { container } = render(<SafeExternalLink href={href}>Slack</SafeExternalLink>);
      expect(container.querySelector('a')).toBeNull();
      expect(screen.getByText('Slack')).toBeInTheDocument();
    },
  );

  it('opens an https url in a new tab', () => {
    render(<SafeExternalLink href="https://x.example">Slack</SafeExternalLink>);
    const link = screen.getByRole('link', { name: 'Slack' });
    expect(link).toHaveAttribute('href', 'https://x.example');
    expect(link).toHaveAttribute('target', '_blank');
  });
});
