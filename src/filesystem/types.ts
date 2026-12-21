/**
 * The `FileSystem` contract (spec 08 §1), the `ToolOutputStore` service (spec 08 §2) and the
 * options of the `filesystem()` plugin.
 *
 * @see docs/specs/08-filesystem-plugin.md
 */
import type { HarnessContext } from '../index.ts'
import type { CheckpointStore } from './checkpoints.ts'

/**
 * Metadata of one file.
 *
 * @see docs/specs/08-filesystem-plugin.md#1-contract
 */
export interface FileMeta {
  /** Normalized absolute POSIX path (`/src/main.pine`). */
  path: string
  /** Opaque; changes iff the content changes (use {@link contentVersion}). */
  version: string
  /** Size of the content in UTF-8 bytes. */
  size: number
  /** Last modification time (ms since epoch), when the adapter knows it. */
  updatedAt?: number
  /**
   * `true` for a binary file (not valid UTF-8 text): `read` does not handle it, use
   * {@link FileSystem.readBytes}. `size` is then the length in bytes. Absent for text.
   */
  binary?: boolean
  /** IANA media type when the adapter knows it (e.g. an object store); the plugin detects it otherwise. */
  mediaType?: string
  /**
   * `true` for a text file over the adapter's whole-file text limit: it is listed and has a
   * `size`, but {@link FileSystem.read} refuses it; read it by line range with
   * {@link FileSystem.readRange} (`read_file` with `offset` / `limit`).
   */
  large?: boolean
}

/**
 * A window of lines of a text file ({@link FileSystem.readRange}).
 *
 * @see docs/specs/08-filesystem-plugin.md#8-node-adapter
 */
export interface FileRange {
  path: string
  /** Version of the whole file (same rules as {@link FileMeta.version}). */
  version: string
  /** Size of the whole file in bytes. */
  size: number
  /** The lines `startLine`..`endLine`, joined with `\n` (a `\r` before a break is kept). */
  content: string
  /** 1-based number of the first line of `content`. */
  startLine: number
  /** 1-based number of the last line of `content` (`startLine - 1` when empty). */
  endLine: number
  /** Whether lines remain after `endLine`. */
  hasMore: boolean
  /** Number of lines of the whole file, when the read reached its end (`hasMore` is false). */
  totalLines?: number
}

/**
 * A file with its text content.
 *
 * @see docs/specs/08-filesystem-plugin.md#1-contract
 */
export interface FileEntry extends FileMeta {
  /** UTF-8 text. */
  content: string
}

/**
 * A file with its raw bytes ({@link FileSystem.readBytes}).
 *
 * @see docs/specs/08-filesystem-plugin.md#12-binary-files-and-images
 */
export interface BinaryFile {
  bytes: Uint8Array
  meta: FileMeta
  /** IANA media type when the adapter knows it. */
  mediaType?: string
}

/**
 * One entry of {@link FileSystem.versions}: a past (or the current) state of a file.
 *
 * @see docs/specs/08-filesystem-plugin.md#14-version-history-optional
 */
export interface FileVersion {
  /** The version string the file had (same rules as {@link FileMeta.version}). */
  version: string
  /** Size of the content then, in bytes. */
  size: number
  /** When this state was written (ms since epoch), when the adapter knows it. */
  updatedAt?: number
  /** `true` when the state was a binary file (read it with {@link FileSystem.readVersion}). */
  binary?: boolean
  /** IANA media type kept for that state, when the adapter keeps one. */
  mediaType?: string
  /** Who wrote it: the `author` hint of `write` / `writeBytes`, when the adapter keeps it. */
  author?: string
}

/**
 * Result of {@link FileSystem.write}. `'conflict'`: `ifVersion` was a string that does not match
 * (or the file is missing); `'exists'`: `ifVersion` was `null` and the file exists.
 *
 * @see docs/specs/08-filesystem-plugin.md#1-contract
 */
export type WriteResult =
  | { ok: true; version: string }
  | { ok: false; reason: 'conflict' | 'exists'; currentVersion?: string }

/**
 * Result of {@link FileSystem.delete}.
 *
 * @see docs/specs/08-filesystem-plugin.md#1-contract
 */
export type DeleteResult =
  { ok: true } | { ok: false; reason: 'missing' | 'conflict'; currentVersion?: string }

