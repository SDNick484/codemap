import type { EngineInterface, Register, Timer } from 'claude-code'

import { lineTotal, toEvents, unmeasured, type Call, type CodeEvent, type Outcome } from '../src/events'
import { parseCounts, parseIndex, parseStatus, parseWorktrees, repoPath } from '../src/files'
import { layout, type FileSize } from '../src/layout'
import { createFrame, FADE_MS, touch, type Frame, type Mark, type Touch } from '../src/paint'
import { AGENT_COLORS, panelLines, panelRows, type Agent } from '../src/panel'

const PANE = 'codemap'
const MAP = 'map'
const FRAME_MS = 200
/** Raster's own limits. */
const MAX_COLS = 512
const MAX_ROWS = 256
/** New files to ask the size of at once, one call each; the rest count as UNKNOWN_SIZE. */
const STAT_LIMIT = 200
const UNKNOWN_SIZE = 2048
/** Files read through Bash to count the lines of, for one command, and the largest worth counting. */
const COUNT_LIMIT = 50
const COUNT_BYTES = 20_000_000
/** The file list is read again this long after a call that may have changed it, */
const REFRESH_MS = 250
/** and then not for this long, or for ten times what reading it took if that is longer. */
const REFRESH_REST_MS = 3000
const REFRESH_REST_SHARE = 10

/** Tools whose paths are files for sure, and that change no other. */
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit'])
const READERS = new Set(['Read', 'Grep', 'Glob'])

type Place = { path: string; line: number | null }

let session = ''
let loading: Promise<void> | null = null
let top = ''
let roots: string[] = []
/** Folders with a file the map does not know, and the look for a worktree made since that has them. */
const lookups = new Map<string, Promise<void>>()
let sizes = new Map<string, number>()
let dirty: ReadonlySet<string> = new Set()
let problem = ''
let isMono = false
let isStill = false

const touches = new Map<string, Touch>()
const glowing = new Set<string>()
const agents = new Map<string, Agent>()
const places = new Map<string, Place>()

let frame: Frame | null = null
let timer: Timer | null = null
let isDrawing = false
let isDrawnAgain = false
/** Whether the last repaint found the map on screen. */
let isMounted = false
/** Whether an app without Raster shows the text list instead. */
let isList = false

let refreshTimer: Timer | null = null
let isStale = false
let restUntil = 0

