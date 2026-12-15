import { emailActions, emailLayout, emailParagraph, emailSignOff } from './email-layout';

interface ForgotPasswordEmailProps {
  firstName: string;
  url: string;
}

export function forgotPasswordEmail({ url, firstName }: ForgotPasswordEmailProps): string {
  return emailLayout({
    title: 'Reset your password',
    preview: 'A request was recently made to reset your password.',
    content: [
      emailParagraph('Hello ', firstName),
      emailParagraph(
        'A request was recently made to reset your password. Please click the following link to reset your password:',
      ),
      emailActions([{ href: url, label: 'Reset password', fallback: true }]),
    ],
    footer: emailSignOff(
      'If you’re having trouble logging in or have any questions, please don’t hesitate to contact our support team.',
    ),
  });
}
