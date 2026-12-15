import { BRAND_NAME } from '../branding';
import { emailActions, emailFollowUp, emailLayout, emailParagraph, emailSignOff } from './email-layout';

interface InvitationEmailProps {
  baseUrl: string;
  invitationId: string;
  email: string;
  inviterName: string;
  organizationName: string;
}

export function invitationEmail({
  baseUrl,
  invitationId,
  email,
  inviterName,
  organizationName,
}: InvitationEmailProps): string {
  const acceptUrl = `${baseUrl}/accept-invitation/${encodeURIComponent(invitationId)}?email=${encodeURIComponent(email)}`;

  return emailLayout({
    title: 'Join your team',
    preview: `${inviterName} has invited you to join ${organizationName} on ${BRAND_NAME}.`,
    brandLabel: `${BRAND_NAME} · ${organizationName}`,
    content: [
      emailParagraph(inviterName, ' has invited you to join ', organizationName, ' on ', BRAND_NAME, '.'),
      emailParagraph(
        'With ',
        BRAND_NAME,
        ', you can collaborate with your team to manage deployments, explore our inventory, and oversee your infrastructure efficiently.',
      ),
      emailActions([{ href: acceptUrl, label: 'Accept Invitation' }]),
      emailFollowUp(
        'New to ',
        BRAND_NAME,
        '? The link above lets you create your account with ',
        email,
        ' first. This invitation expires in 48 hours.',
      ),
    ],
    footer: emailSignOff(
      `If you have any questions about this invitation, please contact ${inviterName} or reach out to our support team.`,
    ),
  });
}
