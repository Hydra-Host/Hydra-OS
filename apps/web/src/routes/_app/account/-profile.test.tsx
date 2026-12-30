// Proves: the profile page sends only the changed name, checks refused characters against the stored name columns, and skips an empty save.
// Setup: the route module with a stubbed router, session and ts-rest client; the form components are the real ones.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useSession, mutateAsync, toastInfo } = vi.hoisted(() => ({
  useSession: vi.fn(),
  mutateAsync: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({ options }),
}));

vi.mock('@repo/auth/client', () => ({
  useSession: () => useSession(),
}));

vi.mock('sonner', () => ({
  toast: { info: toastInfo, success: vi.fn(), error: vi.fn() },
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    useQueryClient: () => ({ invalidateQueries: vi.fn() }),
    updateUserProfile: { useMutation: () => ({ mutateAsync, isPending: false }) },
    setDefaultOrganization: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    listOrganizations: { useQuery: () => ({ data: undefined }) },
  },
}));

import { Route } from './profile';

const ProfilePage = Route.options.component;
if (!ProfilePage) throw new Error('the profile route has no component');

const signInAs = (user: Record<string, string>) =>
  useSession.mockReturnValue({ data: { user: { id: 'u1', email: 'ada@example.com', ...user } }, refetch: vi.fn() });

const field = (label: string) => screen.getByLabelText(label);
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

describe('profile page', () => {
  beforeEach(() => {
    mutateAsync.mockReset().mockResolvedValue({ status: 200 });
    toastInfo.mockReset();
  });

  it('says there is nothing to save and sends no request for an unchanged form', async () => {
    signInAs({ name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace' });
    render(<ProfilePage />);

    save();

    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith('No changes to save'));
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it('saves the other name when a stored name holds a refused character', async () => {
    signInAs({ name: 'Ada Lovelace', firstName: 'Ada\u202E', lastName: 'Lovelace' });
    render(<ProfilePage />);

    fireEvent.change(field('Last Name'), { target: { value: 'Byron' } });
    save();

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ body: { lastName: 'Byron' } }));
    expect(screen.queryByText(/contains characters that are not allowed/)).toBeNull();
  });

  it('fills empty name columns from the display name', async () => {
    signInAs({ name: 'Ada Lovelace' });
    render(<ProfilePage />);

    save();

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ body: { firstName: 'Ada', lastName: 'Lovelace' } }));
  });

  it('refuses a refused character in a display-name fallback when the columns are empty', async () => {
    signInAs({ name: 'Ada\u202E Lovelace' });
    render(<ProfilePage />);

    save();

    expect(await screen.findByText('First name contains characters that are not allowed: U+202E')).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();
  });
});
