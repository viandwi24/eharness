/** The edits of an `edit_file` call: the single form (`old_string`/`new_string`) or `edits[]`. */
import { parseEditInput } from 'eharness/filesystem'

/** One replacement of an `edit_file` call. */
export interface FileEdit {
  oldString: string
  newString: string
  replaceAll: boolean
}

/** Edits of an `edit_file` call's input (spec 08); `[]` when nothing usable is there. */
export function editsOf(input: unknown): FileEdit[] {
  return parseEditInput(input) ?? []
}
