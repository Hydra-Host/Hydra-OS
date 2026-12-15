// The HTML reproduces React's server renderer byte for byte, and email-rendering.spec.ts pins it.
// The escapes, `<!-- -->` separators and blocked-URL text are deliberate: change them only with the snapshots.

export interface Markup {
  readonly trustedHtml: string;
}

type MarkupPart = string | Markup | readonly Markup[];

const LONE_SURROGATE = /\p{Cs}/gu;
const BLOCKED_SCRIPT_URL =
  "javascript:throw new Error('React has blocked a javascript: URL as a security precaution.')";
const SCRIPT_URL =
  // eslint-disable-next-line no-control-regex -- React's own javascript: URL pattern, kept verbatim
  /^[\u0000-\u001F ]*j[\r\n\t]*a[\r\n\t]*v[\r\n\t]*a[\r\n\t]*s[\r\n\t]*c[\r\n\t]*r[\r\n\t]*i[\r\n\t]*p[\r\n\t]*t[\r\n\t]*:/i;

// A lone surrogate cannot be encoded as UTF-8; the pinned output has U+FFFD in its place.
export function wellFormed(value: string): string {
  return value.replace(LONE_SURROGATE, '\u{FFFD}');
}

// Not the escapeHtml of @repo/utils: the pinned output spells an apostrophe `&#x27;` and replaces a lone surrogate.
function escapeHtml(value: string): string {
  return wellFormed(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function safeUrl(url: string): string {
  return SCRIPT_URL.test(url) ? BLOCKED_SCRIPT_URL : url;
}

function toHtml(part: MarkupPart): string {
  if (typeof part === 'string') return escapeHtml(part);
  return 'trustedHtml' in part ? part.trustedHtml : part.map((item) => item.trustedHtml).join('');
}

/** Tagged template: the literal is trusted markup, a string value is escaped, a `Markup` value is inserted as is. */
export function markup(literals: TemplateStringsArray, ...parts: readonly MarkupPart[]): Markup {
  return { trustedHtml: String.raw({ raw: literals }, ...parts.map(toHtml)) };
}

// Adjacent text nodes: empty ones vanish and `<!-- -->` separates the rest.
export function textNodes(...nodes: readonly string[]): Markup {
  return {
    trustedHtml: nodes
      .filter((node) => node !== '')
      .map(escapeHtml)
      .join('<!-- -->'),
  };
}
