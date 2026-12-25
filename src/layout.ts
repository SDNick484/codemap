// A treemap on a grid of character cells. Pure: files and a size in, tiles out.
// Items keep name order and are halved by weight, so a small change to the file
// list moves few tiles, and whole-cell cuts leave no gaps and no overlaps.

export type FileSize = { path: string; size: number }
export type Rect = { x: number; y: number; w: number; h: number }
export type Tile = Rect & {
  kind: 'file' | 'folder'
  /** The file, or the folder the tile stands for (`` is the repo root). */
  path: string
  label: string
  /** How many files the tile stands for. */
  files: number
}
export type Header = { path: string; label: string; x: number; y: number; w: number }
/** Where a file is: its tile, and which part of it (0 to 1, in reading order). */
export type Slot = { tile: number; from: number; to: number }
export type Layout = {
  cols: number
  rows: number
  tiles: Tile[]
  headers: Header[]
  slots: Map<string, Slot>
}

/** Cells each item needs, or its folder is drawn as one tile. */
const MIN_CELLS = 4
/** The most of the map one file may take. */
const MAX_SHARE = 0.05
/** Bytes an empty file counts as, so that it can be seen. */
const MIN_BYTES = 256
/** A cell is about twice as tall as it is wide. */
const CELL_ASPECT = 2

type File = { name: string; path: string; weight: number; count: 1 }
type Folder = { name: string; path: string; weight: number; count: number; items: Map<string, Item> }
type Item = File | Folder
const isFolder = (item: Item): item is Folder => 'items' in item

/** The size above which files count as that size, so none is over its share. */
export function sizeCap(sizes: readonly number[]): number {
  const sorted = sizes.map(size => Math.max(size, MIN_BYTES)).sort((a, b) => b - a)
  const share = Math.max(MAX_SHARE, 2 / Math.max(1, sorted.length))
  let rest = sorted.reduce((sum, size) => sum + size, 0)
  // With the k largest cut to `cap`: cap = share * (k * cap + rest)
  for (let k = 0; k < sorted.length; k += 1) {
    const room = 1 - share * k
    if (room <= 0) break
    const cap = (share * rest) / room
    if (sorted[k]! <= cap) return cap
    rest -= sorted[k]!
  }
  return sorted.at(-1) ?? MIN_BYTES
}

function buildTree(files: readonly FileSize[]): Folder {
  const cap = sizeCap(files.map(file => file.size))
  const root: Folder = { name: '', path: '', weight: 0, count: 0, items: new Map() }
  for (const { path, size } of files) {
    const weight = Math.min(cap, Math.max(size, MIN_BYTES))
    const parts = path.split('/')
    const name = parts.pop()!
    let folder = root
    folder.weight += weight
    folder.count += 1
    for (const part of parts) {
      let next = folder.items.get(part)
      if (next === undefined || !isFolder(next)) {
        next = { name: part, path: folder.path + part + '/', weight: 0, count: 0, items: new Map() }
        folder.items.set(part, next)
      }
      folder = next
      folder.weight += weight
      folder.count += 1
    }
    folder.items.set(name, { name, path, weight, count: 1 })
  }
  return root
}

const byName = (a: Item, b: Item): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

function* filesOf(item: Item): Generator<string> {
  if (!isFolder(item)) yield item.path
  else for (const child of [...item.items.values()].sort(byName)) yield* filesOf(child)
}