async function git($: EngineInterface, cwd: string, args: readonly string[]): Promise<{ text: string; isCut: boolean } | null> {
  const ran = await $.process.run(['git', ...args], {
    cwd,
    timeoutMs: 10_000,
    // Take no lock Claude's own git may want, and fetch nothing a partial clone left out
    env: { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
  })
  return ran.exitCode === 0 ? { text: ran.stdout, isCut: ran.isStdoutTruncated } : null
}

async function loadRoots($: EngineInterface): Promise<void> {
  const root = await $.session.root()
  const where = await git($, root, ['rev-parse', '--show-toplevel', '--show-prefix'])
  const [found = '', prefix = ''] = (where?.text ?? '').split('\n')
  top = found
  roots = []
  lookups.clear()
  if (top === '') return
  // The repo's folder as git spells it and as the session does, when a link differs
  const inside = '/' + prefix.replace(/\/$/, '')
  const spelled = prefix === '' ? root : root.endsWith(inside) ? root.slice(0, -inside.length) : top
  const trees = await git($, top, ['worktree', 'list', '--porcelain'])
  roots = [...new Set([top, spelled, ...parseWorktrees(trees?.text ?? '')])]
}

/** Learns of worktrees made since the map opened, asking git once for each folder it has not met. */
async function findTrees($: EngineInterface, paths: Iterable<string>): Promise<void> {
  const folders = new Set<string>()
  for (const path of paths) if (!sizes.has(repoPath(path, roots) ?? '')) folders.add(path.slice(0, path.lastIndexOf('/')))
  const isNew = [...folders].some(folder => !lookups.has(folder))
  const look = isNew
    ? git($, top, ['worktree', 'list', '--porcelain']).then(
        trees => {
          roots = [...new Set([...roots, ...parseWorktrees(trees?.text ?? '')])]
        },
        () => {},
      )
    : null
  for (const folder of folders) if (look !== null && !lookups.has(folder)) lookups.set(folder, look)
  await Promise.all([...folders].map(folder => lookups.get(folder)))
}

/** Reads the repo's files and what is changed in them. True when the map is not the same after. */
async function loadFiles($: EngineInterface): Promise<boolean> {
  const [index, state] = await Promise.all([
    git($, top, ['ls-files', '-z', '-t', '--debug']),
    git($, top, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']),
  ])
  if (index === null) return false
  const found = new Map<string, number>()
  for (const [path, size] of parseIndex(index.text)) found.set(path, size ?? UNKNOWN_SIZE)
  if (index.isCut) {
    // Past some 20,000 files the sizes do not fit in one answer; the bare paths go further
    const bare = await git($, top, ['ls-files', '-z', '-t'])
    for (const path of parseIndex(bare?.text ?? '').keys()) if (!found.has(path)) found.set(path, UNKNOWN_SIZE)
  }
  const text = state?.text ?? ''
  // Of an answer cut short, the last path may be too
  const status = parseStatus(state?.isCut ? text.slice(0, text.lastIndexOf('\0') + 1) : text)
  for (const path of status.gone) found.delete(path)
  const unknown = status.untracked.filter(path => !sizes.has(path)).slice(0, STAT_LIMIT)
  const stats = await Promise.all(unknown.map(path => $.fs.stat(`${top}/${path}`).catch(() => null)))
  const fresh = new Map(unknown.map((path, i) => [path, stats[i]?.size ?? UNKNOWN_SIZE]))
  for (const path of status.untracked) found.set(path, fresh.get(path) ?? sizes.get(path) ?? UNKNOWN_SIZE)
  // A file keeps the size it was first drawn with, so that an edit does not move the tiles
  for (const [path, size] of sizes) if (found.has(path)) found.set(path, size)

  const isSame = (a: { size: number }, b: { size: number; has(path: string): boolean }, paths: Iterable<string>): boolean => {
    if (a.size !== b.size) return false
    for (const path of paths) if (!b.has(path)) return false
    return true
  }
  const isChanged = !isSame(found, sizes, found.keys()) || !isSame(status.dirty, dirty, status.dirty)
  sizes = found
  dirty = status.dirty
  problem = sizes.size === 0 ? 'No files to map yet.' : ''
  return isChanged
}

async function load($: EngineInterface): Promise<void> {
  try {
    await loadRoots($)
    if (top === '') problem = 'codemap needs a git repository, and this folder is not in one.'
    else {
      sizes = new Map()
      await loadFiles($)
    }
  } catch {
    problem = 'codemap could not run git here.'
  }
  frame = null
}

function build(cols: number, rows: number): Frame {
  const under = panelRows(rows)
  const files: FileSize[] = [...sizes].map(([path, size]) => ({ path, size }))
  return createFrame(layout(files, cols, rows - under), sizes, touches, { dirty, panelRows: under, isMono, isStill })
}

/** Paints what has changed since the last time into the frame. */
function paint(shown: Frame, paths: Iterable<string>, now: number): void {
  const marks: Mark[] = []
  for (const [id, place] of places) {
    const agent = agents.get(id)
    if (agent?.isActive) marks.push({ ...place, letter: agent.letter, color: agent.color })
  }
  shown.paint(paths, now, marks)
  shown.write(panelLines(touches, [...agents.values()], shown.layout.cols, shown.rows - shown.layout.rows))
  for (const path of glowing) if (isStill || isMono || now - touches.get(path)!.last.ts >= FADE_MS) glowing.delete(path)
}

/** Repaints the map on screen. The timer lives only while a tile fades there. */
async function draw($: EngineInterface): Promise<void> {
  isDrawnAgain = true
  if (isDrawing) return
  isDrawing = true
  try {
    while (isDrawnAgain) {
      isDrawnAgain = false
      const shown = frame
      if (shown === null) {
        isMounted = false
        break
      }
      paint(shown, glowing, await $.clock.now())
      const drawn = await $.ui.blit({ requestId: PANE, key: MAP, columns: shown.layout.cols, rows: shown.rows, cells: shown.encode() })
      isMounted = drawn.deny === undefined
    }
    if (isMounted && glowing.size > 0) timer ??= $.clock.every(FRAME_MS, () => void draw($))
    else stopTimer()
  } catch {
    stopTimer()
  } finally {
    isDrawing = false
  }
}

function stopTimer(): void {
  timer?.cancel()
  timer = null
}

/** Shows what is new, on whichever surface has the pane. */
async function show($: EngineInterface): Promise<void> {
  if (isList) await $.ui.invalidate('ui.render')
  else await draw($)
}

/** Reads the files again soon, once for all the calls until then. A map off screen waits until it is back. */
async function refreshSoon($: EngineInterface): Promise<void> {
  isStale = true
  if (!isMounted || refreshTimer !== null) return
  const wait = Math.max(REFRESH_MS, restUntil - (await $.clock.now()))
  refreshTimer ??= $.clock.after(wait, () => void refresh($))
}

async function refresh($: EngineInterface): Promise<void> {
  try {
    isStale = false
    const start = await $.clock.now()
    const isChanged = await loadFiles($)
    const end = await $.clock.now()
    restUntil = end + Math.max(REFRESH_REST_MS, (end - start) * REFRESH_REST_SHARE)
    if (isChanged && frame !== null) {
      frame = build(frame.layout.cols, frame.rows)
      frame.paint(touches.keys(), end)
      await draw($)
    }
  } catch {
    // The map keeps the files it had
  } finally {
    refreshTimer = null
    if (isStale) void refreshSoon($).catch(() => {})
  }
}

/** The agent of an id, met for the first time or not. */
async function meet($: EngineInterface, id: string): Promise<Agent> {
  const known = agents.get(id)
  if (known) return known
  // Whoever comes first, A and its color are the main agent's
  if (id !== 'main') await meet($, 'main')
  const index = agents.size
  const agent: Agent = {
    id,
    name: id,
    letter: String.fromCharCode(65 + (index % 26)),
    color: AGENT_COLORS[index % AGENT_COLORS.length]!,
    isActive: false,
  }
  agents.set(id, agent)
  if (id !== 'main') {
    const about = (await $.agent.list().catch(() => [])).find(one => one.id === id)
    agent.name = about?.description || about?.type || id
  }
  return agent
}

async function countLines($: EngineInterface, paths: readonly string[]): Promise<Map<string, number>> {
  const known = paths.filter(path => (sizes.get(repoPath(path, roots) ?? '') ?? Infinity) <= COUNT_BYTES).slice(0, COUNT_LIMIT)
  if (known.length === 0) return new Map()
  const ran = await $.process.run(['wc', '-l', '--', ...known], { timeoutMs: 5000 })
  return parseCounts(ran.stdout)
}

/** Runs after the tool's result is already on its way; nothing here can reach it. */
async function observe($: EngineInterface, call: Call, outcome: Outcome & { isReadOnly?: boolean }, folder: Promise<string | null>): Promise<void> {
  try {
    const ts = await $.clock.now()
    await (loading ??= load($))
    if (top === '') return
    const cwd = await folder
    const context = { ts, harness: 'claude-code', session, cwd }
    const open = unmeasured(call, outcome, cwd)
    await findTrees($, [...open, ...toEvents(call, outcome, context).map(event => event.path)])
    const lines = await countLines($, open)
    const byFile = new Map<string, CodeEvent[]>()
    for (const event of toEvents(call, outcome, { ...context, lines })) {
      const name = repoPath(event.path, roots)
      // A command names folders and files outside the map too
      if (name === null || !(FILE_TOOLS.has(call.tool) || event.op === 'edit' || event.op === 'create' || sizes.has(name))) continue
      byFile.set(name, [...(byFile.get(name) ?? []), event])
    }
    const id = call.agentId ?? 'main'
    let isTouched = false
    for (const [name, events] of byFile) {
      const total = lineTotal(call, outcome) ?? lines.get(events[0]!.path) ?? null
      const next = touch(touches.get(name), events, total)
      if (next === undefined || next === touches.get(name)) continue
      isTouched = true
      touches.set(name, next)
      glowing.add(name)
      places.set(id, { path: name, line: events.at(-1)!.first_line })
    }
    if (isTouched) {
      (await meet($, id)).isActive = true
      await show($)
    }
    if (!READERS.has(call.tool) && outcome.isReadOnly !== true) await refreshSoon($)
  } catch {
    // A map that misses one touch is better than a session that hears about it
  }
}

async function setActive($: EngineInterface, id: string, isActive: boolean): Promise<void> {
  try {
    if (!isActive && !agents.has(id)) return
    const agent = await meet($, id)
    if (agent.isActive === isActive) return
    agent.isActive = isActive
    await show($)
  } catch {
    // As in observe
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const id = await $.session.id()
    if (id !== session) {
      session = id
      for (const known of [touches, glowing, agents, places]) known.clear()
    }
    await $.command.register({
      name: 'codemap',
      description: 'Show or hide a live map of the code being read and edited',
      immediate: true,
    })
    return next(e)
  })

  on('command.run', { command: 'codemap' }, async ($, e) => {
    const pane = (await $.ui.panes()).find(one => one.id === PANE)
    if (pane?.isPlaced) {
      await $.ui.close({ id: PANE })
      return {}
    }
    isMono = e.presentation.isColorless === true || Boolean(await $.env.get('NO_COLOR').catch(() => undefined))
    isStill = (await $.settings.read({ key: 'prefersReducedMotion' }).catch(() => false)) === true
    await (loading = load($))
    await $.ui.open({ id: PANE, title: 'codemap', columns: 72, rows: 24 })
    return {}
  })

  // Matched to the tools it reads, so no other call passes through this mod. Not every build has Grep and Glob
  on('tool.call', { tool: /^(Read|Edit|Write|NotebookEdit|Grep|Glob|Bash)$/ }, async ($, e, next) => {
    // Asked now, since the command may move it, and not waited for
    const folder = $.session.cwd().catch(() => null)
    const ran = await next(e)
    void observe($, e as unknown as Call, ran, folder)
    return ran
  })

  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    void setActive($, e.agentId ?? 'main', true)
    return started
  })
  on('turn.complete', async ($, e, next) => {
    const ended = await next(e)
    void setActive($, e.agentId ?? 'main', false)
    return ended
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await (loading ??= load($))
    isList = e.surface !== 'terminal'
    if (e.surface !== 'terminal') {
      const { Box, Text } = $.ui.resolve(e)
      const lines = panelLines(touches, [...agents.values()], 120, 10)
      return (
        <Box flexDirection="column">
          {problem ? <Text dimColor>{problem}</Text> : lines.map(line => <Text>{line.map(({ text }) => text).join('')}</Text>)}
        </Box>
      )
    }
    const { Box, Text, Raster } = $.ui.resolve(e)
    const cols = Math.min(MAX_COLS, e.props.bodyColumns)
    const rows = Math.min(MAX_ROWS, e.props.scroll.bodyRows)
    if (problem !== '' || cols < 1 || rows < 1) return <Text dimColor>{problem || 'No room for the map.'}</Text>
    if (frame === null || frame.layout.cols !== cols || frame.rows !== rows) frame = build(cols, rows)
    // A resize can draw a second size while this one waits for the clock
    const shown = frame
    paint(shown, touches.keys(), await $.clock.now())
    // The Raster is mounted once this returns: pick up any fade, and any change it missed, from there
    isMounted = true
    if (glowing.size > 0) timer ??= $.clock.every(FRAME_MS, () => void draw($))
    if (isStale) void refreshSoon($).catch(() => {})
    return (
      <Box flexDirection="column">
        <Raster key={MAP} columns={cols} rows={rows} cells={shown.encode()} />
      </Box>
    )
  })
}
