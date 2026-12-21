/**
 * The six file tools (spec 08 §3) and the editing rules (spec 08 §4): read-before-edit,
 * staleness with current content, smart replace, optimistic locking, policy checks.
 *
 * Every expected failure is returned as a prefixed string (`ERROR:`, `STALE:`, `CONFLICT:`,
 * `REJECTED:`); adapter failures (I/O errors) become `ERROR: <message>` through `onAdapterError`
 * (or rethrow when it returns `undefined`).
 *
 * @see docs/specs/08-filesystem-plugin.md#3-tools
 */

import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
import { errorText, withToolExecute } from '../index.ts'
import { isUniformCrlf, restoreEols, toLf, withEol } from './eol.ts'
import { compileGlob } from './glob.ts'
import type { LastRead } from './last-read.ts'
import { bytesToBase64, detectMediaType, imageDimensions, MODEL_IMAGE_TYPES } from './media.ts'
import { dirPrefix, isUnder, isUnderAnyFolded, normalizePath } from './paths.ts'
import { smartReplace } from './smart-replace.ts'
import {
  GREP_PATTERN_RULE,
  GREP_SCAN_CHARS,
  isLiteralPattern,
  splitLines,
  statelessPattern,
  trimLinePattern,
  unsafePatternReason,
} from './text.ts'
import type {
  FileChangeData,
  FileEntry,
  FileMeta,
  FileRange,
  FileSystem,
  FilesystemOptions,
  FileToolName,
  GrepHit,
} from './types.ts'
import { byteLength } from './version.ts'

/** Default and maximum number of lines `read_file` returns per call. */
export const READ_LINE_LIMIT = 2000
/** Matches (or files) `grep` returns per call when `headLimit` is not given. */
export const GREP_DEFAULT_LIMIT = 250
/** Largest `headLimit` of `grep`. */
export const GREP_MAX_LIMIT = 1000
/** Largest context (lines before/after a match) of `grep`. */
export const GREP_MAX_CONTEXT = 10
/** Hit budget of the adapter's `grep` fast path (before hidden/unlisted hits are filtered). */
export const GREP_FAST_PATH_HITS = 2000
/** Hit budget of the adapter's `grep` fast path in `count` mode. */
export const GREP_COUNT_BUDGET = 20_000
/** Wall-clock limit of the plugin's own list + read scan; the result then says it is partial. */
export const GREP_SCAN_BUDGET_MS = 15_000
/** Entries `list_files` returns per call. */
export const LIST_MAX_ENTRIES = 500
/** Maximum paths returned by `glob`. */
export const GLOB_MAX_RESULTS = 200
/** Budget of the adapter's `glob` fast path (before hidden/unlisted paths are filtered). */
export const GLOB_FAST_PATH_LIMIT = 5000
/** Maximum characters of one grep line in the result. */
export const GREP_LINE_CHARS = 300

/** A model-given glob made relative; a pattern without `/` matches at any depth (like ripgrep). */
function normalizeGlobInput(raw: string): string {
  let pattern = raw.trim()
  while (pattern.startsWith('./')) pattern = pattern.slice(2)
  pattern = pattern.replace(/^\/+/, '')
  return pattern.includes('/') ? pattern : `**/${pattern}`
}

/**
 * What `read_file` returns for an image or PDF (spec 08 §12): a small reference that is stored in
 * the UI tool part. The bytes are read again by `toModelOutput` when the history is projected.
 */
export interface FileMediaRef {
  type: 'media-ref'
  path: string
  /** Version of the file when it was read; the bytes are only sent while it still matches. */
  version: string
  mediaType: string
  bytes: number
  /** The text the model reads next to the media (`Image /a.png (…)`). */
  text: string
}

/** True for the output `read_file` returns for an image or PDF. */
export function isFileMediaRef(value: unknown): value is FileMediaRef {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<FileMediaRef>
  return (
    v.type === 'media-ref' &&
    typeof v.path === 'string' &&
    typeof v.version === 'string' &&
    typeof v.mediaType === 'string' &&
    typeof v.text === 'string'
  )
}

/** Resolved `media` option. */
export interface MediaConfig {
  images: boolean
  pdf: boolean
  maxBytes: number
}

/** Default `media.maxBytes`: 5 MB. */
export const DEFAULT_MEDIA_MAX_BYTES: number = 5 * 1024 * 1024

/** Budget of the per-session cache of media bytes used by `toModelOutput`. */
const MEDIA_CACHE_BYTES = 32 * 1024 * 1024

/** Model-visible note when the bytes of an earlier read are gone (changed or deleted file). */
export const MEDIA_UNAVAILABLE = (path: string): string =>
  `[The content of ${path} is no longer available: the file changed or was removed after it was read.]`

/** Everything the tools need, resolved at session open. */
export interface FileToolsEnv {
  fs: FileSystem
  lastRead: LastRead
  /** Writes the `data-filesystem.change` part (id = path). */
  change(data: FileChangeData): void
  /** Invisible to every tool. */
  hidden: readonly string[]
  /** Writes and deletes rejected. */
  readonly: readonly string[]
  /** Listed and searched only when asked for explicitly (tool outputs dir). */
  unlisted: readonly string[]
  /** Lowercase, with leading dot; `undefined` = any. */
  allowedExtensions: readonly string[] | undefined
  isUndeletable: ((path: string) => boolean) | undefined
  maxReadChars: number
  /** Binary file handling of `read_file` (spec 08 §12); default images only, 5 MB. */
  media?: MediaConfig
  /** Maps adapter exceptions to model text; see `FilesystemOptions.onAdapterError`. */
  onAdapterError?: FilesystemOptions['onAdapterError']
}

type Resolved = { ok: true; path: string } | { ok: false; text: string }

function resolvePath(input: unknown): Resolved {
  if (typeof input !== 'string') return { ok: false, text: 'ERROR: `path` must be a string' }
  const result = normalizePath(input)
  return result.ok ? result : { ok: false, text: `ERROR: invalid path: ${result.error}` }
}

/** Lines of a file for display: a final line break does not start another line. */
function fileLines(content: string): string[] {
  if (content === '') return []
  const lines = splitLines(content)
  if (content.endsWith('\n')) lines.pop()
  return lines
}

/**
 * Line-numbered window of a file (`cat -n` style: number right-aligned to 6, a tab, the line),
 * bounded by `limit` lines and `maxChars` characters, with a continuation hint. The whole text,
 * continuation hint included, stays within `maxChars` (so the core's tool output limit, spec 09
 * §4, never cuts a full window).
 */
