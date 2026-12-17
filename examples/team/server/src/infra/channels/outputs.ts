/**
 * The outputs folder of a chat (docs/plans/P68-seamless-files-browser.md, part C). In a chat, the
 * tools that make files are write tools, so a member or guest could never get a PDF or a
 * spreadsheet. With the Settings knob "People who can ask for files" those people may still ask for
 * files, but every file they cause is written inside ONE folder of the library that belongs to the
 * chat session: `/library/outputs/<key>/`. Nothing else of the library is readable or writable for
 * them, and only files of that folder (or artifacts made in the same session) can be attached.
 *
 * Pure: no I/O. Decisions are code on the requester's role and on the tool input, never on what a
 * message says.
 */
import type { ChatFilesFor } from '../../domain/settings.ts'

export type { ChatFilesFor }
export const CHAT_FILES_FOR_DEFAULT: ChatFilesFor = 'members'

/** Does the setting (owner and admins always may) let a person of this role ask for files (owner and admin always may)? */
export function rolesMayAskFiles(setting: ChatFilesFor, role: string): boolean {
  if (role === 'owner' || role === 'admin') return true
  if (role === 'member') return setting === 'members' || setting === 'everyone'
  if (role === 'guest') return setting === 'everyone'
  return false
}

/** Parent of every outputs folder (the folder `html_to_pdf` already uses without a path). */
export const OUTPUTS_ROOT = '/library/outputs/'

/** FNV-1a, 32 bit, hex: tells apart keys that sanitize to the same text. */
function shortHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/**
 * A stable, file-system-safe key of a chat session (`channel:<connection>:<node>` becomes
 * `channel-<connection>-<node>`). Text that had to change, or is long, gets a hash suffix so two
 * chats never share a folder.
 */
export function outputsKey(chatSessionId: string): string {
  const safe = chatSessionId.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (safe === chatSessionId && safe.length > 0 && safe.length <= 64) return safe
  return `${safe.slice(0, 48) || 'chat'}-${shortHash(chatSessionId)}`
}

/** `/library/outputs/<key>/` */
export const outputsFolder = (key: string): string => `${OUTPUTS_ROOT}${key}/`

/**
 * Is `path` a file or folder inside `folder`? A path with `..`, `.` or empty segments, a relative
 * path or a NUL never is.
 */
export function insideFolder(path: unknown, folder: string): boolean {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) return false
  const parts = path.split('/').slice(1)
  if (parts.some((p, i) => p === '..' || p === '.' || (p === '' && i < parts.length - 1)))
    return false
  const base = folder.endsWith('/') ? folder : `${folder}/`
  return path.startsWith(base) || path === base.slice(0, -1)
}

/** The refusal for a path outside the folder, written for the model to relay. */
export function outsideText(folder: string, what?: string): string {
  return `Not allowed: ${what === undefined ? 'this' : what} is outside the outputs folder. You can create files only in ${folder} for this chat. Save the file there (for example ${folder}report.pdf) and try again; do not look for another way around it.`
}

export interface OutputsScope {
  /** The outputs folder of this chat, `/library/outputs/<key>/`. */
  folder: string
  key: string
}

export type OutputsGate = { ok: true } | { ok: false; reason: string }

type Input = Record<string, unknown>
const asInput = (input: unknown): Input =>
  typeof input === 'object' && input !== null ? (input as Input) : {}

/** The tools a person under an outputs scope may call, each checked on its input. */
export const OUTPUT_SCOPED_TOOLS: readonly string[] = [
  'write_file',
  'edit_file',
  'read_file',
  'list_files',
  'html_to_pdf',
  'run_python',
  'artifact_create',
  'attach_files',
]

/**
 * May a person under an outputs scope call `toolName` with `input`? `undefined` = not an output
 * tool (the role policy decides: refused for them). `run_python` is allowed here and confined
 * by the path authority of the code sandbox (it reads and writes only the folder); attaching an
 * artifact of this session is checked by the tool itself, which knows the session's artifacts.
 */
export function outputsGate(
  toolName: string,
  rawInput: unknown,
  scope: OutputsScope,
): OutputsGate | undefined {
  if (!OUTPUT_SCOPED_TOOLS.includes(toolName)) return undefined
  const input = asInput(rawInput)
  const { folder } = scope
  const deny = (what: string): OutputsGate => ({ ok: false, reason: outsideText(folder, what) })
  switch (toolName) {
    case 'write_file':
    case 'edit_file':
    case 'read_file':
    case 'list_files': {
      const path = input.path ?? (toolName === 'list_files' ? folder : undefined)
      return insideFolder(path, folder) ? { ok: true } : deny(`${String(path ?? 'a path')}`)
    }
    case 'html_to_pdf': {
      // a print of a page or with scripts reaches the network: staff only, never under an outputs scope
      if (input.url !== undefined)
        return {
          ok: false,
          reason: `Not allowed: printing a web address is not available to this person. Print your own HTML (html or path in ${folder}) instead.`,
        }
      if (input.scripts === true)
        return {
          ok: false,
          reason:
            'Not allowed: running scripts while printing is not available to this person. Print static HTML instead.',
        }
      if (input.path !== undefined && !insideFolder(input.path, folder))
        return deny(`the source ${String(input.path)}`)
      if (input.output !== undefined)
        return insideFolder(input.output, folder) ? { ok: true } : deny(`${String(input.output)}`)
      return input.path !== undefined
        ? { ok: true }
        : {
            ok: false,
            reason: `Not allowed: give an output path. You can create files only in ${folder} for this chat, for example output="${folder}report.pdf".`,
          }
    }
    case 'artifact_create': {
      if (input.dir !== undefined && !insideFolder(input.dir, folder))
        return deny(`the folder ${String(input.dir)}`)
      const files = Array.isArray(input.files) ? input.files : []
      for (const f of files) {
        const from = asInput(f).from
        if (from !== undefined && !insideFolder(from, folder)) return deny(String(from))
      }
      return { ok: true }
    }
    default:
      // run_python and attach_files: confined by the code sandbox's path authority and the tool itself
      return { ok: true }
  }
}

/**
 * The turn reminder for a person under an outputs scope (volatile: the folder is the chat's, so it
 * goes into the turn, never into the instructions).
 */
export function outputsNote(scope: OutputsScope): string {
  return [
    `Files for this person: you can create files for them only inside ${scope.folder} (this chat's outputs folder). Save every file you make there: html_to_pdf with output="${scope.folder}name.pdf", run_python writing to ${scope.folder}name.xlsx, write_file with a path in that folder, or artifact_create (its files may only be copied from that folder).`,
    'Then give it to them with attach_files (paths from that folder, or the id of an artifact you made in this chat). Other library files cannot be created, read or attached for this person: if asked, say so in one plain sentence.',
  ].join('\n')
}
