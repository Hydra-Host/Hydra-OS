import { BRAND_NAME } from '../branding';
import { emailCode, emailLayout, emailParagraph, emailSignOff } from './email-layout';

interface EmailVerificationEmailProps {
  code: string;
  expirationDate: string;
  firstName: string;
}

export function emailVerificationEmail({ code, expirationDate, firstName }: EmailVerificationEmailProps): string {
  return emailLayout({
    title: 'Verify your email',
    preview: `Please verify your ${BRAND_NAME} account with this code.`,
    content: [
      emailParagraph('Hello ', firstName, ','),
      emailParagraph(
        'This email was recently used with ',
        BRAND_NAME,
        '. Please verify your account with the following two factor authentication code:',
      ),
      emailCode(code),
      emailParagraph(
        'This code will expire on ',
        expirationDate,
        ". If you didn't request this code, please ignore this email.",
      ),
      emailParagraph(
        'For security reasons, never share this code with anyone. The ',
        BRAND_NAME,
        ' team will never ask for your 2FA code.',
      ),
    ],
    footer: emailSignOff(
      "If you're having trouble logging in or have any questions, please don't hesitate to contact our support team.",
    ),
  });
}
