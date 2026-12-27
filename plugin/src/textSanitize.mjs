// Shared text redaction for user-visible summaries, reports, snapshots and evidence snippets.
// Secrets and local absolute paths are redacted across POSIX/Windows, home/tilde roots and
// file:// URIs (including spaces/Chinese in path segments). Ordinary URLs (without embedded
// credentials), model IDs, functional workspace IDs such as repo1::/work/alpha and CLI
// selectors stay intact; local paths embedded in free text after a repo:: prefix are redacted.

const SECRET_PATTERN =
  /\b(?:proxy-)?authorization\s*[:=]\s*(?:(?:bearer|basic|digest|negotiate|token)\s+)?[^\s,;]+|bearer\s+[a-z0-9._-]{10,}|sk-[a-z0-9_-]{12,}|ghp_[a-z0-9]{12,}|gho_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|cookie:\s*[^\n\r]+|(?:api[_-]?key|secret|access[_-]?token|password)\s*[:=]\s*[^\s,;]+/gi

const URL_PATTERN = /\b(?!file:\/\/)[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>]+/gi
const URL_CREDENTIAL_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#\s@]+)@/

const QUOTED_PATH_PATTERN = /(["'`])((?:file:\/\/|~\/|[A-Za-z]:[\\/]|\\\\|\/)[^"'`\n\r]*)\1/gi

const FILE_URI_PATTERN =
  /file:\/\/\/?(?:[^/\\\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+(?:\s+[^/\\\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+)*\/)*[^/\\\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+/gi

const WINDOWS_PATH_PATTERN =
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/](?:[^/\\\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+(?:\s+[^/\\\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+)*[\\/])*(?:[^/\\\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+(?:\s+[^/\\\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+)*\.[A-Za-z0-9]{1,10}|[^/\\\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+)/g

const POSIX_ROOT_PATH_PATTERN =
  /(?<![A-Za-z0-9._-])(?:~\/|\.{1,2}\/|\/(?:Users|home|tmp|var|private|opt|etc|root|mnt|Volumes|srv|usr|Library|Applications|System|dev|proc|sys|bin|sbin|boot|media|run)\/)(?:[^/\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+(?:\s+[^/\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+)*\/)*(?:[^/\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+(?:\s+[^/\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+)*\.[A-Za-z0-9]{1,10}|[^/\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+)/g

const GENERIC_ASCII_PATH_PATTERN = /(?<![A-Za-z0-9._-])(?<!::)\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/g

const UNC_PATH_PATTERN =
  /(?<![A-Za-z0-9._-])\\\\[^\\/\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+(?:\\[^\\/\s"'`<>|*?,;)\]，。；：、！？「」『』【】《》（）]+)+/g

/** Redact secrets and local paths while preserving line breaks and surrounding text. */
export function redactSensitiveText(raw) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  text = text.replace(SECRET_PATTERN, '[REDACTED]')

  // Mask ordinary URLs before path redaction so functional links stay readable; embedded
  // userinfo credentials are stripped from the preserved URL value.
  const urls = []
  text = text.replace(URL_PATTERN, (url) => {
    const token = `\u0000${urls.length}\u0000`
    urls.push(url.replace(URL_CREDENTIAL_PATTERN, '$1[REDACTED]@'))
    return token
  })

  text = text.replace(QUOTED_PATH_PATTERN, '$1[LOCAL_PATH]$1')
  text = text.replace(FILE_URI_PATTERN, '[LOCAL_PATH]')
  text = text.replace(WINDOWS_PATH_PATTERN, '[LOCAL_PATH]')
  text = text.replace(POSIX_ROOT_PATH_PATTERN, '[LOCAL_PATH]')
  text = text.replace(GENERIC_ASCII_PATH_PATTERN, '[LOCAL_PATH]')
  text = text.replace(UNC_PATH_PATTERN, '[LOCAL_PATH]')

  if (urls.length > 0) {
    text = text.replace(/\u0000(\d+)\u0000/g, (_match, index) => urls[Number(index)] ?? '')
  }
  return text
}

/** Multi-line record/model text redaction with optional length clipping. */
export function sanitizeText(raw, maxLen = 1600) {
  if (!raw) return ''
  const text = redactSensitiveText(raw)
  if (text.length > maxLen) return `${text.slice(0, maxLen)}…`
  return text
}

/** Single-line summary/snippet redaction: control chars collapse, optional backtick folding, clip. */
export function sanitizeSingleLine(raw, maxLen = 120, options = {}) {
  let text = redactSensitiveText(raw ?? '')
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ')
  if (options.backticks) text = text.replace(/`/g, "'")
  text = text.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}
