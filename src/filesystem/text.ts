/** Text helpers shared by `inMemoryFs` and the file tools; the grep helpers are exported for adapter authors. */

import { GREP_SCAN_CHARS } from '../index.ts'
import type { GrepHit } from './types.ts'

/**
 * Lines of a text for grep: split on `\n`, a trailing `\r` removed. Use it in a `FileSystem.grep`
 * implementation so line numbers match the file tools.
 */
export function splitLines(content: string): string[] {
  return content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

/**
 * Hits of one file for a `FileSystem.grep` implementation: lines split like the file tools, only
 * the first {@link GREP_SCAN_CHARS} characters of a line matched, at most `limit` hits (the file
 * is read once by the caller; this is a single pass). `re` must be stateless ({@link statelessPattern}).
 */
export function grepContent(path: string, content: string, re: RegExp, limit: number): GrepHit[] {
  const hits: GrepHit[] = []
  if (limit <= 0) return hits
  const lines = splitLines(content)
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] as string
    if (!re.test(text.length > GREP_SCAN_CHARS ? text.slice(0, GREP_SCAN_CHARS) : text)) continue
    hits.push({ path, line: i + 1, text })
    if (hits.length >= limit) break
  }
  return hits
}

export {
  GREP_MAX_PATTERN,
  GREP_PATTERN_RULE,
  GREP_SCAN_CHARS,
  isLiteralPattern,
  statelessPattern,
  trimLinePattern,
  unsafePatternReason,
} from '../index.ts'
