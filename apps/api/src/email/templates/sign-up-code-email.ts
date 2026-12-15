import { BRAND_NAME } from '../branding';
import { emailCode, emailLayout, emailParagraph, emailSignOff } from './email-layout';

interface SignUpCodeEmailProps {
  code: string;
  expirationDate: string;
}

export function signUpCodeEmail({ code, expirationDate }: SignUpCodeEmailProps): string {
  return emailLayout({
    title: 'Your sign-up code',
    preview: `Use this code to finish creating your ${BRAND_NAME} account.`,
    content: [
      emailParagraph('Hello,'),
      emailParagraph('Use this code to finish creating your ', BRAND_NAME, ' account:'),
      emailCode(code),
      emailParagraph(
        'This code will expire on ',
        expirationDate,
        ". If you didn't request this code, please ignore this email.",
      ),
      emailParagraph(
        'For security reasons, never share this code with anyone. The ',
        BRAND_NAME,
        ' team will never ask you for it.',
      ),
    ],
    footer: emailSignOff(
      "If you're having trouble logging in or have any questions, please don't hesitate to contact our support team.",
    ),
  });
}
