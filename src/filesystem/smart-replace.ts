/**
 * The smart replace cascade of `edit_file` (spec 08 §4): exact match → line-trimmed match →
 * whitespace-normalized match. Never guesses: more than one match without `replace_all` is an
 * error the model can read.
 *
 * @see docs/specs/08-filesystem-plugin.md#4-editing-rules-from-the-predecessor-harness-proven-in-production
 */

/**
 * Which level matched: the cascade levels, then the two last-resort fallbacks (the `old_string`
 * carried the `read_file` line-number prefixes / curly quotes where the file has straight ones).
 */
export type ReplaceStrategy =
  'exact' | 'line-trimmed' | 'whitespace-normalized' | 'line-prefix-stripped' | 'quote-normalized'

/**
 * Result of {@link smartReplace}. `error` is model-readable text without the `ERROR:` prefix.
 * `note` is a short remark for the model when the match was not exact.
 */
export type SmartReplaceResult =
  | { ok: true; content: string; count: number; strategy: ReplaceStrategy; note?: string }
  | { ok: false; error: string }

/** A match as a half-open range `[start, end)` of the original content. */
interface Range {
  start: number
  end: number
}

function exactRanges(content: string, needle: string): Range[] {
  const ranges: Range[] = []
  let from = 0
  for (;;) {
    const index = content.indexOf(needle, from)
    if (index === -1) return ranges
    ranges.push({ start: index, end: index + needle.length })
    from = index + needle.length
  }
}

/** Line starts and ends (end excludes the `\n`, and a trailing `\r`). */
function lineSpans(content: string): Range[] {
  const spans: Range[] = []
  let start = 0
  for (;;) {
    const newline = content.indexOf('\n', start)
    const end = newline === -1 ? content.length : newline
    spans.push({ start, end: end > start && content[end - 1] === '\r' ? end - 1 : end })
    if (newline === -1) return spans
    start = newline + 1
  }
}

/**
 * Windows of whole lines whose trimmed text equals the trimmed needle lines. The range ends before
 * the last line's trailing whitespace; it starts at the line start when the needle's first line is
 * indented (the replacement carries its own indentation), otherwise after the file's indentation.
 */
function lineTrimmedRanges(content: string, needle: string): Range[] {
  const wanted = needle.replace(/\r\n/g, '\n').split('\n')
  while (wanted.length > 0 && wanted[0]?.trim() === '') wanted.shift()
  while (wanted.length > 0 && wanted.at(-1)?.trim() === '') wanted.pop()
  if (wanted.length === 0) return []
  const trimmed = wanted.map((line) => line.trim())
  // a needle that carries its own indentation replaces whole lines (new_string brings its own)
  const indented = /^\s/.test(wanted[0] as string)
  const spans = lineSpans(content)
  const texts = spans.map((span) => content.slice(span.start, span.end).trim())
  const ranges: Range[] = []
  for (let i = 0; i + trimmed.length <= spans.length; ) {
    if (trimmed.every((line, j) => texts[i + j] === line)) {
      // keep trailing whitespace of the last line; keep the first line's indentation only
      // when the needle has none
      const first = spans[i] as Range
      const last = spans[i + trimmed.length - 1] as Range
      const firstText = content.slice(first.start, first.end)
      const lastText = content.slice(last.start, last.end)
      ranges.push({
        start: indented
          ? first.start
          : first.start + (firstText.length - firstText.trimStart().length),
        end: last.end - (lastText.length - lastText.trimEnd().length),
      })
      i += trimmed.length
    } else {
      i++
    }
  }
  return ranges
}

