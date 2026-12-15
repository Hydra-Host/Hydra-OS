// @vitest-environment jsdom
import type { OrganizationContactOption } from '@repo/api-client';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ZoneCreateContactCard } from '../zone-create-contact-card';
import { blankZoneCreateContact, type ZoneCreateContactFormValue } from '../zone-create-contact-form';

const JO: OrganizationContactOption = {
  id: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
  name: 'Jo',
  title: 'Ops',
  email: 'jo@acme.test',
  phone: '+12125551234',
};
const NO_TITLE: OrganizationContactOption = {
  ...JO,
  id: '4f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e80',
  name: 'Kim',
  title: null,
};
const NO_PHONE: OrganizationContactOption = {
  ...JO,
  id: '5f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e81',
  name: 'Lee',
  phone: null,
};

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => cleanup());

function Harness({
  options,
  selectedId,
  listedOptions,
  contactsError = false,
  canRemove = false,
  contactSearchValue,
  contactsFetching = false,
  contactsDebouncing = false,
}: {
  options: OrganizationContactOption[];
  selectedId?: string;
  listedOptions?: OrganizationContactOption[];
  contactsError?: boolean;
  canRemove?: boolean;
  contactSearchValue?: string;
  contactsFetching?: boolean;
  contactsDebouncing?: boolean;
}) {
  const form = useForm<{ contacts: ZoneCreateContactFormValue[] }>({
    defaultValues: {
      contacts: [{ ...blankZoneCreateContact('Main', true), source: 'existing', existingContactId: selectedId ?? '' }],
    },
  });
  return (
    <FormProvider {...form}>
      <ZoneCreateContactCard
        control={form.control as never}
        index={0}
        options={options}
        listedOptions={listedOptions}
        contactSearchValue={contactSearchValue}
        takenIds={[]}
        canRemove={canRemove}
        onRemove={() => {}}
        contactsLoading={false}
        contactsFetching={contactsFetching}
        contactsDebouncing={contactsDebouncing}
        contactsError={contactsError}
        organizationSelected
      />
    </FormProvider>
  );
}

function pick(optionName: string | RegExp) {
  const trigger = screen.getByRole('combobox', { name: 'Organization contact' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  const option = screen.getByRole('option', { name: optionName });
  fireEvent.pointerDown(option);
  fireEvent.pointerUp(option);
  fireEvent.click(option);
}

describe('ZoneCreateContactCard picker', () => {
  it('keeps the selected contact when it is clicked again', () => {
    render(<Harness options={[JO]} selectedId={JO.id} />);
    const trigger = screen.getByRole('combobox', { name: 'Organization contact' });
    expect(trigger).toHaveTextContent('Jo');
    pick(/Jo/);
    expect(trigger).toHaveTextContent('Jo');
  });

  it('labels the remove button for its contact row', () => {
    render(<Harness options={[JO]} canRemove />);
    expect(screen.getByRole('button', { name: 'Remove contact 1' })).toBeInTheDocument();
  });

  it('says no contacts found when a search misses on a non-empty directory', () => {
    render(<Harness options={[JO]} listedOptions={[]} contactSearchValue="zzz" />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Organization contact' }));
    expect(screen.getByText('No contacts found')).toBeInTheDocument();
  });

  it('says Loading… while a server-side search is debouncing or fetching, and does not treat that as a miss', () => {
    const { rerender } = render(
      <Harness options={[JO]} listedOptions={[]} contactSearchValue="zel" contactsDebouncing />,
    );
    fireEvent.click(screen.getByRole('combobox', { name: 'Organization contact' }));
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText('No contacts found')).toBeNull();

    rerender(<Harness options={[JO]} listedOptions={[]} contactSearchValue="zelda" contactsFetching />);
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText('No contacts found')).toBeNull();
  });

  it('says the organization has no contacts when the directory is empty', () => {
    render(<Harness options={[]} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Organization contact' }));
    expect(screen.getByText('No contacts in this organization')).toBeInTheDocument();
  });

  it('explains a load failure under the field and drops the select placeholder', () => {
    render(<Harness options={[]} contactsError />);
    const trigger = screen.getByRole('combobox', { name: 'Organization contact' });
    expect(trigger).toHaveTextContent('Could not load contacts');
    expect(trigger).not.toHaveTextContent('Select a contact');
    expect(screen.getByText('Could not load contacts. Please try again.')).toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.getAllByText('Could not load contacts')).toHaveLength(2);
    expect(screen.queryByText('No contacts in this organization')).toBeNull();
  });

  it('keeps showing Loading… ahead of the load-error empty state while a search is in flight', () => {
    render(<Harness options={[]} contactsError contactSearchValue="zel" contactsFetching />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Organization contact' }));
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText('No contacts in this organization')).toBeNull();
  });

  it('shows the known phone and describes the title override when only the title is missing', () => {
    render(<Harness options={[NO_TITLE]} selectedId={NO_TITLE.id} />);
    expect(screen.getByText('+12125551234')).toBeInTheDocument();
    expect(screen.getByText('This contact has no title. Add one for this zone.')).toBeInTheDocument();
    expect(screen.queryByText('This contact has no phone. Add one for this zone.')).toBeNull();
  });

  it('shows the known title and describes the phone override when only the phone is missing', () => {
    render(<Harness options={[NO_PHONE]} selectedId={NO_PHONE.id} />);
    expect(screen.getByText('Ops')).toBeInTheDocument();
    expect(screen.getByText('This contact has no phone. Add one for this zone.')).toBeInTheDocument();
  });

  it('keeps a selected contact listed when server-search results exclude it', () => {
    render(<Harness options={[JO, NO_TITLE]} selectedId={JO.id} listedOptions={[NO_TITLE]} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Organization contact' }));
    expect(screen.getByRole('option', { name: /Jo/ })).toBeInTheDocument();
  });

  it('dedupes a selected contact that is already in the listed results', () => {
    render(<Harness options={[JO]} selectedId={JO.id} listedOptions={[JO, JO]} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Organization contact' }));
    expect(screen.getAllByRole('option', { name: /Jo/ })).toHaveLength(1);
  });
});
