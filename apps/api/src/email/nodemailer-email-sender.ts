import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, type Transporter } from 'nodemailer';
import { EMAIL_SEND_TIMEOUT_MS, PermanentEmailSendError, type EmailMessage, type EmailSender } from './email-sender';

function smtpResponseCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('responseCode' in error)) return undefined;
  const { responseCode } = error;
  return typeof responseCode === 'number' && Number.isInteger(responseCode) ? responseCode : undefined;
}

function isPermanentSmtpFailure(error: unknown): boolean {
  const responseCode = smtpResponseCode(error);
  return responseCode !== undefined && responseCode >= 500 && responseCode <= 599;
}

@Injectable()
export class NodemailerEmailSender implements EmailSender {
  readonly enabled: boolean;
  private readonly fromAddress: string;
  private readonly transporter?: Transporter;

  constructor(private readonly configService: ConfigService) {
    const host = this.configService.get<string>('SMTP_HOST');
    const port = parseInt(this.configService.get<string>('SMTP_PORT') ?? '587', 10);
    const secure = this.configService.get('SMTP_SECURE') === 'true';
    const user = this.configService.get<string>('SMTP_USER');
    const pass = this.configService.get<string>('SMTP_PASS');
    this.fromAddress = this.configService.get<string>('EMAIL_FROM') ?? '';
    this.enabled = Boolean(host && this.fromAddress);

    if (this.enabled) {
      this.transporter = createTransport({
        host,
        port,
        secure,
        connectionTimeout: EMAIL_SEND_TIMEOUT_MS,
        greetingTimeout: EMAIL_SEND_TIMEOUT_MS,
        socketTimeout: EMAIL_SEND_TIMEOUT_MS,
        ...(user && pass ? { auth: { user, pass } } : {}),
      });
    }
  }

  async send(message: EmailMessage): Promise<void> {
    if (!this.transporter) return;
    try {
      await this.transporter.sendMail({
        from: message.from || this.fromAddress,
        to: message.to,
        subject: message.subject,
        html: message.html,
        ...(message.text ? { text: message.text } : {}),
      });
    } catch (error) {
      if (!isPermanentSmtpFailure(error)) throw error;
      const detail = error instanceof Error && error.message ? error.message : 'rejected';
      throw new PermanentEmailSendError(detail);
    }
  }
}