/**
 * Result of {@link FileSystem.move}. `'missing'`: `from` does not exist; `'exists'`: `to` exists
 * (a move never overwrites); `'conflict'`: `ifVersion` does not match the version of `from`.
 *
 * @see docs/specs/08-filesystem-plugin.md#1-contract
 */
export type MoveResult =
  { ok: true } | { ok: false; reason: 'missing' | 'exists' | 'conflict'; currentVersion?: string }

/**
 * One grep match.
 *
 * @see docs/specs/08-filesystem-plugin.md#1-contract
 */
export interface GrepHit {
  path: string
  /** 1-based line number. */
  line: number
  /** The matching line (without the line break). */
  text: string
}

/**
 * Options of the optional `FileSystem.grep` fast path. Every field is optional and an adapter may
 * ignore any of them except `prefix`: the `grep` tool filters and caps the hits again.
 *
 * @see docs/specs/08-filesystem-plugin.md#1-contract
 */
export interface GrepOptions {
  /** Only files whose path starts with this prefix (a directory prefix ending in `/`). */
  prefix?: string
  /** At most this many hits in total. */
  maxHits?: number
  /** At most this many hits per file (the `files` output mode asks for 1). */
  maxPerFile?: number
  /**
   * Only files matching this glob (the `glob` tool's syntax), relative to `prefix`. A pattern
   * without a `/` has already been prefixed with `**` /, so it matches at any depth.
   */
  glob?: string
}

/**
 * The storage contract of the filesystem plugin. Implement it for any backend (JSON file,
 * Postgres, S3, a sandbox disk) and check it with `fileSystemConformance` from
 * `eharness/testing`.
 *
 * Paths are normalized absolute POSIX paths (the plugin normalizes with {@link normalizePath}
 * before calling the adapter). Text only (UTF-8).
 *
 * @example
 * ```ts
 * const fs: FileSystem = inMemoryFs({ seed: { '/README.md': '# Hello\n' } })
 * await fs.write('/a.md', 'x', { ifVersion: null }) // create only
 * ```
 * @see docs/specs/08-filesystem-plugin.md#1-contract
 */
