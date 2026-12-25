// Turns one finished tool call into events. No Claude Code imports: another
// harness can feed the same shapes. Paths and line numbers only: file text in a
// tool's result is counted here and never kept.

import { parseMatches, shellAccesses, type Access } from './shell'

export type Op = 'read' | 'search' | 'edit' | 'create' | 'delete'

export type CodeEvent = {
  ts: number
  harness: string
  session: string
  /** `main`, or the subagent's id. */
  agent: string
  /** Absolute. */
  path: string
  op: Op
  /** 1-based and inclusive; both null when the tool names no lines. */
  first_line: number | null
  last_line: number | null
  ok: boolean
}

export type Call = { tool: string; agentId?: string | undefined; [arg: string]: unknown }
export type Outcome = { deny?: unknown; isError?: unknown; result?: unknown }
export type Context = {
  ts: number
  harness: string
  session: string
  /** The folder relative paths start from; without it they are skipped. */
  cwd?: string | null
  /** Lines in each file `unmeasured` asked about, by absolute path. */
  lines?: ReadonlyMap<string, number>
}

type Range = [first: number, last: number]
type Fields = Record<string, unknown>

const fields = (value: unknown): Fields =>
  typeof value === 'object' && value !== null ? (value as Fields) : {}
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null

/** The lines a hunk changed, without its context lines, in the new file's numbering. */
function changedLines(hunk: Fields): Range | null {
  let line = count(hunk.newStart)
  if (line === null || !Array.isArray(hunk.lines)) return null
  let first: number | null = null
  let last = 0
  for (const text of hunk.lines) {
    const mark = String(text)[0]
    if (mark === '\\') continue // "\ No newline at end of file"
    if (mark === '+' || mark === '-') {
      first ??= line
      last = line
    }
    if (mark !== '-') line += 1
  }
  return first === null ? null : [Math.max(1, first), Math.max(1, last)]
}

function readRange(call: Call, result: Fields): Range | null {
  const file = fields(result.file)
  const start = count(file.startLine) ?? count(call.offset)
  const lines = count(file.numLines) ?? count(call.limit)
  if (start === null || !lines) return null
  return [Math.max(1, start), Math.max(1, start) + lines - 1]
}

const isOk = (outcome: Outcome): boolean =>
  outcome.deny === undefined && outcome.isError !== true && fields(outcome.result).staged !== true

