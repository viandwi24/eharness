/**
 * Line-ending and byte-order-mark helpers of the file tools (spec 08 §4): an edit or an overwrite
 * keeps the file's own line endings (the adapter keeps a BOM), so a model that always writes `\n` never leaves a
 * file with mixed endings.
 */

/** Line ending style of a text. */
export type Eol = 'lf' | 'crlf'

/** The dominant line ending: `'crlf'` when `\r\n` is more frequent than a bare `\n`, else `'lf'`. */
export function detectEol(content: string): Eol {
  let crlf = 0
  let lf = 0
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) {
    if (i > 0 && content.charCodeAt(i - 1) === 13) crlf++
    else lf++
  }
  return crlf > lf ? 'crlf' : 'lf'
}

/** Every `\r\n` as `\n`. */
export function toLf(text: string): string {
  return text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text
}

/** Line endings of `text` as `eol` (a text with `\r\n` already is normalised first). */
export function withEol(text: string, eol: Eol): string {
  const lf = toLf(text)
  return eol === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf
}

/** True when the text has line breaks and every one is `\r\n`. */
export function isUniformCrlf(content: string): boolean {
  return content.includes('\n') && !/(^|[^\r])\n/.test(content)
}

/** Pairs above which {@link restoreEols} stops diffing and treats the changed region as new. */
const DIFF_CELLS = 4_000_000

/**
 * The edited LF text `edited` with line endings restored from `original` (which may mix `\n` and
 * `\r\n`): lines that survived the edit keep their own ending byte for byte, changed or new lines
 * take the ending of the line they replaced, else the dominant ending of `original`.
 * `edited` must be `toLf(original)` with edits applied.
 */
export function restoreEols(original: string, edited: string): string {
  if (!original.includes('\r\n')) return edited
  const dominant = detectEol(original) === 'crlf' ? '\r\n' : '\n'
  const raw = original.split('\n')
  const oldText = raw.map((line, i) =>
    i < raw.length - 1 && line.endsWith('\r') ? line.slice(0, -1) : line,
  )
  const oldEnd = raw.map((line, i) =>
    i === raw.length - 1 ? '' : line.endsWith('\r') ? '\r\n' : '\n',
  )
  const next = edited.split('\n')
  const ending = (j: number, known: string | undefined): string =>
    j === next.length - 1 ? '' : (known ?? dominant)
  let head = 0
  while (head < oldText.length && head < next.length && oldText[head] === next[head]) head++
  let tail = 0
  while (
    tail < oldText.length - head &&
    tail < next.length - head &&
    oldText[oldText.length - 1 - tail] === next[next.length - 1 - tail]
  ) {
    tail++
  }
  const a = oldText.slice(head, oldText.length - tail)
  const b = next.slice(head, next.length - tail)
  // `known[j]`: the original ending kept for new line `head + j`; matched lines keep their own
  const known: Array<string | undefined> = new Array(b.length).fill(undefined)
  const matched = new Array<boolean>(b.length).fill(false)
  const pair: number[] = new Array(b.length).fill(-1)
  if (a.length > 0 && b.length > 0 && a.length * b.length <= DIFF_CELLS) {
    const w = b.length + 1
    const table = new Uint32Array((a.length + 1) * w)
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        table[i * w + j] =
          a[i] === b[j]
            ? (table[(i + 1) * w + j + 1] as number) + 1
            : Math.max(table[(i + 1) * w + j] as number, table[i * w + j + 1] as number)
      }
    }
    let i = 0
    let j = 0
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        matched[j] = true
        pair[j] = i
        i++
        j++
      } else if ((table[(i + 1) * w + j] as number) >= (table[i * w + j + 1] as number)) i++
      else j++
    }
  }
  // unmatched lines: the n-th line of a gap takes the ending of the n-th replaced line
  let prevA = -1
  let gapStart = 0
  for (let j = 0; j <= b.length; j++) {
    if (j === b.length || matched[j]) {
      const nextA = j === b.length ? a.length : (pair[j] as number)
      for (let k = gapStart; k < j; k++) {
        const src = prevA + 1 + (k - gapStart)
        if (src < nextA) known[k] = oldEnd[head + src]
      }
      if (j < b.length) {
        known[j] = oldEnd[head + nextA]
        prevA = nextA
        gapStart = j + 1
      }
    }
  }
  let out = ''
  for (let j = 0; j < next.length; j++) {
    let end: string | undefined
    if (j < head) end = oldEnd[j]
    else if (j >= head + b.length) end = oldEnd[oldText.length - (next.length - j)]
    else end = known[j - head]
    // a line that was last in the original (no ending) but is not last now gets the dominant one
    out += (next[j] as string) + ending(j, end === '' ? undefined : end)
  }
  return out
}
