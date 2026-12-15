import { BRAND_NAME } from '../branding';
import { emailActions, emailLayout, emailParagraph, emailSignOff } from './email-layout';

interface ExistingAccountSignUpEmailProps {
  baseUrl: string;
  firstName: string;
}

export function existingAccountSignUpEmail({ baseUrl, firstName }: ExistingAccountSignUpEmailProps): string {
  return emailLayout({
    title: 'You already have an account',
    preview: `Someone tried to create a ${BRAND_NAME} account with this email address.`,
    content: [
      emailParagraph('Hello ', firstName),
      emailParagraph(
        'Someone just tried to create a ',
        BRAND_NAME,
        ' account with this email address. You already have one, so no new account was created and your account has not changed.',
      ),
      emailActions([
        { href: `${baseUrl}/auth/login`, label: 'Sign in' },
        { href: `${baseUrl}/auth/forgot-password`, label: 'Reset password' },
      ]),
    ],
    footer: emailSignOff('If this wasn’t you, you can ignore this email.'),
  });
}