/** `path` from `cwd`, without `.` and `..`; null when relative to nowhere. */
function resolve(path: string, cwd: string | null | undefined): string | null {
  if (path === '' || (!path.startsWith('/') && !cwd)) return null
  const parts: string[] = []
  for (const part of (path.startsWith('/') ? path : `${cwd}/${path}`).split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** What a Bash call got to, by absolute path. None when its output was not all shown. */
function bashAccesses(call: Call, outcome: Outcome, cwd: string | null | undefined): Access[] {
  const result = fields(outcome.result)
  if (!isOk(outcome) || typeof call.command !== 'string' || result.interrupted === true || result.backgroundTaskId !== undefined) return []
  const isCut = result.persistedOutputPath !== undefined || result.unsavedOutputNote !== undefined
  const stdout = typeof result.stdout === 'string' && !isCut ? result.stdout : null
  return shellAccesses(call.command, stdout).flatMap(access => {
    const path = resolve(access.path, cwd)
    return path === null || (isCut && access.op === 'read') ? [] : [{ ...access, path }]
  })
}

/** Files whose number of lines says which lines the call read (`tail -5`, `cat`). */
export function unmeasured(call: Call, outcome: Outcome, cwd: string | null): string[] {
  if (call.tool !== 'Bash') return []
  const reads = bashAccesses(call, outcome, cwd).filter(({ op, to }) => op === 'read' && to === null)
  return [...new Set(reads.map(({ path }) => path))]
}

/** The lines an access stands for in a file of `total` lines; undefined when that is not sure. */
function rangeOf({ from, to }: Access, total: number | undefined): Range | null | undefined {
  if (from === null) return null
  if (total === undefined) {
    if (from > 0 && to !== null) return [from, to]
    return from === 1 ? null : undefined
  }
  const first = from < 0 ? Math.max(1, total + from + 1) : from
  const last = Math.min(total, to ?? total)
  return first > last ? (total === 0 ? null : undefined) : [first, last]
}

const hunkRanges = (hunks: unknown): Range[] =>
  Array.isArray(hunks) ? hunks.map(hunk => changedLines(fields(hunk))).filter(range => range !== null) : []

/** The events of one call: an edit gives one per hunk. Tools not covered give none. */
export function toEvents(call: Call, outcome: Outcome, context: Context): CodeEvent[] {
  const ok = isOk(outcome)
  const result = fields(outcome.result)
  const event = (path: string, op: Op, range: Range | null, isDone = ok): CodeEvent => ({
    ts: context.ts,
    harness: context.harness,
    session: context.session,
    agent: call.agentId ?? 'main',
    path,
    op,
    first_line: range?.[0] ?? null,
    last_line: range?.[1] ?? null,
    ok: isDone,
  })
  const edits = (path: string, op: Op, hunks: unknown): CodeEvent[] => {
    const ranges = hunkRanges(hunks)
    return ranges.length > 0 ? ranges.map(range => event(path, op, range)) : [event(path, op, null)]
  }
  const searches = (found: readonly Access[]): CodeEvent[] =>
    found.flatMap(access => {
      const path = resolve(access.path, context.cwd)
      return path === null ? [] : [event(path, 'search', rangeOf(access, undefined) ?? null)]
    })

  const given = call.tool === 'NotebookEdit' ? call.notebook_path : call.file_path
  const path = typeof given === 'string' ? resolve(given, context.cwd) : null
  switch (call.tool) {
    case 'Read':
      return path === null ? [] : [event(path, 'read', ok ? readRange(call, result) : null)]
    case 'Edit':
      return path === null ? [] : edits(path, 'edit', ok ? result.structuredPatch : null)
    case 'Write': {
      if (path === null) return []
      if (!ok || result.type !== 'create') return edits(path, 'edit', ok ? result.structuredPatch : null)
      const total = lineTotal(call, outcome)
      return [event(path, 'create', total ? [1, total] : null)]
    }
    case 'NotebookEdit':
      return path === null ? [] : [event(path, 'edit', null, ok && !result.error)]
    case 'Grep':
    case 'Glob': {
      if (!ok) return []
      const names = Array.isArray(result.filenames) ? result.filenames.filter(name => typeof name === 'string') : []
      const isContent = result.mode === 'content' && typeof result.content === 'string'
      return searches(parseMatches(isContent ? String(result.content) : names.join('\n'), null, !isContent, isContent))
    }
    case 'Bash': {
      const diff = fields(result.bashEditDiff)
      // A shared diff may hold what another command running then has changed
      const changed = ok && diff.shared !== true && Array.isArray(diff.files) ? diff.files.map(fields) : []
      const events = changed.flatMap(({ filePath, hunks, created, deleted }) =>
        typeof filePath !== 'string' ? []
        : deleted === true ? [event(filePath, 'delete', null)]
        : edits(filePath, created === true ? 'create' : 'edit', hunks),
      )
      const isTold = new Set(events.map(told => told.path))
      const accesses = bashAccesses(call, outcome, context.cwd).flatMap(access => {
        if (access.op === 'delete' && isTold.has(access.path)) return []
        const range = rangeOf(access, context.lines?.get(access.path))
        return range === undefined ? [] : [event(access.path, access.op, range)]
      })
      return [...accesses, ...events]
    }
    default:
      return []
  }
}

/** Lines in a text, the last one counted without its line break too. */
function countLines(text: string): number {
  let total = text === '' || text.endsWith('\n') ? 0 : 1
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) total += 1
  return total
}

/** How many lines the file of a one-file call has after it, where that is known. */
export function lineTotal(call: Call, outcome: Outcome): number | null {
  if (!isOk(outcome)) return null
  const result = fields(outcome.result)
  if (call.tool === 'Read') return count(fields(result.file).totalLines)
  if (call.tool === 'Write') return typeof call.content === 'string' ? countLines(call.content) : null
  if (call.tool !== 'Edit' || typeof result.originalFile !== 'string') return null
  let total = countLines(result.originalFile)
  for (const hunk of Array.isArray(result.structuredPatch) ? result.structuredPatch : []) {
    total += (count(fields(hunk).newLines) ?? 0) - (count(fields(hunk).oldLines) ?? 0)
  }
  return Math.max(0, total)
}
