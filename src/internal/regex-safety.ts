/**
 * Safe-subset check for regular expressions that come from model input (the `grep` tool, the
 * shell's `bash_output` `filter` and `notify_on`): any accepted pattern is at worst quadratic in
 * the scanned characters, so it cannot freeze the event loop (ReDoS).
 */

/** Longest accepted `grep` pattern (characters). */
export const GREP_MAX_PATTERN = 512
/**
 * Characters of one line a pattern is matched against (the rest of a longer line is ignored):
 * keeps the worst case of an accepted pattern (one variable quantifier, quadratic) at a few ms
 * per line.
 */
export const GREP_SCAN_CHARS = 2_000

/** True when `pattern` has no regular expression metacharacters (a literal search). */
export function isLiteralPattern(pattern: string): boolean {
  return !/[\\^$.|?*+()[\]{}]/.test(pattern)
}

/** The quantifier at `at`: its length, bounds and whether it can repeat (`max > 1`). */
function quantifierAt(
  source: string,
  at: number,
): { length: number; min: number; max: number } | undefined {
  const c = source[at]
  let length = 0
  let min = 0
  let max = 1
  if (c === '*') {
    length = 1
    max = Number.POSITIVE_INFINITY
  } else if (c === '+') {
    length = 1
    min = 1
    max = Number.POSITIVE_INFINITY
  } else if (c === '?') {
    length = 1
  } else if (c === '{') {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(at))
    if (m === null) return undefined
    length = m[0].length
    min = Number(m[1])
    max = m[2] === undefined ? min : m[3] === '' ? Number.POSITIVE_INFINITY : Number(m[3])
  } else {
    return undefined
  }
  // a lazy suffix (`*?`, `{1,3}?`) belongs to the quantifier
  if (source[at + length] === '?') length++
  return { length, min, max }
}

/** The refusal text's rule, for the model (spec 08 §3). */
export const GREP_PATTERN_RULE =
  'The in-process grep engine accepts a safe subset of regular expressions: no backreferences or lookarounds, no nested quantifiers or repeated alternations, no two adjacent or overlapping repeating parts (like .*foo.* or \\w+\\w+), and few optional parts. Simplify the pattern or split the search into simpler ones.'

/** Code points a token is sampled at to decide whether two tokens can match the same character. */
const SAMPLE: number[] = (() => {
  const out: number[] = []
  for (let c = 0; c <= 0x17f; c++) out.push(c)
  out.push(0x2028, 0x3000, 0x4e00, 0x1f600)
  return out
})()
const tokenSets = new Map<string, Uint8Array | null>()

/** The sampled character set of one single-character token; `null` when it cannot be analysed. */
function tokenSet(token: string): Uint8Array | null {
  const cached = tokenSets.get(token)
  if (cached !== undefined) return cached
  let set: Uint8Array | null = null
  try {
    let re: RegExp
    try {
      re = new RegExp(`^(?:${token})$`, 'u')
    } catch {
      re = new RegExp(`^(?:${token})$`) // identity escapes such as \\" or \\- are not valid with `u`
    }
    const found = new Uint8Array(SAMPLE.length)
    SAMPLE.forEach((code, i) => {
      const ch = String.fromCodePoint(code)
      // case variants too: the pattern may run with the `i` flag
      if (re.test(ch) || re.test(ch.toLowerCase()) || re.test(ch.toUpperCase())) found[i] = 1
    })
    set = found
  } catch {
    set = null
  }
  if (tokenSets.size > 2_000) tokenSets.clear()
  tokenSets.set(token, set)
  return set
}

/** True when the two sets may share a character (`null` = unknown = assume so). */
function intersects(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return true
  for (let i = 0; i < a.length; i++) if (a[i] === 1 && b[i] === 1) return true
  return false
}

/** One matching unit of the flattened pattern. */
interface Atom {
  /** Can match more than once (`*`, `+`, `{n,}`, `{n,m}` with m > 1). */
  repeats: boolean
  /** Can match zero times (`?`, `*`, `{0,n}`, or inside an optional group). */
  optional: boolean
  /** This part's own quantifier allows zero matches. */
  own: boolean
  /** Optional (`?`-like) groups it sits in, outermost first. */
  groups: number[]
  /** Characters it can match; `null` for a repeated group (overlaps everything). */
  set: Uint8Array | null
}

