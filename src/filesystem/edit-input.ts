/**
 * The input of the `edit_file` tool as a type, and a parser for the recorded input of a call
 * (permission prompts, diffs, tool cards), so apps do not re-implement the two input forms.
 *
 * @see docs/specs/08-filesystem-plugin.md
 */

/** One entry of `edit_file`'s `edits[]` (also the single form's fields). */
export interface EditFileEntry {
  old_string: string
  new_string: string
  replace_all?: boolean
}

/** Input of the `edit_file` tool: the single form (`old_string`/`new_string`) or `edits[]`. */
export interface EditFileInput {
  path: string
  old_string?: string
  new_string?: string
  replace_all?: boolean
  edits?: EditFileEntry[]
}

/** One replacement of an `edit_file` call, normalised. */
export interface ParsedFileEdit {
  oldString: string
  newString: string
  replaceAll: boolean
}

const one = (value: unknown): ParsedFileEdit[] => {
  if (typeof value !== 'object' || value === null) return []
  const e = value as Record<string, unknown>
  if (typeof e.old_string !== 'string' || typeof e.new_string !== 'string') return []
  return [{ oldString: e.old_string, newString: e.new_string, replaceAll: e.replace_all === true }]
}

/**
 * Normalise the input of an `edit_file` call: `edits[]` when present, else the single
 * `old_string`/`new_string` pair. Malformed entries are skipped; `undefined` when nothing usable
 * is there. Never throws (the input may be partial or come from a model).
 *
 * @example
 * ```ts
 * const edits = parseEditInput(part.input) // [{ oldString, newString, replaceAll }] | undefined
 * ```
 */
export function parseEditInput(input: unknown): ParsedFileEdit[] | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const record = input as Record<string, unknown>
  const edits = Array.isArray(record.edits) ? record.edits.flatMap(one) : one(record)
  return edits.length === 0 ? undefined : edits
}