export function renderWindow(
  content: string,
  offset: number,
  limit: number,
  maxChars: number,
  charOffset = 0,
  view?: { first: number; total?: number; more: boolean },
): { text: string } | { error: string } {
  // `view`: `content` holds only the lines from file line `first` on (a ranged read of a large
  // file); `total` is the file's line count when known, `more` whether lines follow
  const shift = (view?.first ?? 1) - 1
  offset -= shift
  // a ranged window is split exactly (it holds whole lines joined by `\n`, no final line break
  // to drop): `''` is one empty line; a whole file ignores its final line break
  const lines = view === undefined ? fileLines(content) : splitLines(content)
  if (lines.length === 0) return { text: '(empty file)' }
  if (offset > lines.length) {
    return {
      error: `offset ${offset + shift} is past the end of the file (${view?.total ?? lines.length + shift} lines)`,
    }
  }
  const firstLength = (lines[offset - 1] as string).length
  if (charOffset > 0 && charOffset >= firstLength) {
    return {
      error: `charOffset ${charOffset} is past the end of line ${offset + shift} (${firstLength} characters)`,
    }
  }
  const hint = (last: number) =>
    `\n\n(Showing lines ${offset + shift}-${last + shift}${view === undefined ? ` of ${lines.length}` : view.total === undefined ? '' : ` of ${view.total}`}. Continue with offset=${last + shift + 1}.)`
  const continues = (line: number, next: number) =>
    `\n\n(Line ${line + shift} continues; use offset=${line + shift} charOffset=${next}.)`
  const truncated = ' … [line truncated]'
  const fill = (budget: number) => {
    const out: string[] = []
    let used = 0
    let last = offset - 1
    /** The first line was cut: where it continues. */
    let cut: number | undefined
    for (let n = offset; n <= Math.min(lines.length, offset + limit - 1); n++) {
      const prefix = `${String(n + shift).padStart(6)}\t`
      const text =
        n === offset ? (lines[n - 1] as string).slice(charOffset) : (lines[n - 1] as string)
      let line = prefix + text
      const cost = line.length + 1
      if (used + cost > budget) {
        if (out.length > 0) break
        // a single line longer than the budget: show its head; the rest is reachable with
        // charOffset (spec 08 §3)
        const shown = Math.max(1, budget - prefix.length - truncated.length)
        line = `${prefix}${text.slice(0, shown)}${truncated}`
        cut = (n === offset ? charOffset : 0) + shown
      }
      out.push(line)
      used += cost
      last = n
      if (cut !== undefined) break
    }
    return { text: out.join('\n'), last, cut }
  }
  let window = fill(maxChars)
  if (window.cut !== undefined || window.last < lines.length || view?.more === true) {
    // reserve room for the hint (its longest form) and fill again
    const reserve = Math.max(
      hint(lines.length).length,
      continues(lines.length, content.length).length,
    )
    window = fill(Math.max(0, maxChars - reserve))
    window.text += window.cut !== undefined ? continues(window.last, window.cut) : hint(window.last)
  }
  return { text: window.text }
}

/** Most edits one `edit_file` call may carry. */
export const MAX_EDITS = 50

/** `ERROR: <message>` for an exception thrown by an adapter (a leading `Error: ` is dropped). */
function defaultAdapterError(error: unknown): string {
  const message = errorText(error)
  return `ERROR: ${message.replace(/^Error:\s*/, '')}`
}

const pathSchema = z.string().describe('Absolute path of the file, e.g. /src/main.pine')

