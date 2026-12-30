import { REDACTED, SECRET_KEY_RE } from './redact-payload';

// the lookbehind pins one match start per word run, which keeps a long unbroken line linear
const URL_RE = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
// a name stops at the next separator, so each `?` retries over a bounded run
const QUERY_PARAM_RE = /([?&;])([^=&;#?\s]+)=([^&;#\s]*)/g;
const SECRET_PARAM_RE = /(^|[_-])(sig|signature|key|auth|sas|jwt|hmac|session|code)$/i;

function isSecretParam(name: string): boolean {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // an undecodable name is matched as written
  }
  return SECRET_KEY_RE.test(decoded) || SECRET_PARAM_RE.test(decoded);
}

// The URL parser splits userinfo from the host at the last `@` of the authority, so a raw `@` in a password stays inside it
function maskUrl(url: string): string {
  const schemeEnd = url.indexOf('://') + 3;
  const authorityEnd = url.slice(schemeEnd).search(/[/?#\\]/);
  const end = authorityEnd === -1 ? url.length : schemeEnd + authorityEnd;
  const at = url.slice(schemeEnd, end).lastIndexOf('@');
  const head = at === -1 ? url.slice(0, end) : `${url.slice(0, schemeEnd)}${REDACTED}${url.slice(schemeEnd + at, end)}`;
  const tail = url
    .slice(end)
    .replace(QUERY_PARAM_RE, (match, sep: string, name: string) =>
      isSecretParam(name) ? `${sep}${name}=${REDACTED}` : match,
    );
  return `${head}${tail}`;
}

/** Masks the whole userinfo and the secret-named query parameters of each URL in free text. */
export function redactUrlsInText(text: string): string {
  return text.replace(URL_RE, maskUrl);
}
