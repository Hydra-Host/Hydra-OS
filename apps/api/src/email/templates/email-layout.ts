import { BRAND_NAME } from '../branding';
import { markup, safeUrl, textNodes, type Markup } from './html';

const DOCTYPE =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">';
const NEUTRAL_BORDER_TOP = '1px solid #e5e7eb';

const PREVIEW_MAX_LENGTH = 150;
// Invisible padding after a short preview, so that mail clients do not continue it with the body text.
const PREVIEW_FILLER = '\u{A0}\u{200C}\u{200B}\u{200D}\u{200E}\u{200F}\u{FEFF}';

const BODY_STYLE =
  'background-color:#f6f7f9;color:#111827;font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;margin:0;padding:32px 16px';
const CONTAINER_STYLE =
  'max-width:560px;margin:0 auto;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:28px 32px';
const HEADER_STYLE =
  'font-size:12px;line-height:16px;font-weight:600;color:#6b7280;letter-spacing:0.02em;margin:0 0 16px;margin-top:0;margin-right:0;margin-bottom:16px;margin-left:0';
const HEADING_STYLE = 'font-size:19px;line-height:26px;font-weight:600;color:#111827;margin:0 0 12px';
const PARAGRAPH_STYLE =
  'font-size:15px;line-height:24px;color:#374151;margin:0 0 12px;margin-top:0;margin-right:0;margin-bottom:12px;margin-left:0';
const FOLLOW_UP_STYLE =
  'font-size:15px;line-height:24px;color:#374151;margin:16px 0 0;margin-top:16px;margin-right:0;margin-bottom:0;margin-left:0';
const CODE_STYLE =
  'font-size:28px;line-height:36px;color:#5A4CFF;margin:4px 0 16px;font-weight:600;text-align:center;letter-spacing:0.12em;padding:16px;background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;margin-top:4px;margin-right:0;margin-bottom:16px;margin-left:0';
const BUTTON_STYLE =
  'color:#ffffff;text-decoration-line:none;background-color:#5A4CFF;padding:10px 18px;border-radius:6px;font-weight:600;font-size:14px;line-height:20px;display:inline-block;text-decoration:none';
const FALLBACK_STYLE =
  'font-size:12px;line-height:18px;color:#6b7280;margin:12px 0 0;word-break:break-all;margin-top:12px;margin-right:0;margin-bottom:0;margin-left:0';
const FALLBACK_LINK_STYLE = 'color:#6b7280;text-decoration-line:none;text-decoration:underline';
const HR_STYLE = 'width:100%;border:none;border-top:1px solid #eaeaea;border-color:#e5e7eb;margin:24px 0 16px';
const FOOTNOTE_STYLE =
  'font-size:12px;line-height:18px;color:#6b7280;margin:0;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0';
const SIGN_OFF_STYLE =
  'font-size:12px;line-height:18px;color:#6b7280;margin:8px 0 0;margin-top:8px;margin-right:0;margin-bottom:0;margin-left:0';

const NOTHING = markup``;
const STACKED_ACTION = markup` style="display:block;margin-top:8px"`;

export interface EmailActionLink {
  href: string;
  label: string;
  fallback?: boolean;
}

export interface EmailLayoutProps {
  title: string;
  preview?: string;
  brandLabel?: string;
  borderTop?: string;
  content: readonly Markup[];
  footer: Markup;
}

// `data-skip-in-text` marks what a text part leaves out. Nothing reads it: it stays as part of the pinned HTML.
function emailPreview(preview: string): Markup {
  const shown = preview.substring(0, PREVIEW_MAX_LENGTH);
  const filler =
    shown.length < PREVIEW_MAX_LENGTH
      ? markup`<div>${PREVIEW_FILLER.repeat(PREVIEW_MAX_LENGTH - shown.length)}</div>`
      : NOTHING;
  return markup`<div style="display:none;overflow:hidden;line-height:1px;opacity:0;max-height:0;max-width:0" data-skip-in-text="true">${shown}${filler}</div>`;
}

export function emailLayout({
  title,
  preview,
  brandLabel = BRAND_NAME,
  borderTop = NEUTRAL_BORDER_TOP,
  content,
  footer,
}: EmailLayoutProps): string {
  const head = markup`<head><meta content="text/html; charset=UTF-8" http-equiv="Content-Type"/><meta name="x-apple-disable-message-reformatting"/><title>${`${title} — ${BRAND_NAME}`}</title></head>`;
  const card = markup`<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" style="${CONTAINER_STYLE};border-top:${borderTop}"><tbody><tr style="width:100%"><td><p style="${HEADER_STYLE}">${brandLabel}</p><h1 style="${HEADING_STYLE}">${title}</h1>${content}<hr style="${HR_STYLE}"/>${footer}</td></tr></tbody></table>`;
  const page = markup`<table border="0" width="100%" cellPadding="0" cellSpacing="0" role="presentation" align="center"><tbody><tr><td style="${BODY_STYLE}">${card}</td></tr></tbody></table>`;
  // React's stream markers (`<!--$-->` and the like) are part of the pinned output.
  const document = markup`<html dir="ltr" lang="en">${head}<body style="background-color:#f6f7f9;margin:0;padding:0"><!--$--><!--html--><!--head-->${preview ? emailPreview(preview) : NOTHING}<!--body-->${page}<!--/$--></body></html>`;
  return `${DOCTYPE}${document.trustedHtml}`;
}

export function emailSection(style: string, children: readonly Markup[]): Markup {
  return markup`<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" style="${style}"><tbody><tr><td>${children}</td></tr></tbody></table>`;
}

export function emailParagraph(...nodes: readonly string[]): Markup {
  return markup`<p style="${PARAGRAPH_STYLE}">${textNodes(...nodes)}</p>`;
}

export function emailFollowUp(...nodes: readonly string[]): Markup {
  return markup`<p style="${FOLLOW_UP_STYLE}">${textNodes(...nodes)}</p>`;
}

export function emailCode(code: string): Markup {
  return markup`<p style="${CODE_STYLE}">${code}</p>`;
}

export function emailActions(actions: readonly EmailActionLink[]): Markup {
  const rows = actions.map(({ href, label, fallback }, index) => {
    const url = safeUrl(href);
    const copyLink = fallback
      ? markup`<p data-skip-in-text="true" style="${FALLBACK_STYLE}">${textNodes('Or copy this link:', ' ')}<a href="${url}" style="${FALLBACK_LINK_STYLE}" target="_blank">${href}</a></p>`
      : NOTHING;
    return markup`<div${index > 0 ? STACKED_ACTION : NOTHING}><a href="${url}" style="${BUTTON_STYLE}" target="_blank">${label}</a>${copyLink}</div>`;
  });
  return emailSection('margin-top:20px', rows);
}

export function emailFootnote(content: Markup): Markup {
  return markup`<p style="${FOOTNOTE_STYLE}">${content}</p>`;
}

export function emailSignOff(support: string): Markup {
  return markup`${emailFootnote(textNodes(support))}<p style="${SIGN_OFF_STYLE}">${`The ${BRAND_NAME} Team`}</p>`;
}
