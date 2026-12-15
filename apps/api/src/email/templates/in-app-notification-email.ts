import type { PluginNotificationAlertSeverity, PluginNotificationDetail } from '@hydrahost/plugin-sdk';
import { BRAND_NAME } from '../branding';
import { emailActions, emailFootnote, emailLayout, emailSection } from './email-layout';
import { markup, safeUrl, textNodes, wellFormed, type Markup } from './html';
import { headingBlock, linkText, stackBlocks, textBlock, type TextBlock } from './plain-text';

export interface InAppNotificationEmailProps {
  title: string;
  body: string;
  alertSeverity?: PluginNotificationAlertSeverity;
  organizationName?: string;
  details?: readonly PluginNotificationDetail[];
  linkUrl?: string;
  preferencesUrl?: string;
}

const ACCENT_BORDER_TOP: Record<PluginNotificationAlertSeverity, string> = {
  error: '3px solid #dc2626',
  warning: '3px solid #d97706',
};

const BODY_STYLE =
  'font-size:15px;line-height:24px;color:#374151;margin:0;white-space:pre-line;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0';
const DETAIL_BOX_STYLE =
  'background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;margin-top:16px;padding:10px 14px';
const DETAIL_ROW_STYLE =
  'font-size:13px;line-height:20px;margin:0;padding:4px 0;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0';
const DETAIL_DIVIDED_ROW_STYLE =
  'font-size:13px;line-height:20px;margin:0;padding:4px 0;border-top:1px solid #e5e7eb;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0';
const DETAIL_LABEL_STYLE = 'color:#6b7280;font-weight:500';
const DETAIL_VALUE_STYLE = 'color:#111827;font-weight:600;overflow-wrap:anywhere;word-break:break-word';
const FOOTER_LINK_STYLE = 'color:#4b5563;text-decoration-line:none;text-decoration:underline';

const FOOTER_LEAD = "You're receiving this notification email from ";
const PREFERENCES_LABEL = 'Manage notification preferences';
const RULE = '-'.repeat(40);

/** One part of the message in both of its forms, so that the HTML and the text hold the same parts in the same order. */
interface Section {
  html: Markup;
  text: TextBlock;
}

function detailRow({ label, value }: PluginNotificationDetail, index: number): Markup {
  return markup`<p style="${index > 0 ? DETAIL_DIVIDED_ROW_STYLE : DETAIL_ROW_STYLE}"><span style="${DETAIL_LABEL_STYLE}">${`${label}: `}</span><span style="${DETAIL_VALUE_STYLE}">${value}</span></p>`;
}

// The address a text reader sees is the one the HTML carries: blocked when it is a script, never a lone surrogate.
function textLink(label: string, url: string): string {
  return linkText(wellFormed(label), wellFormed(safeUrl(url)));
}

function detailSection(rows: readonly PluginNotificationDetail[]): Section {
  return {
    html: emailSection(DETAIL_BOX_STYLE, rows.map(detailRow)),
    text: stackBlocks(rows.map(({ label, value }) => textBlock(wellFormed(`${label}: `) + wellFormed(value)))),
  };
}

// The text names the link once: the copy-link line under the button is for a reader of the HTML only.
function actionSection(label: string, url: string): Section {
  return {
    html: emailActions([{ href: url, label, fallback: true }]),
    text: stackBlocks([textBlock(textLink(label, url), 1, 1)]),
  };
}

function footerSection(preferencesUrl: string | undefined): Section {
  const lead = `${FOOTER_LEAD}${wellFormed(BRAND_NAME)}.`;
  if (!preferencesUrl) return { html: textNodes(FOOTER_LEAD, BRAND_NAME, '.'), text: textBlock(lead) };
  return {
    html: markup`${textNodes(FOOTER_LEAD, BRAND_NAME, '.', ' ')}<a href="${safeUrl(preferencesUrl)}" style="${FOOTER_LINK_STYLE}" target="_blank">${PREFERENCES_LABEL}</a>.`,
    text: textBlock(`${lead} ${textLink(PREFERENCES_LABEL, preferencesUrl)}.`),
  };
}

export function inAppNotificationEmail({
  title,
  body,
  alertSeverity,
  organizationName,
  details,
  linkUrl,
  preferencesUrl,
}: InAppNotificationEmailProps): { html: string; text: string } {
  const brandLabel = organizationName ? `${BRAND_NAME} · ${organizationName}` : BRAND_NAME;
  const rows = details ?? [];
  const sections: readonly Section[] = [
    { html: markup`<p style="${BODY_STYLE}">${body}</p>`, text: textBlock(wellFormed(body)) },
    ...(rows.length > 0 ? [detailSection(rows)] : []),
    ...(linkUrl ? [actionSection(`Open in ${BRAND_NAME}`, linkUrl)] : []),
  ];
  const footer = footerSection(preferencesUrl);

  const html = emailLayout({
    title,
    preview: body,
    brandLabel,
    borderTop: alertSeverity ? ACCENT_BORDER_TOP[alertSeverity] : undefined,
    content: sections.map((section) => section.html),
    footer: emailFootnote(footer.html),
  });

  const text = stackBlocks([
    textBlock(wellFormed(brandLabel)),
    headingBlock(wellFormed(title)),
    ...sections.map((section) => section.text),
    textBlock(RULE),
    footer.text,
  ]).text;

  return { html, text };
}
