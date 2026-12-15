export const EMAIL_SEND_TIMEOUT_MS = 15_000;

export interface EmailMessage {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  from?: string;
}

export class PermanentEmailSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentEmailSendError';
  }
}

export interface EmailSender {
  readonly enabled: boolean;
  send(message: EmailMessage): Promise<void>;
}