export interface FileSystem {
  /** `null` if missing. */
  read(path: string): Promise<FileEntry | null>
  /**
   * Write text. `ifVersion`: string → only if the current version matches; `null` → only if the
   * file does not exist; `undefined` → unconditional.
   */
  write(
    path: string,
    content: string,
    opts?: { ifVersion?: string | null; author?: string },
  ): Promise<WriteResult>
  /** Delete a file. `ifVersion` → only if the current version matches. */
  delete(path: string, opts?: { ifVersion?: string }): Promise<DeleteResult>
  /**
   * Files whose path starts with `prefix` (default `'/'`), recursive, sorted by path (code unit
   * order). The plugin passes directory prefixes ending in `/` (or `'/'`).
   */
  list(prefix?: string): Promise<FileMeta[]>
  /** Optional fast path; the plugin falls back to `list` when absent. */
  stat?(path: string): Promise<FileMeta | null>
  /**
   * Optional fast path; the plugin falls back to `list` + `read` when absent. Hits sorted by
   * path, then line; at most `maxHits`.
   */
  grep?(pattern: RegExp, opts?: GrepOptions): Promise<GrepHit[]>
  /**
   * Optional: which regular expression engine `grep` runs. `'linear'` (a linear-time engine such
   * as ripgrep or RE2) makes the plugin skip its safe-subset check for model patterns;
   * `'backtracking'` (the default when absent) keeps it. An adapter reporting `'linear'` must still
   * guard its own fallback paths (see `unsafePatternReason`).
   */
  grepEngine?(): Promise<'linear' | 'backtracking'>
  /**
   * Optional fast path for the `glob` tool (since 0.5); the plugin falls back to `list` + its own
   * matcher when absent. `pattern` is relative to `prefix` (a directory prefix ending in `/`) and
   * uses the `glob` syntax (`**`, `*`, `?`, `[abc]`, `{a,b}`; dotfiles only matched by segments
   * that start with a literal `.`). Returns the matching files (any order; the tool sorts), at
   * most `limit`; the tool filters hidden paths itself.
   */
  glob?(pattern: string, opts: { prefix: string; limit: number }): Promise<FileMeta[]>
  /**
   * Optional atomic rename of one file: `to` gets the content (and therefore the version) of
   * `from`, and `from` is removed, in one step. Never overwrites `to` unless `overwrite` is true (then `to` is
   * replaced in the same step, never deleted first; an adapter that ignores `overwrite` answers
   * `'exists'` and the tool refuses). `ifVersion` → only if the
   * version of `from` matches. Callers fall back to write + delete when absent (the memory plugin
   * does, spec 14 §6).
   */
  move?(
    from: string,
    to: string,
    opts?: { ifVersion?: string; overwrite?: boolean },
  ): Promise<MoveResult>
  /**
   * Optional (binary files, spec 08 §12): the raw bytes of a file, text or binary. `null` if
   * missing. `meta.version` follows the same rules as for text (`bytesVersion`; for valid UTF-8
   * text it equals `contentVersion` of the text). Without it the plugin handles text only.
   */
  readBytes?(path: string): Promise<BinaryFile | null>
  /**
   * Optional: read at most `limit` lines of a text file starting at line `offset` (1-based)
   * without loading the rest, so files over the whole-file limit stay readable. `null` if
   * missing; throws for a binary file. Without it `read_file` cannot show a {@link FileMeta.large}
   * file.
   */
  readRange?(path: string, opts: { offset: number; limit: number }): Promise<FileRange | null>
  /**
   * Optional (binary files): write raw bytes with the same `ifVersion` rules and results as
   * {@link FileSystem.write}; the version is computed from the bytes. Bytes that are valid UTF-8
   * text are stored as a text file. `mediaType` is the declared IANA media type: an
   * adapter that can keep it (a database column, object metadata) returns it as
   * `FileMeta.mediaType` / `BinaryFile.mediaType` afterwards, also for text (`text/csv`), until the
   * file is written again without one; adapters that cannot may ignore it (the plugin then
   * detects the type from the bytes and the path).
   */
  writeBytes?(
    path: string,
    bytes: Uint8Array,
    opts?: { ifVersion?: string | null; mediaType?: string; author?: string },
  ): Promise<WriteResult>
  /**
   * Optional (version history, spec 08 §14): the states of a file, newest first (the
   * first entry is the current state), one entry per content change (a write of the same content
   * adds none). `[]` for a path that never existed. Adapters that keep history may keep it after a
   * delete, so a deleted file can be restored. Without it an app cannot list versions.
   */
  versions?(path: string): Promise<FileVersion[]>
  /**
   * Optional (with {@link FileSystem.versions}): the content of one listed version, as
   * {@link FileEntry} for text or {@link BinaryFile} for a binary state; `null` when that version
   * is unknown or was pruned. A restore is an ordinary `write` / `writeBytes` of this content.
   */
  readVersion?(path: string, version: string): Promise<FileEntry | BinaryFile | null>
}

/**
 * The path rules the file tools apply, as a service (spec 08 §2): other plugins (for example
 * `code()`) use it so a sync in or out of the file system honours the same hidden, read-only,
 * extension and undeletable rules as `write_file` and `delete_file`. Paths are normalized
 * absolute paths; folding and prefix rules are the ones of the tools.
 */
export interface FilePolicy {
  /** Hidden from the model (`hiddenPrefixes`, the skills root when hidden). */
  isHidden(path: string): boolean
  /** Read-only (`readonlyPrefixes`, the `toolOutputs` directory). Hidden paths are not implied. */
  isReadonly(path: string): boolean
  /** Whether a write may use this path's extension (`allowedExtensions`; true when unset). */
  extensionAllowed(path: string): boolean
  /** Whether `isUndeletable` forbids deleting the path. */
  isUndeletable(path: string): boolean
}

/**
 * The `toolOutputs` service: stores full tool outputs for `toolOutput.strategy: 'evict'`
 * (spec 09 §4).
 *
 * @see docs/specs/08-filesystem-plugin.md#2-plugin
 */
export interface ToolOutputStore {
  /** Store a full tool output; returns the path the model can read with `read_file`. */
  put(toolCallId: string, text: string): Promise<string>
}

/**
 * The `toolMedia` service: keeps the media bytes (screenshots, audio) of MCP-style tool results
 * outside the stored messages (spec 09 §4, spec 08 §2). Needs a file system with `writeBytes` and
 * `readBytes`; without them `put` returns `null` and the media stay in the output.
 *
 * @see docs/specs/08-filesystem-plugin.md#2-plugin
 */
