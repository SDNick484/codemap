// Colors a layout's cells from what was touched. Part of the renderer, but pure:
// the time comes in as an argument, and the cells go out as Raster's base64.

import type { CodeEvent, Op } from './events'
import type { Layout, Slot } from './layout'

// The engine has this method; the es2023 types a mod is checked with do not
declare global {
  interface Uint8Array {
    toBase64(): string
  }
}

export const FADE_MS = 7000

type Range = readonly [first: number, last: number]
type Kind = 'search' | 'read' | 'edit'
export type Touch = {
  ranges: Record<Kind, Range[]>
  /** Lines in the file, once a tool said. */
  total: number | null
  agents: Set<string>
  /** Whether the last edit of it failed. */
  isFailed: boolean
  last: { kind: Kind; op: Op; ok: boolean; agent: string; ranges: Range[]; ts: number }
}
/** Where an agent is. */
export type Mark = { path: string; line: number | null; letter: string; color: number }
export type Segment = { text: string; color: number }
export type FrameOptions = {
  /** Files with a change not committed. */
  dirty: ReadonlySet<string>
  /** Rows under the map for `write`. */
  panelRows: number
  /** Shades in the terminal's own two colors, for NO_COLOR. */
  isMono: boolean
  /** No glow, for reduced motion: nothing changes with time. */
  isStill: boolean
}

const WHOLE: Range = [1, Infinity]
// The terminal's Raster rounds each channel to a multiple of 0x11, so these are ones already:
// a grey between two steps comes out tinted
const PANEL = 0x111122
const HEADER_TEXT = 0xaaaabb
const DIM = [0x222233, 0x333344] as const
const OPENED = 0x445566
const EDGE = 0x111122
const COLOR: Record<Kind, number> = { search: 0x3377bb, read: 0xbbbbcc, edit: 0xdd7722 }
/** Raster's word for the terminal's own color. */
export const DEFAULT_COLOR = 0x01000000
/** What stands for a color where there is none; an untouched cell is blank. */
const SHADE = new Map([[OPENED, 0xb7], [COLOR.search, 0x2591], [COLOR.read, 0x2592], [COLOR.edit, 0x2593]])
const PINS = [
  { char: '!', color: 0xffffff, background: 0xcc2233 },
  { char: '2', color: 0xcc99ff, background: null },
  { char: 'M', color: 0xddddee, background: null },
] as const
const GLOW: Record<Kind, number> = { search: 0x88ccff, read: 0xffffff, edit: 0xffcc88 }
/** Bytes a line is taken to have, for a file whose line count nobody has said. */
const LINE_BYTES = 36

const mix = (from: number, to: number, share: number): number => {
  const channel = (shift: number): number => {
    const a = (from >> shift) & 0xff
    const b = (to >> shift) & 0xff
    return Math.round(a + (b - a) * share) << shift
  }
  return channel(16) | channel(8) | channel(0)
}
const isBright = (color: number): boolean =>
  ((color >> 16) & 0xff) * 0.3 + ((color >> 8) & 0xff) * 0.59 + (color & 0xff) * 0.11 > 110

/** Raster takes printable one-cell characters only, and a path can hold anything. */
const glyph = (char: string): number => {
  const code = char.codePointAt(0)!
  if (code === 0x2026) return code // the panel's own ellipsis
  return (code >= 0x20 && code < 0x7f) || (code > 0xa0 && code < 0x250 && code !== 0xad) ? code : 0x3f
}

const kindOf = (op: CodeEvent['op']): Kind => (op === 'read' || op === 'search' ? op : 'edit')

/** Records the events of one call on one file. A failed read or search is no touch. */
export function touch(before: Touch | undefined, events: readonly CodeEvent[], total: number | null): Touch | undefined {
  const told = events.filter(event => event.ok || kindOf(event.op) === 'edit')
  const newest = told.at(-1)
  if (newest === undefined) return before
  const kind = kindOf(newest.op)
  const linesOf = (one: Kind): Range[] =>
    told
      .filter(event => event.ok && kindOf(event.op) === one)
      .map(event => (event.first_line === null || event.last_line === null ? WHOLE : [event.first_line, event.last_line]))
  const joined = (one: Kind): Range[] => merge([...(before?.ranges[one] ?? []), ...linesOf(one)])
  return {
    ranges: { search: joined('search'), read: joined('read'), edit: joined('edit') },
    total: total ?? before?.total ?? null,
    agents: new Set([...(before?.agents ?? []), ...told.map(event => event.agent)]),
    isFailed: kind === 'edit' ? !newest.ok : (before?.isFailed ?? false),
    last: { kind, op: newest.op, ok: newest.ok, agent: newest.agent, ranges: linesOf(kind), ts: newest.ts },
  }
}