export function layout(files: readonly FileSize[], cols: number, rows: number): Layout {
  const out: Layout = { cols, rows, tiles: [], headers: [], slots: new Map() }
  if (files.length === 0 || cols < 1 || rows < 1) return out

  const addTile = (tile: Omit<Tile, 'files'>, items: readonly Item[]): void => {
    const paths = items.flatMap(item => [...filesOf(item)])
    const index = out.tiles.push({ ...tile, files: paths.length }) - 1
    paths.forEach((path, i) =>
      out.slots.set(path, { tile: index, from: i / paths.length, to: (i + 1) / paths.length }),
    )
  }
  /** Items with no room of their own share one tile of the folder they are in. */
  const addRest = (items: readonly Item[], parent: string, rect: Rect): void => {
    const total = items.reduce((sum, item) => sum + item.count, 0)
    addTile({ ...rect, kind: 'folder', path: parent, label: `+${total} files` }, items)
  }

  const placeFolder = (opened: Folder, rect: Rect, isRoot: boolean): void => {
    // src/main/java with nothing beside it reads as one folder
    let folder = opened
    let label = opened.name
    while (folder.items.size === 1) {
      const [only] = folder.items.values()
      if (!only || !isFolder(only)) break
      folder = only
      label = label === '' ? only.name : `${label}/${only.name}`
    }
    const items = [...folder.items.values()].sort(byName)
    const hasHeader = label !== '' && items.length > 1 && rect.h >= 4 && rect.w >= 8
    const body = hasHeader ? { ...rect, y: rect.y + 1, h: rect.h - 1 } : rect
    const room = Math.floor((body.w * body.h) / MIN_CELLS)

    if (items.length > room && !isRoot) {
      addTile({ ...rect, kind: 'folder', path: folder.path, label: `${label}/` }, [folder])
      return
    }
    if (hasHeader) out.headers.push({ path: folder.path, label: `${label}/`, x: rect.x, y: rect.y, w: rect.w })
    if (items.length <= room) {
      split(items, body, folder.path)
      return
    }
    // The root cannot fold: keep its heaviest items and share a tile for the rest
    const kept = new Set([...items].sort((a, b) => b.weight - a.weight).slice(0, Math.max(0, room - 1)))
    const rest = items.filter(item => !kept.has(item))
    const restWeight = rest.reduce((sum, item) => sum + item.weight, 0)
    const parts = kept.size === 0 ? null : cut(body, restWeight / folder.weight, 1, kept.size)
    if (parts === null) {
      addRest(items, folder.path, body)
      return
    }
    addRest(rest, folder.path, parts[0])
    split(items.filter(item => kept.has(item)), parts[1], folder.path)
  }

  const split = (items: readonly Item[], rect: Rect, parent: string): void => {
    if (items.length === 0) return
    if (items.length === 1) {
      const item = items[0]!
      if (isFolder(item)) placeFolder(item, rect, false)
      else addTile({ ...rect, kind: 'file', path: item.path, label: item.name }, [item])
      return
    }
    const total = items.reduce((sum, item) => sum + item.weight, 0)
    let left = items[0]!.weight
    let at = 1
    while (at < items.length - 1 && Math.abs(left + items[at]!.weight - total / 2) < Math.abs(left - total / 2)) {
      left += items[at]!.weight
      at += 1
    }
    const parts = cut(rect, left / total, at, items.length - at)
    if (parts === null) {
      addRest(items, parent, rect)
      return
    }
    split(items.slice(0, at), parts[0], parent)
    split(items.slice(at), parts[1], parent)
  }

  placeFolder(buildTree(files), { x: 0, y: 0, w: cols, h: rows }, true)
  return out
}

/** Cuts a rect in two at a whole cell near `share`, leaving each side its items' cells. */
function cut(rect: Rect, share: number, before: number, after: number): [Rect, Rect] | null {
  const isWide = rect.w >= rect.h * CELL_ASPECT
  for (const cells of [MIN_CELLS, 1]) {
    for (const isAcross of [isWide, !isWide]) {
      const length = isAcross ? rect.w : rect.h
      const depth = isAcross ? rect.h : rect.w
      const low = Math.max(1, Math.ceil((before * cells) / depth))
      const high = length - Math.max(1, Math.ceil((after * cells) / depth))
      if (low > high) continue
      const at = Math.min(high, Math.max(low, Math.round(length * share)))
      return isAcross
        ? [{ ...rect, w: at }, { ...rect, x: rect.x + at, w: rect.w - at }]
        : [{ ...rect, h: at }, { ...rect, y: rect.y + at, h: rect.h - at }]
    }
  }
  return null
}