/** Create the file tools selected by `names`. */
export function createFileTools(
  env: FileToolsEnv,
  names: readonly FileToolName[],
): Record<string, Tool> {
  const { fs, lastRead } = env
  const media: MediaConfig = env.media ?? {
    images: true,
    pdf: false,
    maxBytes: DEFAULT_MEDIA_MAX_BYTES,
  }

  /** Metadata of `path`; `undefined` when the adapter has no binary support (text only). */
  const metaOf = async (path: string): Promise<FileMeta | null | undefined> => {
    if (fs.readBytes === undefined) return undefined
    if (fs.stat !== undefined) return fs.stat(path)
    return (await fs.list(path)).find((file) => file.path === path) ?? null
  }
  /** The metadata of `path` when it is a binary file. */
  const binaryMeta = async (path: string): Promise<FileMeta | undefined> => {
    const meta = await metaOf(path)
    return meta?.binary === true ? meta : undefined
  }
  const binaryText = (path: string, tool: string): string =>
    `ERROR: ${path} is a binary file; ${tool} only handles text files. Delete it first to replace it.`

  /** Bytes of recently read media, so projecting a long history does not re-read every file. */
  const mediaCache = new Map<string, Uint8Array>()
  let mediaCached = 0
  const remember = (key: string, bytes: Uint8Array): void => {
    if (bytes.length > MEDIA_CACHE_BYTES) return
    const old = mediaCache.get(key)
    if (old !== undefined) {
      mediaCached -= old.length
      mediaCache.delete(key)
    }
    mediaCache.set(key, bytes)
    mediaCached += bytes.length
    for (const [oldest, value] of mediaCache) {
      if (mediaCached <= MEDIA_CACHE_BYTES) break
      mediaCache.delete(oldest)
      mediaCached -= value.length
    }
  }

  /** `read_file` of a binary file: a media reference, or an `ERROR:` text. */
  const readBinary = async (path: string, meta: FileMeta): Promise<string | FileMediaRef> => {
    const known = meta.mediaType ?? detectMediaType(new Uint8Array(0), path)
    const tooLarge = (kind: string, size: number): string =>
      `ERROR: ${kind} ${path} is too large (${size} bytes; the limit is ${media.maxBytes} bytes).`
    // a size check before reading when the extension already says it is an image or a PDF
    if (known !== undefined && meta.size > media.maxBytes) {
      if (MODEL_IMAGE_TYPES.includes(known) && media.images) return tooLarge('image', meta.size)
      if (known === 'application/pdf' && media.pdf) return tooLarge('PDF', meta.size)
    }
    const file = await (fs.readBytes as NonNullable<FileSystem['readBytes']>)(path)
    if (file === null) return `ERROR: file not found: ${path}`
    const bytes = file.bytes
    const mediaType = file.mediaType ?? file.meta.mediaType ?? detectMediaType(bytes, path)
    lastRead.set(path, file.meta.version)
    const isImage = mediaType !== undefined && MODEL_IMAGE_TYPES.includes(mediaType)
    const isPdf = mediaType === 'application/pdf'
    if (!((isImage && media.images) || (isPdf && media.pdf)) || mediaType === undefined) {
      return `ERROR: binary file ${path} (${mediaType ?? 'unknown'}, ${bytes.length} bytes); it cannot be shown as text.`
    }
    if (bytes.length > media.maxBytes) return tooLarge(isImage ? 'image' : 'PDF', bytes.length)
    let text: string
    if (isImage) {
      const size = imageDimensions(bytes, mediaType)
      const dimensions = size === undefined ? '' : `${size.width}x${size.height}, `
      text = `Image ${path} (${dimensions}${bytes.length} bytes, ${mediaType})`
    } else {
      text = `PDF ${path} (${bytes.length} bytes, ${mediaType})`
    }
    remember(`${path}\0${file.meta.version}`, bytes)
    return {
      type: 'media-ref',
      path,
      version: file.meta.version,
      mediaType,
      bytes: bytes.length,
      text,
    }
  }

  /**
   * `toModelOutput` of `read_file`: strings stay text; a media reference becomes the text line
   * plus the image / file part, read again from the file system when it is not cached. A file
   * that changed or vanished since the read, or a failing adapter, gives text only (never
   * throws: it runs while the history is projected).
   */
  const mediaOutput = async (
    ref: FileMediaRef,
  ): Promise<
    | { type: 'text'; value: string }
    | {
        type: 'content'
        value: Array<
          | { type: 'text'; text: string }
          | {
              type: 'file'
              mediaType: string
              data: { type: 'data'; data: string }
              filename?: string
            }
        >
      }
  > => {
    const unavailable = {
      type: 'text' as const,
      value: `${ref.text}\n${MEDIA_UNAVAILABLE(ref.path)}`,
    }
    try {
      const key = `${ref.path}\0${ref.version}`
      let bytes = mediaCache.get(key)
      if (bytes === undefined) {
        const meta = await metaOf(ref.path)
        if (meta === undefined || meta === null || meta.version !== ref.version) return unavailable
        const file = await (fs.readBytes as NonNullable<FileSystem['readBytes']>)(ref.path)
        if (file === null || file.meta.version !== ref.version) return unavailable
        bytes = file.bytes
        remember(key, bytes)
      }
      const part = {
        type: 'file' as const,
        mediaType: ref.mediaType,
        data: { type: 'data' as const, data: bytesToBase64(bytes) },
        ...(ref.mediaType === 'application/pdf'
          ? { filename: ref.path.slice(ref.path.lastIndexOf('/') + 1) }
          : {}),
      }
      return { type: 'content', value: [{ type: 'text', text: ref.text }, part] }
    } catch {
      return unavailable
    }
  }

  const hiddenText = (path: string): string => `ERROR: file not found: ${path}`
  const policy = (path: string, what: 'write' | 'delete'): string | undefined => {
    if (isUnderAnyFolded(path, env.hidden)) return `REJECTED: ${path} is not accessible.`
    if (isUnderAnyFolded(path, env.readonly)) return `REJECTED: ${path} is read-only.`
    if (what === 'write' && env.allowedExtensions !== undefined) {
      const base = path.slice(path.lastIndexOf('/') + 1)
      const dot = base.lastIndexOf('.')
      const extension = dot > 0 ? base.slice(dot).toLowerCase() : ''
      if (!env.allowedExtensions.includes(extension)) {
        return `REJECTED: ${path}: extension not allowed (allowed: ${env.allowedExtensions.join(', ')}).`
      }
    }
    if (what === 'delete' && env.isUndeletable?.(path) === true) {
      return `REJECTED: ${path} cannot be deleted.`
    }
    return undefined
  }

  /** Visible in listings/searches under `root` (the requested prefix). */
  const listed = (path: string, root: string): boolean =>
    !isUnderAnyFolded(path, env.hidden) &&
    env.unlisted.every((dir) => !isUnder(path, dir) || isUnder(root, dir))

  const stale = (current: FileEntry): string => {
    lastRead.set(current.path, current.version)
    const window = renderWindow(current.content, 1, READ_LINE_LIMIT, env.maxReadChars)
    const body = 'text' in window ? window.text : ''
    return `STALE: ${current.path} changed since you last read it. Its current content is below; apply your change to this version.\n\n${body}`
  }

  /** Read-before-write check: `undefined` when the model's last read is current. */
  const freshness = (current: FileEntry, verb: string): string | undefined => {
    const known = lastRead.get(current.path)
    if (known === undefined) {
      return `ERROR: read ${current.path} with read_file before ${verb} it.`
    }
    return known === current.version ? undefined : stale(current)
  }

  const conflict = (path: string): string =>
    `CONFLICT: ${path} was changed by someone else at the same time; read it again and retry.`

  /** Metadata of `path` when the adapter has `stat` (or lists it), whatever the file kind. */
  const statOf = async (path: string): Promise<FileMeta | null> => {
    if (fs.stat !== undefined) return fs.stat(path)
    return (await fs.list(path)).find((file) => file.path === path) ?? null
  }

  /** `ERROR:` for a text file over the adapter's whole-file limit (only `read_file` ranges handle it). */
  const largeText = async (path: string, verb: string): Promise<string | undefined> => {
    if (fs.stat === undefined) return undefined
    const meta = await fs.stat(path)
    if (meta?.large !== true) return undefined
    return `ERROR: ${path} is too large to ${verb} (${meta.size} bytes). Read parts of it with read_file offset/limit or find them with grep; to change it, split it or use a shell.`
  }

  /** A ranged read of a large text file (`read_file` with `offset` / `limit`). */
  const readLarge = async (
    path: string,
    meta: FileMeta,
    offset: number | undefined,
    limit: number | undefined,
    charOffset: number,
  ): Promise<string> => {
    if (offset === undefined && limit === undefined) {
      return `ERROR: ${path} is a large text file (${meta.size} bytes) and cannot be read whole. Read it in windows with offset and limit (at most ${READ_LINE_LIMIT} lines per call), or find the part you need with grep.`
    }
    const first = offset ?? 1
    const count = Math.min(limit ?? READ_LINE_LIMIT, READ_LINE_LIMIT)
    const range: FileRange | null = await (fs.readRange as NonNullable<FileSystem['readRange']>)(
      path,
      { offset: first, limit: count },
    )
    if (range === null) return `ERROR: file not found: ${path}`
    lastRead.set(path, range.version)
    if (range.content === '' && range.endLine < range.startLine) {
      return range.totalLines === undefined || range.totalLines === 0
        ? '(empty file)'
        : `ERROR: offset ${first} is past the end of the file (${range.totalLines} lines)`
    }
    const window = renderWindow(range.content, first, count, env.maxReadChars, charOffset, {
      first: range.startLine,
      more: range.hasMore,
      ...(range.totalLines === undefined ? {} : { total: range.totalLines }),
    })
    return 'error' in window ? `ERROR: ${window.error}` : window.text
  }

  const all: Record<FileToolName, Tool> = {
    list_files: tool({
      description: `List files (recursive) with their sizes, at most ${LIST_MAX_ENTRIES} entries. Optionally only under a directory prefix; use depth to collapse deeper directories into "dir/ (N files)" lines and ignore to skip globs (e.g. "node_modules", "**/*.test.ts"). To find files by name prefer glob.`,
      inputSchema: z.object({
        prefix: z.string().optional().describe('Directory to list, e.g. /src. Default: /'),
        depth: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe(
            'Directory levels below prefix to list; deeper directories are shown as one "dir/ (N files)" line. 1 = only the direct children. Default: unlimited',
          ),
        ignore: z
          .array(z.string())
          .max(20)
          .optional()
          .describe(
            'Globs (relative to prefix) to leave out. A pattern without "/" matches at any depth; a directory name skips everything in it',
          ),
      }),
      execute: async ({ prefix, depth, ignore }): Promise<string> => {
        const resolved = resolvePath(prefix ?? '/')
        if (!resolved.ok) return resolved.text
        const root = resolved.path
        if (isUnderAnyFolded(root, env.hidden)) return `No files under ${root}.`
        const skip: Array<{ test(path: string): boolean }> = []
        for (const raw of ignore ?? []) {
          const pattern = normalizeGlobInput(raw)
          for (const variant of pattern.endsWith('**') ? [pattern] : [pattern, `${pattern}/**`]) {
            const compiled = compileGlob(variant)
            if (!compiled.ok) return `ERROR: invalid ignore pattern ${raw}: ${compiled.error}`
            skip.push(compiled)
          }
        }
        const base = dirPrefix(root)
        const files = (await fs.list(base)).filter(
          (file) =>
            isUnder(file.path, root) &&
            listed(file.path, root) &&
            !skip.some((s) => s.test(file.path.slice(base.length))),
        )
        if (files.length === 0) return `No files under ${root}.`
        const entries: string[] = []
        const collapsed = new Map<string, { index: number; files: number }>()
        for (const file of files) {
          const parts = file.path.slice(base.length).split('/')
          if (depth !== undefined && parts.length > depth) {
            const dir = `${base}${parts.slice(0, depth).join('/')}/`
            const seen = collapsed.get(dir)
            if (seen !== undefined) {
              seen.files++
              continue
            }
            collapsed.set(dir, { index: entries.length, files: 1 })
            entries.push(dir)
            continue
          }
          entries.push(`${file.path} (${file.size} bytes)`)
        }
        for (const [dir, info] of collapsed) {
          entries[info.index] = `${dir} (${info.files} ${info.files === 1 ? 'file' : 'files'})`
        }
        if (entries.length <= LIST_MAX_ENTRIES) return entries.join('\n')
        const shown = entries.slice(0, LIST_MAX_ENTRIES)
        shown.push(
          `(Showing ${LIST_MAX_ENTRIES} of ${entries.length} entries. Narrow with prefix, collapse with depth, skip with ignore, or find files with glob.)`,
        )
        return shown.join('\n')
      },
    }),

    read_file: tool({
      description: `Read a text file. Returns numbered lines (at most ${READ_LINE_LIMIT} per call); use offset/limit to page through long files (files too large to read whole can only be read this way) and charOffset to continue a very long line. The number and tab before each line are not part of the file; never include them in old_string.${media.images ? ` Images${media.pdf ? ' and PDFs' : ''} are shown to you as such.` : media.pdf ? ' PDFs are shown to you as such.' : ''} Read a file before editing, overwriting or deleting it.`,
      inputSchema: z.object({
        path: pathSchema,
        offset: z.number().int().min(1).optional().describe('First line to read (1-based)'),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(`Number of lines to read (max ${READ_LINE_LIMIT})`),
        charOffset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Character offset inside the first line (to continue a very long line)'),
      }),
      toModelOutput: async ({ output }) =>
        isFileMediaRef(output)
          ? mediaOutput(output)
          : { type: 'text', value: typeof output === 'string' ? output : JSON.stringify(output) },
      execute: async ({
        path: input,
        offset,
        limit,
        charOffset,
      }): Promise<string | FileMediaRef> => {
        const resolved = resolvePath(input)
        if (!resolved.ok) return resolved.text
        const path = resolved.path
        if (isUnderAnyFolded(path, env.hidden)) return hiddenText(path)
        const binary = await binaryMeta(path)
        if (binary !== undefined) return readBinary(path, binary)
        if (fs.readRange !== undefined && fs.stat !== undefined) {
          const meta = await fs.stat(path)
          if (meta?.large === true) return readLarge(path, meta, offset, limit, charOffset ?? 0)
        }
        const entry = await fs.read(path)
        if (entry === null) return `ERROR: file not found: ${path}`
        const window = renderWindow(
          entry.content,
          offset ?? 1,
          Math.min(limit ?? READ_LINE_LIMIT, READ_LINE_LIMIT),
          env.maxReadChars,
          charOffset ?? 0,
        )
        if ('error' in window) return `ERROR: ${window.error}`
        lastRead.set(path, entry.version)
        return window.text
      },
    }),

    write_file: tool({
      description:
        'Create a file (missing parent directories are created), or overwrite an existing file with new content (read it first; its line endings are kept). Prefer edit_file for small changes.',
      inputSchema: z.object({
        path: pathSchema,
        content: z.string().describe('The complete new content of the file'),
      }),
      execute: async ({ path: input, content: given }): Promise<string> => {
        let content = given
        const resolved = resolvePath(input)
        if (!resolved.ok) return resolved.text
        const path = resolved.path
        if (path === '/') return 'ERROR: invalid path: the path does not name a file'
        const denied = policy(path, 'write')
        if (denied !== undefined) return denied
        if ((await binaryMeta(path)) !== undefined) return binaryText(path, 'write_file')
        const tooLarge = await largeText(path, 'overwrite')
        if (tooLarge !== undefined) return tooLarge
        const current = await fs.read(path)
        if (current !== null) {
          const problem = freshness(current, 'overwriting')
          if (problem !== undefined) return problem
          // keep the file's line endings when they are uniformly CRLF (the adapter keeps a BOM)
          if (isUniformCrlf(current.content)) content = withEol(content, 'crlf')
        }
        const result = await fs.write(path, content, {
          ifVersion: current === null ? null : current.version,
        })
        if (!result.ok) return conflict(path)
        const bytes = byteLength(content)
        lastRead.set(path, result.version)
        const action = current === null ? 'create' : 'write'
        env.change({ path, action, version: result.version, bytes })
        return `${current === null ? 'Created' : 'Wrote'} ${path} (${bytes} bytes).`
      },
    }),

    edit_file: tool({
      description:
        'Replace text in a file (read it first). Give old_string/new_string, or edits: a list of up to 50 { old_string, new_string, replace_all? } applied in order, all or nothing. old_string must match exactly one place (include surrounding lines to make it unique) unless replace_all is true. Indentation and whitespace differences are tolerated when unambiguous (new_string is re-indented to the file; the result says so). Line endings (CRLF) of the lines you do not change are kept. Never put the line-number prefixes of read_file in old_string.',
      inputSchema: z.object({
        path: pathSchema,
        old_string: z.string().optional().describe('Text to replace (single edit)'),
        new_string: z.string().optional().describe('Replacement text (single edit)'),
        replace_all: z.boolean().optional().describe('Replace every match. Default false'),
        edits: z
          .array(
            z.object({
              old_string: z.string().describe('Text to replace'),
              new_string: z.string().describe('Replacement text'),
              replace_all: z.boolean().optional().describe('Replace every match. Default false'),
            }),
          )
          .optional()
          .describe(`${MAX_EDITS} edits at most, instead of old_string/new_string`),
      }),
      execute: async (input): Promise<string> => {
        const resolved = resolvePath(input.path)
        if (!resolved.ok) return resolved.text
        const path = resolved.path
        const single = input.old_string !== undefined || input.new_string !== undefined
        if (single && input.edits !== undefined) {
          return 'ERROR: pass either old_string and new_string, or edits, not both.'
        }
        if (!single && input.edits === undefined) {
          return 'ERROR: pass old_string and new_string, or edits.'
        }
        if (single && (input.old_string === undefined || input.new_string === undefined)) {
          return 'ERROR: old_string and new_string must be given together.'
        }
        if (
          input.edits !== undefined &&
          (input.edits.length < 1 || input.edits.length > MAX_EDITS)
        ) {
          return `ERROR: edits must contain 1 to ${MAX_EDITS} entries (got ${input.edits.length}).`
        }
        const edits: Array<{ old_string: string; new_string: string; replace_all?: boolean }> =
          input.edits ?? [
            {
              old_string: input.old_string as string,
              new_string: input.new_string as string,
              ...(input.replace_all === undefined ? {} : { replace_all: input.replace_all }),
            },
          ]
        const denied = policy(path, 'write')
        if (denied !== undefined) return denied
        if ((await binaryMeta(path)) !== undefined) return binaryText(path, 'edit_file')
        const tooLarge = await largeText(path, 'edit')
        if (tooLarge !== undefined) return tooLarge
        const current = await fs.read(path)
        if (current === null) return `ERROR: file not found: ${path} (use write_file to create it)`
        const problem = freshness(current, 'editing')
        if (problem !== undefined) return problem
        // edit in LF text, then restore the file's own line endings on the lines that stay
        let content = toLf(current.content)
        let count = 0
        const notes: string[] = []
        for (let i = 0; i < edits.length; i++) {
          const edit = edits[i] as (typeof edits)[number]
          const replaced = smartReplace(
            content,
            toLf(edit.old_string),
            toLf(edit.new_string),
            edit.replace_all === true,
          )
          if (!replaced.ok) {
            return input.edits === undefined
              ? `ERROR: ${replaced.error}`
              : `ERROR: edit ${i + 1} of ${edits.length}: ${replaced.error}`
          }
          content = replaced.content
          count += replaced.count
          if (replaced.note !== undefined) {
            notes.push(edits.length === 1 ? replaced.note : `edit ${i + 1}: ${replaced.note}`)
          }
        }
        content = restoreEols(current.content, content)
        const result = await fs.write(path, content, { ifVersion: current.version })
        if (!result.ok) return conflict(path)
        const bytes = byteLength(content)
        lastRead.set(path, result.version)
        env.change({ path, action: 'edit', version: result.version, bytes })
        const replacements = count === 1 ? '1 replacement' : `${count} replacements`
        const note = notes.length === 0 ? '' : ` Note: ${notes.join('; ')}.`
        if (input.edits === undefined) return `Edited ${path} (${replacements}).${note}`
        const n = edits.length === 1 ? '1 edit' : `${edits.length} edits`
        return `Edited ${path} (${n}, ${replacements}).${note}`
      },
    }),

    move_file: tool({
      description:
        "Move or rename a file (the destination's missing parent directories are created). Refuses to replace an existing file unless overwrite is true (then read the destination first). Files only, not directories.",
      inputSchema: z.object({
        path: pathSchema.describe('Absolute path of the existing file to move'),
        to: z.string().describe('Absolute new path, e.g. /src/new-name.pine'),
        overwrite: z
          .boolean()
          .optional()
          .describe('Replace the destination when it exists (read it first). Default false'),
      }),
      execute: async ({ path: input, to: target, overwrite }): Promise<string> => {
        const resolved = resolvePath(input)
        if (!resolved.ok) return resolved.text
        const dest = resolvePath(target)
        if (!dest.ok) return dest.text
        const from = resolved.path
        const to = dest.path
        if (from === '/' || to === '/') return 'ERROR: invalid path: the path does not name a file'
        if (fs.move === undefined) {
          return 'ERROR: this file system cannot move files; write_file the content to the new path, then delete_file the old one.'
        }
        if (from === to) return 'ERROR: the new path is the same as the old one.'
        // moving away is a delete of the source, moving in is a write of the destination
        const deniedFrom = policy(from, 'delete') ?? policy(from, 'write')
        if (deniedFrom !== undefined) return deniedFrom
        const deniedTo = policy(to, 'write')
        if (deniedTo !== undefined) return deniedTo
        const source = await statOf(from)
        if (source === null) return `ERROR: file not found: ${from}`
        const found = await statOf(to)
        // a case-only rename on a case-insensitive file system finds the source itself; the
        // adapter confirms it is the same file
        const caseOnly =
          found !== null &&
          from.toLowerCase() === to.toLowerCase() &&
          found.version === source.version
        const existing = caseOnly ? null : found
        if (existing !== null) {
          if (overwrite !== true) {
            return `ERROR: ${to} already exists; pick another path, or set overwrite to true to replace it (read it first).`
          }
          const known = lastRead.get(to)
          if (known === undefined) return `ERROR: read ${to} with read_file before overwriting it.`
          if (known !== existing.version) {
            lastRead.set(to, existing.version)
            return `STALE: ${to} changed since you last read it; read it again before overwriting it.`
          }
        }
        // the adapter replaces the destination in the same step: a failed move loses nothing
        const moved = await fs.move(from, to, {
          ifVersion: source.version,
          ...(existing === null ? {} : { overwrite: true }),
        })
        if (!moved.ok) {
          if (moved.reason === 'missing') return `ERROR: file not found: ${from}`
          if (moved.reason === 'exists') {
            return existing === null
              ? `ERROR: ${to} already exists.`
              : `ERROR: this file system cannot replace ${to} by moving; delete_file it first, then move_file again.`
          }
          return conflict(from)
        }
        if (existing !== null) {
          lastRead.delete(to)
          env.change({ path: to, action: 'delete', version: null })
        }
        if (lastRead.get(from) !== undefined) lastRead.set(to, source.version)
        lastRead.delete(from)
        env.change({ path: from, action: 'delete', version: null })
        env.change({ path: to, action: 'create', version: source.version, bytes: source.size })
        return `Moved ${from} to ${to}.`
      },
    }),

    delete_file: tool({
      description: 'Delete a file (read it first).',
      inputSchema: z.object({ path: pathSchema }),
      execute: async ({ path: input }): Promise<string> => {
        const resolved = resolvePath(input)
        if (!resolved.ok) return resolved.text
        const path = resolved.path
        const denied = policy(path, 'delete')
        if (denied !== undefined) return denied
        const binary = await binaryMeta(path)
        const current: { path: string; version: string } | null = binary ?? (await fs.read(path))
        if (current === null) return `ERROR: file not found: ${path}`
        if (binary !== undefined) {
          const known = lastRead.get(path)
          if (known === undefined) return `ERROR: read ${path} with read_file before deleting it.`
          if (known !== binary.version) {
            lastRead.set(path, binary.version)
            return `STALE: ${path} changed since you last read it; read it again before deleting it.`
          }
        } else {
          const problem = freshness(current as FileEntry, 'deleting')
          if (problem !== undefined) return problem
        }
        const result = await fs.delete(path, { ifVersion: current.version })
        if (!result.ok) {
          if (result.reason === 'missing') {
            lastRead.delete(path)
            return `ERROR: file not found: ${path}`
          }
          return conflict(path)
        }
        lastRead.delete(path)
        env.change({ path, action: 'delete', version: null })
        return `Deleted ${path}.`
      },
    }),

    grep: tool({
      description: `Search file contents with a regular expression (JavaScript syntax, matched per line). Modes: outputMode "content" (default; path:line: text, with context lines when asked), "files" (matching paths only, cheapest for "where is X") or "count" (matches per file). Filter files with glob (e.g. "*.ts", "src/**/*.tsx"); ignoreCase for case-insensitive search. Returns at most ${GREP_DEFAULT_LIMIT} entries per call; page with offset/headLimit.`,
      inputSchema: z.object({
        pattern: z.string().describe('Regular expression, e.g. "TODO|FIXME" or "function\\s+\\w+"'),
        prefix: z.string().optional().describe('Only search under this directory. Default: /'),
        glob: z
          .string()
          .optional()
          .describe(
            'Only search files matching this glob, e.g. "*.ts" (any depth) or "src/**/*.tsx"',
          ),
        ignoreCase: z.boolean().optional().describe('Case-insensitive search'),
        outputMode: z
          .enum(['content', 'files', 'count'])
          .optional()
          .describe(
            'content (default): matching lines; files: matching paths only; count: matches per file',
          ),
        context: z
          .number()
          .int()
          .min(0)
          .max(GREP_MAX_CONTEXT)
          .optional()
          .describe('Lines of context before and after each match (content mode)'),
        before: z
          .number()
          .int()
          .min(0)
          .max(GREP_MAX_CONTEXT)
          .optional()
          .describe('Lines before each match (overrides context)'),
        after: z
          .number()
          .int()
          .min(0)
          .max(GREP_MAX_CONTEXT)
          .optional()
          .describe('Lines after each match (overrides context)'),
        headLimit: z
          .number()
          .int()
          .min(1)
          .max(GREP_MAX_LIMIT)
          .optional()
          .describe(`Entries to return (matches, files or counts). Default ${GREP_DEFAULT_LIMIT}`),
        offset: z.number().int().min(0).optional().describe('Entries to skip (for paging)'),
      }),
      execute: async (input): Promise<string> => {
        let pattern = input.pattern
        // a leading inline flag group, (?i) / (?s) / (?m), is the model's habit from other engines
        let flags = ''
        const inline = /^\(\?([ims]+)\)/.exec(pattern)
        if (inline !== null) {
          flags = [...new Set(inline[1])].join('')
          pattern = pattern.slice(inline[0].length)
        }
        if (input.ignoreCase === true && !flags.includes('i')) flags += 'i'
        // no catastrophic backtracking: the event loop must never freeze on a model's pattern.
        // A linear-time engine (ripgrep) needs no gate; the in-process engine does.
        const linear = fs.grep !== undefined && (await fs.grepEngine?.()) === 'linear'
        const trimmed = trimLinePattern(pattern)
        const unsafe = unsafePatternReason(trimmed)
        if (!linear) {
          if (unsafe !== undefined) {
            return `ERROR: invalid pattern: ${unsafe}. ${GREP_PATTERN_RULE}`
          }
          pattern = trimmed
        }
        let regex: RegExp
        // the only regex this process may execute (offset hint, list+read scan): gated, trimmed
        let inProcess: RegExp | undefined
        try {
          regex = new RegExp(pattern, flags)
          if (unsafe === undefined) {
            inProcess = pattern === trimmed ? regex : new RegExp(trimmed, flags)
          }
        } catch (error) {
          const text = errorText(error)
          const hint = /\(\?[^:=!<]/.test(pattern)
            ? ' Inline flag groups are only accepted at the very start of the pattern: (?i), (?s), (?m).'
            : ''
          return `ERROR: invalid pattern: ${text}.${hint}`
        }
        let glob: string | undefined
        let globTest: ((relative: string) => boolean) | undefined
        if (input.glob !== undefined && input.glob.trim() !== '') {
          glob = normalizeGlobInput(input.glob)
          const compiled = compileGlob(glob)
          if (!compiled.ok) return `ERROR: invalid glob: ${compiled.error}`
          globTest = (relative) => compiled.test(relative)
        }
        const resolved = resolvePath(input.prefix ?? '/')
        if (!resolved.ok) return resolved.text
        const root = resolved.path
        if (isUnderAnyFolded(root, env.hidden)) return 'No matches.'
        const mode = input.outputMode ?? 'content'
        const limit = Math.min(input.headLimit ?? GREP_DEFAULT_LIMIT, GREP_MAX_LIMIT)
        const offset = input.offset ?? 0
        const found = await search(root, regex, inProcess, {
          literal: isLiteralPattern(pattern) && flags === '' ? pattern : undefined,
          glob,
          globTest,
          perFile: mode === 'files' ? 1 : undefined,
          // one more than the page, so "more exists" is known; counts need everything
          need: mode === 'count' ? undefined : offset + limit + 1,
          budget: mode === 'count' ? GREP_COUNT_BUDGET : undefined,
        })
        if (found.error !== undefined) return found.error
        if (found.hits.length === 0) return 'No matches.'
        const page = { offset, limit, complete: found.complete }
        if (mode === 'files') {
          return renderEntries([...new Set(found.hits.map((h) => h.path))], 'files', page)
        }
        if (mode === 'count') {
          const counts = new Map<string, number>()
          for (const hit of found.hits) counts.set(hit.path, (counts.get(hit.path) ?? 0) + 1)
          const lines = [...counts].map(([path, n]) => `${path}:${n}`)
          const total = found.hits.length
          const tail = found.complete
            ? `${total} ${total === 1 ? 'match' : 'matches'} in ${counts.size} ${counts.size === 1 ? 'file' : 'files'}`
            : `counts are partial: the search stopped after ${total} matches; narrow with glob or prefix`
          return renderEntries(lines, 'files', page, `(${tail}.)`)
        }
        const before = input.before ?? input.context ?? 0
        const after = input.after ?? input.context ?? 0
        const matcher = inProcess === undefined ? undefined : statelessPattern(inProcess)
        const window = found.hits.slice(offset, offset + limit)
        if (window.length === 0) {
          return `No more matches (offset ${offset} is past the ${found.hits.length} found).`
        }
        const out: string[] = []
        const cut = (hit: GrepHit): string => {
          if (hit.text.length <= GREP_LINE_CHARS) return `${hit.path}:${hit.line}: ${hit.text}`
          // a cut line names where the match is, so read_file can reach it (charOffset)
          const at = matcher?.exec(hit.text.slice(0, GREP_SCAN_CHARS))?.index
          const where = at === undefined ? '' : ` (match at charOffset=${at})`
          return `${hit.path}:${hit.line}: ${hit.text.slice(0, GREP_LINE_CHARS)} …${where}`
        }
        if (before === 0 && after === 0) {
          for (const hit of window) out.push(cut(hit))
        } else {
          const byFile = new Map<string, GrepHit[]>()
          for (const hit of window) byFile.set(hit.path, [...(byFile.get(hit.path) ?? []), hit])
          for (const [path, fileHits] of byFile) {
            const entry = await fs.read(path)
            if (entry === null) {
              for (const hit of fileHits) out.push(cut(hit))
              continue
            }
            const lines = splitLines(entry.content)
            const byLine = new Map(fileHits.map((h) => [h.line, h]))
            let end = 0 // last line already printed in this file
            let opened = false
            for (const hit of fileHits) {
              const from = Math.max(1, hit.line - before)
              const to = Math.min(lines.length, hit.line + after)
              if ((!opened || from > end + 1) && out.length > 0) out.push('--')
              opened = true
              for (let n = Math.max(from, end + 1); n <= to; n++) {
                const text = lines[n - 1] as string
                const match = byLine.get(n)
                if (match !== undefined) out.push(cut(match))
                else
                  out.push(
                    `${path}-${n}- ${text.length > GREP_LINE_CHARS ? `${text.slice(0, GREP_LINE_CHARS)} …` : text}`,
                  )
              }
              end = Math.max(end, to)
            }
          }
        }
        const more = found.hits.length > offset + window.length
        const range = `${offset + 1}-${offset + window.length}`
        if (more) {
          out.push(
            `(Showing matches ${range}. More exist: pass offset=${offset + window.length} to continue, raise headLimit (max ${GREP_MAX_LIMIT}), or narrow with glob, prefix or a more specific pattern.)`,
          )
        } else if (offset > 0) {
          out.push(
            found.complete
              ? `(Showing matches ${range} of ${found.hits.length}.)`
              : `(Showing matches ${range}.)`,
          )
        } else if (!found.complete) {
          out.push(
            '(The search was cut short; narrow it with glob, prefix or a more specific pattern.)',
          )
        }
        return out.join('\n')
      },
    }),
    glob: tool({
      description: `Find files by glob pattern (**, *, ?, [abc], {a,b}; e.g. "src/**/*.ts"), newest first when known, at most ${GLOB_MAX_RESULTS}. path is the directory to search (default /); the pattern is relative to it. Dotfiles match only patterns that name them.`,
      inputSchema: z.object({
        pattern: z.string().describe('Glob pattern, relative to path, e.g. **/*.{ts,tsx}'),
        path: z.string().optional().describe('Directory to search. Default: /'),
      }),
      execute: async ({ pattern, path }): Promise<string> => {
        const resolved = resolvePath(path ?? '/')
        if (!resolved.ok) return resolved.text
        const root = resolved.path
        const compiled = compileGlob(pattern)
        if (!compiled.ok) return `ERROR: invalid pattern: ${compiled.error}`
        if (isUnderAnyFolded(root, env.hidden)) return 'No files match.'
        const prefix = dirPrefix(root)
        const relative = (file: FileMeta): string => file.path.slice(prefix.length)
        const visible = (file: FileMeta): boolean =>
          file.path.startsWith(prefix) && isUnder(file.path, root) && listed(file.path, root)
        let files: FileMeta[] | undefined
        if (fs.glob !== undefined) {
          const raw = await fs.glob(pattern, { prefix, limit: GLOB_FAST_PATH_LIMIT })
          // a full budget may have been used up by hidden paths: fall back to the full scan
          if (raw.length < GLOB_FAST_PATH_LIMIT) files = raw.filter(visible)
        }
        if (files === undefined) {
          files = (await fs.list(prefix)).filter(
            (file) => visible(file) && compiled.test(relative(file)),
          )
        }
        if (files.length === 0) return 'No files match.'
        const sorted = [...files]
        if (sorted.every((file) => file.updatedAt !== undefined)) {
          sorted.sort(
            (a, b) =>
              (b.updatedAt as number) - (a.updatedAt as number) ||
              (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
          )
        } else {
          sorted.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        }
        const lines = sorted.slice(0, GLOB_MAX_RESULTS).map((file) => file.path)
        if (sorted.length > GLOB_MAX_RESULTS) {
          lines.push(
            `(Showing ${GLOB_MAX_RESULTS} of ${sorted.length} matches; narrow the pattern.)`,
          )
        }
        return lines.join('\n')
      },
    }),
  }

  /** A page of `items` as lines plus the paging footer. */
  function renderEntries(
    items: string[],
    unit: 'files',
    page: { offset: number; limit: number; complete: boolean },
    tail?: string,
  ): string {
    const { offset, limit } = page
    const shown = items.slice(offset, offset + limit)
    if (shown.length === 0) {
      return `No more ${unit} (offset ${offset} is past the ${items.length} found).`
    }
    const out = [...shown]
    const last = offset + shown.length
    if (items.length > last) {
      out.push(
        `(Showing ${unit} ${offset + 1}-${last}. More exist: pass offset=${last} to continue, raise headLimit (max ${GREP_MAX_LIMIT}), or narrow with glob, prefix or a more specific pattern.)`,
      )
    } else if (offset > 0) {
      out.push(`(Showing ${unit} ${offset + 1}-${last} of ${items.length}.)`)
    } else if (!page.complete && tail === undefined) {
      out.push(
        '(The search was cut short; narrow it with glob, prefix or a more specific pattern.)',
      )
    }
    if (tail !== undefined) out.push(tail)
    return out.join('\n')
  }

  /**
   * Visible hits under `root`, sorted by path and line. `need` caps the scan (stop once that many
   * hits are known); `complete` says every match is in the result.
   */
  async function search(
    root: string,
    regex: RegExp,
    inProcess: RegExp | undefined,
    opts: {
      literal: string | undefined
      glob: string | undefined
      globTest: ((relative: string) => boolean) | undefined
      perFile: number | undefined
      need: number | undefined
      budget: number | undefined
    },
  ): Promise<{ hits: GrepHit[]; complete: boolean; error?: string }> {
    const prefix = dirPrefix(root)
    const need = opts.need ?? Number.POSITIVE_INFINITY
    const perFile = opts.perFile ?? Number.POSITIVE_INFINITY
    const visible = (hit: GrepHit): boolean =>
      isUnder(hit.path, root) &&
      listed(hit.path, root) &&
      (opts.globTest === undefined || opts.globTest(hit.path.slice(prefix.length)))
    // the adapter's fast path with a larger budget; hidden/unlisted hits are filtered out
    if (fs.grep !== undefined) {
      const budget = Math.max(opts.budget ?? GREP_FAST_PATH_HITS, Number.isFinite(need) ? need : 0)
      const raw = await fs.grep(regex, {
        prefix,
        maxHits: budget,
        ...(opts.perFile === undefined ? {} : { maxPerFile: opts.perFile }),
        ...(opts.glob === undefined ? {} : { glob: opts.glob }),
      })
      const counts = new Map<string, number>()
      const hits = raw.filter(visible).filter((hit) => {
        const n = (counts.get(hit.path) ?? 0) + 1
        counts.set(hit.path, n)
        return n <= perFile
      })
      // complete result, or enough visible hits: done; otherwise hidden hits used up the budget
      if (raw.length < budget) return { hits, complete: true }
      if (hits.length >= need) return { hits: hits.slice(0, need), complete: false }
      if (opts.budget !== undefined) return { hits, complete: false }
    }
    // the list+read scan runs the pattern in this process: only a gated pattern may
    if (inProcess === undefined && opts.literal === undefined) {
      const reason = unsafePatternReason(trimLinePattern(regex.source)) ?? 'unsupported pattern'
      return {
        hits: [],
        complete: true,
        error: `ERROR: invalid pattern: ${reason}. ${GREP_PATTERN_RULE}`,
      }
    }
    const line = statelessPattern(inProcess ?? regex)
    // a pattern without metacharacters is a plain substring search; each line is scanned up to
    // GREP_SCAN_CHARS characters
    const matches = (text: string): boolean => {
      const head = text.length > GREP_SCAN_CHARS ? text.slice(0, GREP_SCAN_CHARS) : text
      return opts.literal === undefined ? line.test(head) : head.includes(opts.literal)
    }
    const hits: GrepHit[] = []
    const files: FileMeta[] = (await fs.list(prefix)).filter(
      (file) =>
        isUnder(file.path, root) &&
        listed(file.path, root) &&
        (opts.globTest === undefined || opts.globTest(file.path.slice(prefix.length))),
    )
    const deadline = Date.now() + GREP_SCAN_BUDGET_MS
    const cap = opts.budget ?? Number.POSITIVE_INFINITY
    for (const file of files) {
      if (file.binary === true) continue
      if (Date.now() > deadline) return { hits, complete: false }
      const entry = await fs.read(file.path)
      if (entry === null) continue
      const lines = splitLines(entry.content)
      let inFile = 0
      for (let i = 0; i < lines.length; i++) {
        if (!matches(lines[i] as string)) continue
        hits.push({ path: file.path, line: i + 1, text: lines[i] as string })
        if (hits.length >= need) return { hits, complete: false }
        if (hits.length >= cap) return { hits, complete: false }
        if (++inFile >= perFile) break
      }
    }
    return { hits, complete: true }
  }

  const selected: Record<string, Tool> = {}
  for (const name of names) selected[name] = guarded(name, all[name])
  return selected

  /** Wrap `execute` so adapter exceptions become model-readable text (`onAdapterError`). */
  function guarded(name: FileToolName, base: Tool): Tool {
    const execute = base.execute as ((input: unknown, options: unknown) => unknown) | undefined
    if (execute === undefined) return base
    return withToolExecute(base, async (input: unknown, options: unknown): Promise<unknown> => {
      try {
        return await execute(input, options)
      } catch (error) {
        const raw = (input as { path?: unknown; prefix?: unknown } | null) ?? {}
        const given = typeof raw.path === 'string' ? raw.path : raw.prefix
        const normalized = typeof given === 'string' ? normalizePath(given) : undefined
        const path =
          normalized?.ok === true ? normalized.path : typeof given === 'string' ? given : '/'
        const mapped = env.onAdapterError
          ? env.onAdapterError(error, { tool: name, path })
          : defaultAdapterError(error)
        if (mapped === undefined) throw error
        return mapped
      }
    })
  }
}