/** Matches after collapsing every whitespace run to one space (both sides trimmed). */
function whitespaceRanges(content: string, needle: string): Range[] {
  const target = needle.trim().replace(/\s+/g, ' ')
  if (target === '') return []
  // normalized text + for each normalized char the original range it stands for
  let normalized = ''
  const origin: Range[] = []
  for (let i = 0; i < content.length; ) {
    if (/\s/.test(content[i] as string)) {
      let j = i
      while (j < content.length && /\s/.test(content[j] as string)) j++
      normalized += ' '
      origin.push({ start: i, end: j })
      i = j
    } else {
      normalized += content[i]
      origin.push({ start: i, end: i + 1 })
      i++
    }
  }
  return exactRanges(normalized, target).map((range) => ({
    start: (origin[range.start] as Range).start,
    end: (origin[range.end - 1] as Range).end,
  }))
}

const LEVELS: Array<[ReplaceStrategy, (content: string, needle: string) => Range[]]> = [
  ['exact', exactRanges],
  ['line-trimmed', lineTrimmedRanges],
  ['whitespace-normalized', whitespaceRanges],
]

const leadingWs = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? ''

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b)
}

/** The indent unit (in spaces) of the space-only indentations given: their gcd, 2..8, else `fallback`. */
function spaceUnit(indents: string[], fallback: number): number {
  let unit = 0
  for (const indent of indents) if (/^ +$/.test(indent)) unit = gcd(unit, indent.length)
  return unit >= 2 && unit <= 8 ? unit : fallback
}

/**
 * Adapt the indentation style of `newString` to the matched file text after a tolerant match: the
 * file uses tabs but the model wrote spaces (or the reverse), so every line's leading whitespace is
 * converted (the model's indent unit, 2..4 spaces, becomes one tab; a tab becomes the file's space
 * unit). Indentation depth is never shifted: `newString` is taken as written otherwise. Returns
 * `newString` unchanged when the styles agree.
 */
export function reindent(oldString: string, matched: string, newString: string): string {
  const fileIndents = matched
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(leadingWs)
  const tabs = fileIndents.filter((w) => w.startsWith('\t')).length
  const spaces = fileIndents.filter((w) => w.startsWith(' ')).length
  if (tabs === spaces) return newString
  const newLines = newString.replace(/\r\n/g, '\n').split('\n')
  const modelIndents = [...oldString.replace(/\r\n/g, '\n').split('\n'), ...newLines]
    .filter((line) => line.trim() !== '')
    .map(leadingWs)
  const modelUnit = Math.min(spaceUnit(modelIndents, 4), 4)
  const fileUnit = spaceUnit(fileIndents, 4)
  return newLines
    .map((line) => {
      const ws = leadingWs(line)
      if (ws === '') return line
      const body = line.slice(ws.length)
      if (tabs > spaces && !ws.includes('\t')) {
        const count = Math.floor(ws.length / modelUnit)
        return '\t'.repeat(count) + ' '.repeat(ws.length - count * modelUnit) + body
      }
      if (spaces > tabs && ws.includes('\t')) return ws.replace(/\t/g, ' '.repeat(fileUnit)) + body
      return line
    })
    .join('\n')
}

function apply(
  content: string,
  ranges: Range[],
  replacement: string | ((range: Range) => string),
): string {
  let out = ''
  let at = 0
  for (const range of ranges) {
    out +=
      content.slice(at, range.start) +
      (typeof replacement === 'string' ? replacement : replacement(range))
    at = range.end
  }
  return out + content.slice(at)
}

/** Curly quotes as straight ones (same length, so match ranges carry over). */
const straightQuotes = (text: string): string =>
  text.replace(/[\u2018\u2019\u201A\u201B]/g, "'").replace(/[\u201C\u201D\u201E\u201F]/g, '"')

/** The `read_file` line prefixes: `   12\t` (eharness), `12\t` or `   12→`. */
const LINE_PREFIX = /^ *\d+(?:\t|→)/

/** `text` without read-output line prefixes, or `undefined` when its lines do not all carry one. */
function stripLinePrefixes(text: string): string | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const filled = lines.filter((line) => line.trim() !== '')
  if (filled.length === 0 || !filled.every((line) => LINE_PREFIX.test(line))) return undefined
  return lines.map((line) => line.replace(LINE_PREFIX, '')).join('\n')
}