function merge(ranges: Range[]): Range[] {
  const out: [number, number][] = []
  for (const [first, last] of ranges.sort((a, b) => a[0] - b[0])) {
    const open = out.at(-1)
    if (open && first <= open[1] + 1) open[1] = Math.max(open[1], last)
    else out.push([first, last])
  }
  return out
}

export type Frame = {
  layout: Layout
  /** The map's and the panel's. */
  rows: number
  /** Repaints the tiles that hold these files, and moves the agents' markers. */
  paint(paths: Iterable<string>, now: number, marks?: readonly Mark[]): void
  /** Fills the rows under the map. */
  write(lines: readonly (readonly Segment[])[]): void
  encode(): string
}

export function createFrame(
  layout: Layout,
  sizes: ReadonlyMap<string, number>,
  touches: ReadonlyMap<string, Touch>,
  options: Partial<FrameOptions> = {},
): Frame {
  const { dirty = new Set<string>(), panelRows = 0, isMono = false } = options
  const isStill = isMono || options.isStill === true
  const { cols, tiles, headers, slots } = layout
  const rows = layout.rows + panelRows
  const cells = new Uint32Array(cols * rows * 3)
  const bytes = new Uint8Array(cells.buffer)
  /** Touched files of each tile, so a repaint skips the rest of the repo. */
  const touchedIn = new Map<number, Set<string>>()
  const dirtyTiles = new Set<number>()
  for (const path of dirty) {
    const slot = slots.get(path)
    if (slot !== undefined) dirtyTiles.add(slot.tile)
  }
  /** Tiles with a marker on them now. */
  let marked = new Set<number>()

  const set = (index: number, code: number, color: number, background: number): void => {
    cells[index * 3] = code
    cells[index * 3 + 1] = isMono ? DEFAULT_COLOR : color
    cells[index * 3 + 2] = isMono ? DEFAULT_COLOR : background
  }
  const label = (text: string, x: number, y: number, width: number, colorOn: (background: number) => number): void => {
    const chars = [...text]
    for (let i = 0; i < Math.min(width, chars.length); i += 1) {
      const at = y * cols + x + i
      const background = cells[at * 3 + 2]!
      set(at, glyph(chars[i]!), colorOn(background), background)
    }
  }

  /** The file's cells in its tile's, and the line count they stand for. */
  const spread = (path: string, slot: Slot, tileCells: number) => {
    const start = Math.min(tileCells - 1, Math.floor(slot.from * tileCells))
    const length = Math.max(1, Math.floor(slot.to * tileCells) - start)
    const touched = touches.get(path)
    const highest = Math.max(0, ...Object.values(touched?.ranges ?? {}).flat().map(([, last]) => (last === Infinity ? 0 : last)))
    const total = Math.max(1, highest, touched?.total ?? Math.ceil((sizes.get(path) ?? 0) / LINE_BYTES))
    return { start, length, total }
  }

  const paintFile = (path: string, slot: Slot, colors: Uint32Array, now: number): void => {
    const touched = touches.get(path)
    if (touched === undefined) return
    const { start, length, total } = spread(path, slot, colors.length)
    const glow = isStill ? 0 : Math.max(0, 1 - Math.max(0, now - touched.last.ts) / FADE_MS)
    const fill = (ranges: readonly Range[], color: (old: number) => number): void => {
      for (const [first, last] of ranges) {
        const from = Math.min(length - 1, Math.floor(((first - 1) / total) * length))
        const to = Math.max(from + 1, Math.ceil((Math.min(last, total) / total) * length))
        for (let i = from; i < to; i += 1) colors[start + i] = color(colors[start + i]!)
      }
    }
    // A folder's cell may hold several files: only an untouched cell turns to OPENED
    fill([WHOLE], old => (old === DIM[0] || old === DIM[1] ? OPENED : old))
    for (const kind of ['search', 'read', 'edit'] as const) fill(touched.ranges[kind], () => COLOR[kind])
    if (glow > 0) {
      const bright = GLOW[touched.last.kind]
      fill([WHOLE], old => mix(old, bright, glow * 0.2))
      fill(touched.last.ranges, () => mix(COLOR[touched.last.kind], bright, glow))
    }
  }

  const paintTile = (index: number, now: number): void => {
    const tile = tiles[index]!
    const colors = new Uint32Array(tile.w * tile.h).fill(DIM[index % 2]!)
    for (const path of touchedIn.get(index) ?? []) paintFile(path, slots.get(path)!, colors, now)
    for (let i = 0; i < colors.length; i += 1) {
      const column = i % tile.w
      const row = (i - column) / tile.w
      // Thin strokes on the left and top edges part the tiles without using a cell
      const code = column === 0 ? 0x258f : row === 0 ? 0x2594 : 0x20
      const shade = isMono && column > 0 ? SHADE.get(colors[i]!) : undefined
      set((tile.y + row) * cols + tile.x + column, shade ?? code, EDGE, colors[i]!)
    }
    if (tile.w >= 5) {
      label(tile.label, tile.x + 1, tile.y, tile.w - 1, background => (isBright(background) ? 0x111122 : 0x8899aa))
    }
    const inside = [...(touchedIn.get(index) ?? [])].map(path => touches.get(path)!)
    const isPinned = [inside.some(one => one.isFailed), inside.some(one => one.agents.size > 1), dirtyTiles.has(index)]
    const pins = PINS.filter((_, i) => isPinned[i]).slice(0, tile.w - 1)
    pins.forEach((pin, i) => {
      const at = (tile.y + tile.h - 1) * cols + tile.x + tile.w - pins.length + i
      const background = pin.background ?? cells[at * 3 + 2]!
      set(at, glyph(pin.char), pin.background === null && isBright(background) ? 0x111122 : pin.color, background)
    })
  }

  const place = (mark: Mark, taken: Set<number>): number | null => {
    const slot = slots.get(mark.path)
    if (slot === undefined) return null
    const tile = tiles[slot.tile]!
    const { start, length, total } = spread(mark.path, slot, tile.w * tile.h)
    let cell = start + Math.min(length - 1, Math.floor((((mark.line ?? 1) - 1) / total) * length))
    while (taken.has(slot.tile * 0x20000 + cell) && cell < tile.w * tile.h - 1) cell += 1
    taken.add(slot.tile * 0x20000 + cell)
    const column = cell % tile.w
    set((tile.y + (cell - column) / tile.w) * cols + tile.x + column, glyph(mark.letter), 0x111122, mark.color)
    return slot.tile
  }

  const paint = (paths: Iterable<string>, now: number, marks: readonly Mark[] = []): void => {
    const stale = new Set(marked)
    for (const path of paths) {
      const slot = slots.get(path)
      if (slot === undefined) continue
      stale.add(slot.tile)
      if (!touches.has(path)) continue
      const known = touchedIn.get(slot.tile)
      if (known) known.add(path)
      else touchedIn.set(slot.tile, new Set([path]))
    }
    for (const index of stale) paintTile(index, now)
    const taken = new Set<number>()
    marked = new Set(marks.map(mark => place(mark, taken)).filter(tile => tile !== null))
  }

  const write = (lines: readonly (readonly Segment[])[]): void => {
    for (let row = 0; row < panelRows; row += 1) {
      let x = 0
      const start = (layout.rows + row) * cols
      for (const { text, color } of lines[row] ?? []) {
        for (const char of text) if (x < cols) set(start + x++, glyph(char), color, PANEL)
      }
      while (x < cols) set(start + x++, 0x20, HEADER_TEXT, PANEL)
    }
  }

  for (let i = 0; i < cols * rows; i += 1) set(i, 0x20, HEADER_TEXT, PANEL)
  for (let i = 0; i < tiles.length; i += 1) paintTile(i, 0)
  for (const header of headers) label(header.label, header.x + 1, header.y, header.w - 1, () => HEADER_TEXT)

  return { layout, rows, paint, write, encode: () => bytes.toBase64() }
}