const MAX_OPTIONAL = 6
const TOKEN =
  /^(?:\\(?:[pP]\{[^}]*\}|u\{[^}]*\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|c[A-Za-z]|[\s\S])|[\s\S])/

/** End index (exclusive) of the group opening at `open`, or -1. */
function groupEnd(source: string, open: number): number {
  let depth = 0
  for (let i = open; i < source.length; i++) {
    const c = source[i]
    if (c === '\\') i++
    else if (c === '[') {
      let j = i + 1
      if (source[j] === '^') j++
      if (source[j] === ']') j++
      while (j < source.length && source[j] !== ']') j += source[j] === '\\' ? 2 : 1
      i = j
    } else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i + 1
  }
  return -1
}

/** `a|b|cd`: plain literals with different first characters, so the repetition is deterministic. */
function distinctLiteralAlternatives(inner: string): boolean {
  const parts = inner.split('|')
  if (parts.some((p) => p === '' || /[\\^$.|?*+()[\]{}]/.test(p))) return false
  return new Set(parts.map((p) => p[0])).size === parts.length
}

/** True when `source` has a `|` outside any group or class (its own top-level alternation). */
function hasTopLevelAlternation(source: string): boolean {
  let depth = 0
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (c === '\\') i++
    else if (c === '[') {
      let j = i + 1
      if (source[j] === '^') j++
      if (source[j] === ']') j++
      while (j < source.length && source[j] !== ']') j += source[j] === '\\' ? 2 : 1
      i = j
    } else if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === '|' && depth === 0) return true
  }
  return false
}

/**
 * Flatten `source` into atoms, or return the refusal reason. `alt`: the source sits inside a
 * group with alternatives, where any branch may be empty or skipped, so none of its parts is a
 * required separator.
 */