const NOT_FOUND =
  'old_string was not found (compared exactly, per trimmed line and with whitespace collapsed); read the file again and copy the text exactly'

/** Run the cascade; `undefined` when nothing matched. */
function cascade(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): SmartReplaceResult | undefined {
  for (const [strategy, find] of LEVELS) {
    const ranges = find(content, oldString)
    if (ranges.length === 0) continue
    if (ranges.length > 1 && !replaceAll) {
      return {
        ok: false,
        error: `old_string matches ${ranges.length} places; add surrounding lines to make it unique, or set replace_all to change every match`,
      }
    }
    if (strategy === 'exact') {
      return {
        ok: true,
        content: apply(content, ranges, newString),
        count: ranges.length,
        strategy,
      }
    }
    let reindented = false
    const out = apply(content, ranges, (range) => {
      const adapted = reindent(oldString, content.slice(range.start, range.end), newString)
      if (adapted !== newString) reindented = true
      return adapted
    })
    return {
      ok: true,
      content: out,
      count: ranges.length,
      strategy,
      note: `old_string matched only after ${strategy === 'line-trimmed' ? 'ignoring indentation and trailing whitespace' : 'collapsing whitespace'}${reindented ? "; new_string was re-indented to the file's tabs/spaces" : ''}`,
    }
  }
  return undefined
}

/**
 * Replace `oldString` with `newString` in `content` using the cascade exact → line-trimmed
 * (whole lines compared with surrounding whitespace ignored) → whitespace-normalized (every
 * whitespace run counts as one space). The first level with a match decides; more than one
 * match at that level without `replaceAll` is an error. An exact match inserts `newString`
 * verbatim; after a tolerant match its indentation is converted to the file's style
 * (tabs or spaces) and the result says which level matched. When nothing matches, two careful
 * fallbacks run, each accepted only when it yields a unique match (or `replaceAll`): the
 * `read_file` line-number prefixes stripped from `oldString`, and curly quotes read as straight
 * ones. Line endings are not handled here: pass LF text (the file tools normalise).
 */
export function smartReplace(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): SmartReplaceResult {
  if (oldString === '') {
    return { ok: false, error: 'old_string must not be empty (use write_file to create a file)' }
  }
  if (oldString === newString) {
    return { ok: false, error: 'old_string and new_string are identical; nothing to change' }
  }
  const direct = cascade(content, oldString, newString, replaceAll)
  if (direct !== undefined) return direct

  // fallback 1: the model copied the line-number prefixes of the read output
  let candidate = oldString
  let candidateNew = newString
  const stripped = stripLinePrefixes(oldString)
  let prefixes = false
  if (stripped !== undefined && stripped.trim() !== '') {
    prefixes = true
    candidate = stripped
    candidateNew = stripLinePrefixes(newString) ?? newString
    const found = cascade(content, candidate, candidateNew, replaceAll)
    if (found?.ok === true) {
      return {
        ...found,
        strategy: 'line-prefix-stripped',
        note: 'old_string carried read_file line-number prefixes; they were stripped (never include them)',
      }
    }
  }
  // fallback 2: curly vs straight quotes (a 1:1 character mapping, so ranges carry over)
  const plainContent = straightQuotes(content)
  const plainNeedle = straightQuotes(candidate)
  if (plainContent !== content || plainNeedle !== candidate) {
    const ranges = exactRanges(plainContent, plainNeedle)
    if (ranges.length === 1 || (ranges.length > 1 && replaceAll)) {
      return {
        ok: true,
        content: apply(content, ranges, candidateNew),
        count: ranges.length,
        strategy: 'quote-normalized',
        note: `old_string matched after reading curly quotes as straight ones${prefixes ? ' and stripping line-number prefixes' : ''}; new_string was inserted as given`,
      }
    }
  }
  return { ok: false, error: NOT_FOUND }
}
