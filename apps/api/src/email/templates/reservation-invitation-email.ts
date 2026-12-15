import { BRAND_NAME } from '../branding';
import { emailActions, emailLayout, emailParagraph, emailSignOff } from './email-layout';

interface ReservationInvitationEmailProps {
  baseUrl: string;
  reservationEndDate: string;
}

export function reservationInvitationEmail({ baseUrl, reservationEndDate }: ReservationInvitationEmailProps): string {
  return emailLayout({
    title: 'Accept your reservation',
    preview: `You have been sent a device reservation on ${BRAND_NAME}.`,
    content: [
      emailParagraph('You have been sent a device reservation on ', BRAND_NAME, '.'),
      emailParagraph('This reservation invitation is valid until ', reservationEndDate, '.'),
      emailActions([{ href: `${baseUrl}/deployments`, label: 'Accept Reservation' }]),
    ],
    footer: emailSignOff('If you have any questions about this reservation, please reach out to our support team.'),
  });
}
