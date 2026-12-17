import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { EntityNotFoundCard } from '../entity-not-found-card';

describe('EntityNotFoundCard', () => {
  afterEach(cleanup);

  it('names the entity and its id', () => {
    render(<EntityNotFoundCard entity="region" id="r-1" />);

    expect(screen.getByText('The region with ID r-1 could not be found.')).toBeInTheDocument();
  });
});
