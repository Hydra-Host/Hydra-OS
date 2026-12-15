// an operator writing a credential must be able to check what they typed, or a typo is saved unnoticed
import { fireEvent, render, screen } from '@testing-library/react';
import { useForm } from 'react-hook-form';
import { describe, expect, it } from 'vitest';
import { FormInput } from '../form-input';
import { FormPasswordInput } from '../form-password-input';

function SecretForm({ revealable }: { revealable?: boolean }) {
  const { control } = useForm({ defaultValues: { pass: '' } });
  return <FormInput control={control} name="pass" label="Password" type="password" revealable={revealable} />;
}

function LoginForm() {
  const { control } = useForm({ defaultValues: { pass: '' } });
  return <FormPasswordInput control={control} name="pass" label="Password" />;
}

describe('FormInput revealable', () => {
  it('masks the value until the operator reveals it, and masks it again when hidden', () => {
    render(<SecretForm revealable />);
    const input = screen.getByLabelText('Password');
    fireEvent.change(input, { target: { value: 'hunter2!' } });

    expect(input).toHaveAttribute('type', 'password');

    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(input).toHaveAttribute('type', 'text');
    expect(input).toHaveValue('hunter2!');

    fireEvent.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveValue('hunter2!');
  });

  it('announces whether the value is revealed', () => {
    render(<SecretForm revealable />);

    expect(screen.getByRole('button', { name: 'Show password' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute('aria-pressed', 'true');
  });

  it.each([
    ['FormInput revealable', () => <SecretForm revealable />],
    ['FormPasswordInput', LoginForm],
  ])('keeps the %s toggle in the tab order so keyboard-only operators can reveal', (_, Form) => {
    render(<Form />);

    expect(screen.getByRole('button', { name: 'Show password' }).tabIndex).toBe(0);
  });

  it('does not submit the form when toggled', () => {
    let submitted = false;
    render(
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitted = true;
        }}
      >
        <SecretForm revealable />
      </form>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));

    expect(submitted).toBe(false);
  });

  it('renders no toggle on a password field that did not opt in', () => {
    render(<SecretForm />);

    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