function atomize(
  source: string,
  groups: number[],
  out: Atom[],
  stats: { optional: number; groups: number },
  alt = false,
): string | undefined {
  let i = 0
  while (i < source.length) {
    const c = source[i] as string
    if (c === '^' || c === '$' || c === '|') {
      i++
      continue
    }
    let token: string
    let group: { inner: string; end: number } | undefined
    if (c === '(') {
      if (/^\(\?(=|!|<=|<!)/.test(source.slice(i))) return 'lookaround assertions are not supported'
      const end = groupEnd(source, i)
      if (end < 0) return 'an unbalanced group'
      const prefix = /^\(\?(:|<[A-Za-z_$][\w$]*>)/.exec(source.slice(i))
      const innerStart = i + (prefix === null ? 1 : prefix[0].length)
      group = { inner: source.slice(innerStart, end - 1), end }
      token = ''
      i = end
    } else if (c === '[') {
      let j = i + 1
      if (source[j] === '^') j++
      if (source[j] === ']') j++
      while (j < source.length && source[j] !== ']') j += source[j] === '\\' ? 2 : 1
      token = source.slice(i, j + 1)
      i = j + 1
    } else if (c === '\\') {
      const next = source[i + 1] ?? ''
      if (/[1-9]/.test(next) || (next === 'k' && source[i + 2] === '<')) {
        return 'backreferences are not supported'
      }
      const m = TOKEN.exec(source.slice(i))
      token = m === null ? c : m[0]
      i += token.length
      if (token === '\\b' || token === '\\B') continue // zero-width
    } else {
      const m = TOKEN.exec(source.slice(i))
      token = m === null ? c : m[0]
      i += token.length
    }
    const q = quantifierAt(source, i)
    if (q !== undefined) i += q.length
    const min = q?.min ?? 1
    const max = q?.max ?? 1
    if (min === 0) stats.optional++
    if (group === undefined) {
      out.push({
        repeats: max > 1,
        optional: min === 0 || groups.length > 0,
        own: min === 0 || alt,
        groups,
        set: tokenSet(token),
      })
      continue
    }
    if (max > 1) {
      // a repeated group: its body must be a plain sequence, so (a+)+ and (a|a)* are refused
      if (/(^|[^\\])(\*|\+|\?|\{\d)/.test(group.inner.replace(/\\./g, ''))) {
        return 'a quantifier inside a repeated group (nested quantifiers)'
      }
      if (group.inner.includes('|') && !distinctLiteralAlternatives(group.inner)) {
        return 'an alternation inside a repeated group'
      }
      out.push({
        repeats: true,
        optional: min === 0 || groups.length > 0,
        own: min === 0 || alt,
        groups,
        set: null,
      })
      continue
    }
    const reason = atomize(
      group.inner,
      min === 0 ? [...groups, ++stats.groups] : groups,
      out,
      stats,
      alt || hasTopLevelAlternation(group.inner),
    )
    if (reason !== undefined) return reason
  }
  return undefined
}

/**
 * Why `source` is refused as a pattern for the in-process engine (spec 08 §3), or `undefined`
 * when it is accepted. A conservative safe subset, so any accepted pattern is at worst quadratic
 * in the scanned {@link GREP_SCAN_CHARS} characters:
 *
 * - at most {@link GREP_MAX_PATTERN} characters;
 * - no backreferences, no lookaround assertions;
 * - a repeated group (`(…)*`, `(…)+`, `(…){n,}`) holds only a plain sequence: no quantifier and
 *   no alternation inside; an optional group `(…)?` may hold anything;
 * - at most {@link MAX_OPTIONAL} optional parts;
 * - two repeating parts are never *coupled*: after a repeating part, scanning forward, another
 *   repeating part is reached before a character it cannot match (`\w+\w+`, `.*foo.*`, `a*a*`).
 *   A part that must match next and that the first cannot match (`\s+\w+`), or a literal it
 *   cannot match (`\w+@\w+`), separates them.
 *
 * Linear-time engines (ripgrep) need no such rule; the tools apply it only to the JavaScript path.
 */
export function unsafePatternReason(source: string): string | undefined {
  if (source.length > GREP_MAX_PATTERN) return `longer than ${GREP_MAX_PATTERN} characters`
  const atoms: Atom[] = []
  const stats = { optional: 0, groups: 0 }
  const reason = atomize(source, [], atoms, stats)
  if (reason !== undefined) return reason
  if (stats.optional > MAX_OPTIONAL) {
    return `more than ${MAX_OPTIONAL} optional parts`
  }
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i] as Atom
    if (!a.repeats) continue
    /** Optional groups whose body is cut off from `a` by a part that must match inside them. */
    const blocked = new Set<number>()
    for (let j = i + 1; j < atoms.length; j++) {
      const b = atoms[j] as Atom
      if (b.groups.some((g) => blocked.has(g))) continue
      if (b.repeats && intersects(a.set, b.set)) return 'overlapping repeating parts'
      if (b.own || intersects(a.set, b.set)) continue // may be skipped, or `a` can match it too
      // b must match next and `a` cannot match it: `a`'s reach ends here (inside an optional
      // group, only that group's remaining parts are cut off)
      const inner = b.groups[b.groups.length - 1]
      if (inner === undefined) break
      blocked.add(inner)
    }
  }
  return undefined
}

/**
 * `source` without a leading `.*` / `^.*` and a trailing `.*` / `.*$`: when a pattern is tested
 * against one line, they change which lines match not at all, but they couple with the other
 * repeating parts (`.*foo.*bar` is cubic, `foo.*bar` is not). Grep tools apply it before
 * {@link unsafePatternReason} on the in-process engine.
 */
export function trimLinePattern(source: string): string {
  let out = source
  const lead = /^\^?\.\*(?![*+?{])/.exec(out)
  if (lead !== null) out = out.slice(lead[0].length)
  const trail = /\.\*\$?$/.exec(out)
  if (trail !== null) {
    // `\\.*` is a literal backslash then `.*`; `\.*` is an escaped dot repeated: keep it
    let slashes = 0
    for (let i = trail.index - 1; i >= 0 && out[i] === '\\'; i--) slashes++
    if (slashes % 2 === 0) out = out.slice(0, trail.index)
  }
  return out === '' ? source : out
}

/**
 * A copy of `pattern` without the stateful `g` / `y` flags (so `test` has no `lastIndex`). Use it
 * in a `FileSystem.grep` implementation before matching line after line.
 */
export function statelessPattern(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
}