export interface ToolMediaStore {
  /**
   * Write one media file to `<dir>/<session>-<toolCallId>-<index>.<ext>` and drop the oldest files
   * of that session beyond `keep` (best effort). `null` when the adapter cannot hold binary files.
   */
  put(
    sessionId: string,
    toolCallId: string,
    index: number,
    bytes: Uint8Array,
    mediaType: string,
  ): Promise<{ path: string; version: string; bytes: number } | null>
  /** The stored file, or `null` when it is missing (expired or deleted). */
  read(path: string): Promise<{ bytes: Uint8Array; version: string } | null>
}

/** Names of the file tools. */
export type FileToolName =
  | 'list_files'
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'move_file'
  | 'delete_file'
  | 'grep'
  | 'glob'

/**
 * Payload of the `data-filesystem.change` part, written on every mutation (`id` = path).
 *
 * @see docs/specs/08-filesystem-plugin.md#5-data-part
 */
export interface FileChangeData {
  path: string
  action: 'create' | 'write' | 'edit' | 'delete'
  /** New version; `null` after a delete. */
  version: string | null
  /** New size in UTF-8 bytes (absent after a delete). */
  bytes?: number
}

/**
 * Options of {@link filesystem}.
 *
 * @see docs/specs/08-filesystem-plugin.md#2-plugin
 */
export interface FilesystemOptions {
  /**
   * Adapter instance, or a resolver called once per session at session open (e.g. one fs per
   * session/project).
   */
  fs: FileSystem | ((ctx: HarnessContext) => FileSystem | Promise<FileSystem>)
  /** Autoload skills from this fs (spec 07 §8). */
  skills?: { root: string; refresh?: 'session' | 'turn'; hideSkillsRoot?: boolean }
  /** Allowed extensions for writes (e.g. `['.md', '.pine']`). Default: any. */
  allowedExtensions?: string[]
  /** Read-only prefixes (writes/deletes rejected). */
  readonlyPrefixes?: string[]
  /** Hidden prefixes (invisible to all file tools). The skills root is added when `hideSkillsRoot`. */
  hiddenPrefixes?: string[]
  /** Files that may be edited but never deleted. */
  isUndeletable?: (path: string) => boolean
  /** Max characters returned by `read_file` per call. Default 50_000. */
  maxReadChars?: number
  /**
   * What `read_file` shows the model for binary files (spec 08 §12); needs an adapter with
   * `readBytes`. Other binaries give an `ERROR:` text.
   */
  media?: {
    /** Show PNG/JPEG/GIF/WebP images to the model. Default true. */
    images?: boolean
    /** Send PDFs as file parts (the provider must accept them). Default false. */
    pdf?: boolean
    /** Largest image/PDF in bytes. Default 5 MB (5_242_880). */
    maxBytes?: number
  }
  /** Which tools to expose. Default all. */
  tools?: FileToolName[]
  /**
   * Maps an exception thrown by an adapter method (`read`, `write`, `list`, …) to the text the
   * model reads. Default: `ERROR: <message>` (a leading `Error: ` is dropped), so it reads like
   * any other expected failure. Return `undefined` to rethrow (an ordinary tool error).
   */
  onAdapterError?: (
    error: unknown,
    info: { tool: FileToolName; path: string },
  ) => string | undefined
  /**
   * The `toolOutputs` service (evicted tool outputs, spec 09 §4). Default
   * `{ dir: '/.eharness/tool-outputs' }`; `false` disables the service.
   */
  toolOutputs?: false | { dir?: string }
  /**
   * The `toolMedia` service (media of MCP tool results kept as files instead of base64 in the
   * messages, spec 09 §4). Default `{ dir: '/.eharness/tool-media', keep: 20 }` (`keep`: files of
   * one session that stay); `false` disables it. Needs `writeBytes` / `readBytes` on the adapter.
   */
  toolMedia?: false | { dir?: string; keep?: number }
  /**
   * Record the content of a file before the first change of each turn (`write_file`,
   * `edit_file`, `delete_file`, and any other writer going through the `fs` service) so the app
   * can undo it with `rewindFiles` (spec 08 §11). The turn key is the id of the turn's user
   * message, or the turn id when the turn has none. Default: off.
   */
  checkpoints?: CheckpointStore
}
