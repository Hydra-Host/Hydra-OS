import type { PluginNotificationAlertSeverity, PluginNotificationDetail } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { EMAIL_SENDER, type EmailMessage, type EmailSender } from './email-sender';
import { emailVerificationEmail } from './templates/email-verification-email';
import { existingAccountSignUpEmail } from './templates/existing-account-sign-up-email';
import { forgotPasswordEmail } from './templates/forgot-password-email';
import { inAppNotificationEmail } from './templates/in-app-notification-email';
import { invitationEmail } from './templates/invitation-email';
import { reservationInvitationEmail } from './templates/reservation-invitation-email';
import { signUpCodeEmail } from './templates/sign-up-code-email';

@Injectable()
export class EmailService implements OnApplicationBootstrap {
  protected readonly baseUrl: string;
  private readonly isLocal: boolean;
  private readonly localDelivery: boolean;

  constructor(
    private readonly configService: ConfigService,
    @Inject(EMAIL_SENDER) private readonly sender: EmailSender,
    @Logger(EmailService.name) private readonly logger: LoggerService,
  ) {
    this.isLocal = this.configService.get('IS_LOCAL') === 'true';
    this.localDelivery = this.configService.get('EMAIL_LOCAL_DELIVERY') === 'true';
    // Prefer WEB_BASE_URL (Vite SPA in local) over BASE_URL (API); prod leaves WEB unset.
    const apiBaseUrl = this.configService.get<string>('BASE_URL') ?? '';
    const webBaseUrl = this.configService.get<string>('WEB_BASE_URL')?.trim() ?? '';
    const linkBase = webBaseUrl || apiBaseUrl;
    this.baseUrl = linkBase.endsWith('/') ? linkBase.slice(0, -1) : linkBase;
  }

  onApplicationBootstrap(): void {
    if (this.sender.enabled && !this.baseUrl) {
      throw new Error('BASE_URL is required when an email transport is configured; set BASE_URL or leave it unset.');
    }

    if (!this.sender.enabled && !this.isLocal) {
      this.logger.warn('Email transport not configured; outbound email will be skipped.');
    }
  }

  private get skipLocalDelivery(): boolean {
    return this.isLocal && !this.localDelivery;
  }

  canDeliver(): boolean {
    return this.sender.enabled && !this.skipLocalDelivery;
  }

  private async sendEmail(options: EmailMessage) {
    const skipForLocal = this.skipLocalDelivery;
    if (skipForLocal || !this.sender.enabled) {
      const recipients = Array.isArray(options.to) ? options.to.join(', ') : options.to;
      const message = `Email not sent (${skipForLocal ? 'local' : 'email not configured'}): "${options.subject}" → ${recipients}`;
      if (skipForLocal) this.logger.log(message);
      else this.logger.warn(message);
      return;
    }

    const recipients = Array.isArray(options.to) ? options.to.join(', ') : options.to;
    this.logger.log(`Sending email "${options.subject}" → ${recipients}`);
    try {
      await this.sender.send(options);
    } catch (error) {
      this.logger.error(`Failed to send email: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async sendRaw(message: EmailMessage): Promise<void> {
    await this.sendEmail(message);
  }

  send = {
    organizationInvite: async ({
      email,
      invitationId,
      inviterName,
      organizationName,
    }: {
      email: string;
      invitationId: string;
      inviterName: string;
      organizationName: string;
    }) => {
      await this.sendEmail({
        to: email,
        subject: 'Join your team!',
        html: invitationEmail({
          baseUrl: this.baseUrl,
          invitationId,
          email,
          inviterName,
          organizationName,
        }),
      });
    },

    reservationInvite: async ({
      emails,
      reservationEndDate,
      from,
    }: {
      emails: string[];
      reservationEndDate: string;
      from: string;
    }) => {
      await this.sendEmail({
        to: emails,
        from,
        subject: 'You have been sent a device reservation!',
        html: reservationInvitationEmail({
          baseUrl: this.baseUrl,
          reservationEndDate,
        }),
      });
    },

    emailVerification: async ({
      code,
      email,
      expirationDate,
      firstName,
    }: {
      code: string;
      email: string;
      expirationDate: string;
      firstName: string;
    }) => {
      await this.sendEmail({
        to: email,
        subject: 'Email Verification',
        html: emailVerificationEmail({
          code,
          firstName,
          expirationDate,
        }),
      });
    },

    signUpCode: async ({ code, email, expirationDate }: { code: string; email: string; expirationDate: string }) => {
      await this.sendEmail({
        to: email,
        subject: 'Your sign-up code',
        html: signUpCodeEmail({ code, expirationDate }),
      });
    },

    passwordReset: async ({ email, firstName, url }: { email: string; firstName: string; url: string }) => {
      await this.sendEmail({
        to: email,
        subject: 'Reset your password',
        html: forgotPasswordEmail({
          firstName,
          url,
        }),
      });
    },

    existingAccountSignUp: async ({ email, firstName }: { email: string; firstName: string }) => {
      await this.sendEmail({
        to: email,
        subject: 'You already have an account',
        html: existingAccountSignUpEmail({ baseUrl: this.baseUrl, firstName }),
      });
    },

    inAppNotification: async ({
      email,
      title,
      body,
      alertSeverity,
      organizationName,
      details,
      href,
    }: {
      email: string;
      title: string;
      body: string;
      alertSeverity?: PluginNotificationAlertSeverity;
      organizationName?: string;
      details?: readonly PluginNotificationDetail[];
      href?: string;
    }) => {
      const linkUrl = href && this.baseUrl ? `${this.baseUrl}${href.startsWith('/') ? href : `/${href}`}` : undefined;
      const preferencesUrl = this.baseUrl ? `${this.baseUrl}/account/notifications` : undefined;
      const { html, text } = inAppNotificationEmail({
        title,
        body,
        alertSeverity,
        organizationName,
        details,
        linkUrl,
        preferencesUrl,
      });
      await this.sendEmail({
        to: email,
        subject: title,
        html,
        text,
      });
    },
  };
}
