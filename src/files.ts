// Reads `git ls-files -z -t --debug`: paths with the sizes the index holds. Asking
// for object sizes instead makes a partial clone download every missing file.

/** Size by path, null where git did not say. Files a sparse checkout leaves out are not listed. */
export function parseIndex(listing: string): Map<string, number | null> {
  const found = new Map<string, number | null>()
  let path: string | null = null
  for (const piece of listing.split('\0')) {
    // The indented lines after a path's NUL describe it; the next tag and path follow them
    const about = /^(?:  [^\n]*\n)*/.exec(piece)![0]
    if (path !== null) {
      const size = /^  size: (\d+)/m.exec(about)
      found.set(path, size ? Number(size[1]) : null)
    }
    const entry = piece.slice(about.length)
    path = /^[A-Z?] /i.test(entry) && !/^s /i.test(entry) ? entry.slice(2) : null
  }
  return found
}

export type Status = {
  /** Changed or new against the last commit, and on disk. */
  dirty: Set<string>
  /** In the index or the last commit, and not on disk. */
  gone: Set<string>
  untracked: string[]
}

/** Reads `git status --porcelain=v1 -z --no-renames`. */
export function parseStatus(listing: string): Status {
  const status: Status = { dirty: new Set(), gone: new Set(), untracked: [] }
  for (const entry of listing.split('\0')) {
    const path = entry.slice(3)
    // A folder is another repository inside this one
    if (path === '' || path.endsWith('/')) continue
    const [inIndex, onDisk] = entry
    if (onDisk === 'D' || (inIndex === 'D' && onDisk === ' ')) status.gone.add(path)
    else {
      status.dirty.add(path)
      if (inIndex === '?') status.untracked.push(path)
    }
  }
  return status
}

/** The folders of `git worktree list --porcelain`. */
export const parseWorktrees = (listing: string): string[] =>
  listing.split('\n').flatMap(line => (line.startsWith('worktree /') ? [line.slice('worktree '.length)] : []))

/** An absolute path as the repo names it, in whichever of its worktrees it is. */
export function repoPath(path: string, roots: readonly string[]): string | null {
  let best = ''
  for (const root of roots) if (root.length > best.length && path.startsWith(`${root}/`)) best = root
  return best === '' ? null : path.slice(best.length + 1)
}

/** Lines by path, from `wc -l`. */
export function parseCounts(listing: string): Map<string, number> {
  const found = new Map<string, number>()
  for (const line of listing.split('\n')) {
    const [, lines, path] = /^\s*(\d+) (\/.*)$/.exec(line) ?? []
    if (path !== undefined) found.set(path, Number(lines))
  }
  return found
}
