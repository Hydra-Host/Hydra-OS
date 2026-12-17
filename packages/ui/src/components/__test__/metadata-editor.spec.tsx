import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import {
  type MetadataField,
  MetadataEditor,
  MetadataList,
  metadataChanges,
  metadataFields,
  metadataFrom,
  metadataProblem,
} from '../metadata-editor';

function Editor({ initial = [] }: { initial?: MetadataField[] }) {
  const [fields, setFields] = useState(initial);
  return <MetadataEditor id="contract-metadata" label="Metadata" fields={fields} onChange={setFields} />;
}

describe('MetadataEditor', () => {
  it('starts empty and adds a row per Add field', () => {
    render(<Editor />);
    expect(screen.getByText('No metadata has been added.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add field/ }));
    expect(screen.queryByText('No metadata has been added.')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Metadata key 1' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Metadata value 1' })).toBeInTheDocument();
  });

  it('edits and removes a row', () => {
    render(<Editor initial={[{ key: 'region', value: 'eu' }]} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Metadata value 1' }), { target: { value: 'us' } });
    expect(screen.getByRole('textbox', { name: 'Metadata value 1' })).toHaveValue('us');
    fireEvent.click(screen.getByRole('button', { name: 'Remove metadata field 1' }));
    expect(screen.getByText('No metadata has been added.')).toBeInTheDocument();
  });

  it('is a labelled group', () => {
    render(<Editor />);
    expect(screen.getByRole('group', { name: 'Metadata' })).toBeInTheDocument();
  });
});

describe('MetadataList', () => {
  it('lists the keys not handled elsewhere', () => {
    render(<MetadataList metadata={{ region: 'eu', margin: '10' }} handled={['margin']} />);
    expect(screen.getByText('region:')).toBeInTheDocument();
    expect(screen.queryByText('margin:')).toBeNull();
  });

  it('renders nothing for no metadata unless asked for the empty line', () => {
    const { container, rerender } = render(<MetadataList metadata={{}} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<MetadataList metadata={{}} empty />);
    expect(screen.getByText('No metadata has been added.')).toBeInTheDocument();
  });
});

describe('metadata helpers', () => {
  it('converts between metadata and fields, trimming keys and dropping blank rows', () => {
    expect(metadataFields({ region: 'eu' })).toEqual([{ key: 'region', value: 'eu' }]);
    expect(
      metadataFrom([
        { key: ' region ', value: 'eu' },
        { key: ' ', value: '' },
      ]),
    ).toEqual({ region: 'eu' });
  });

  it('sends only changed keys and an empty value for removed ones', () => {
    expect(metadataChanges({ region: 'eu', tier: 'gold', owner: 'ops' }, { region: 'us', owner: 'ops' })).toEqual({
      tier: '',
      region: 'us',
    });
  });

  it('reports a taken key, then a repeated key, then the validator message', () => {
    const fields = [
      { key: 'margin', value: '1' },
      { key: 'region', value: 'eu' },
      { key: 'region', value: 'us' },
    ];
    const validate = () => 'Too many keys.';
    expect(metadataProblem(fields, ['margin'], validate)).toBe('The metadata key "margin" is already in use.');
    expect(metadataProblem(fields, [], validate)).toBe('The metadata key "region" is used twice.');
    expect(metadataProblem([{ key: 'region', value: 'eu' }], [], validate)).toBe('Too many keys.');
    expect(metadataProblem([{ key: 'region', value: 'eu' }])).toBeNull();
  });

  it('reports a value typed without a key', () => {
    expect(metadataProblem([{ key: ' ', value: 'eu' }])).toBe('Enter a key for every metadata field.');
  });
});
