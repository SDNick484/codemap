// Finds the files a shell command read, searched, or removed. Not a shell: it knows
// a few plain forms and gives up on the rest, since a wrong mark is worse than none.
// No Claude Code imports.

export type Access = {
  /** As the command gives it, joined to any `cd` before it in the command. */
  path: string
  op: 'read' | 'search' | 'delete'
  /** First line; -5 is the fifth from the end; null when no lines are known. */
  from: number | null
  /** Last line; null for the end of the file. */
  to: number | null
}

type Word = { text: string; isPlain: boolean }
type Stage = { words: Word[]; isUnsure: boolean; isRedirected: boolean }
/** Commands joined by pipes, and what stands before and after them. */
type Pipeline = { stages: Stage[]; before: Joint; after: Joint }
type Joint = ';' | '&&' | '||' | '&'
type Span = Pick<Access, 'from' | 'to'>

const MAX_COMMAND = 10_000
const MAX_OUTPUT_LINES = 2_000
const WHOLE: Span = { from: 1, to: null }

/** Null for syntax that can run a command any number of times, or none. */
function parse(command: string): Pipeline[] | null {
  const pipelines: Pipeline[] = []
  const newStage = (): Stage => ({ words: [], isUnsure: false, isRedirected: false })
  let stages: Stage[] = []
  let stage = newStage()
  let word: Word | null = null
  let before: Joint = ';'
  /** What the next word is: the target of `>`, whose file descriptor this is. */
  let target: string | null = null

  const endWord = (): void => {
    if (word === null) return
    if (target === null) stage.words.push(word)
    else if (target !== '2') stage.isRedirected = true
    target = null
    word = null
  }
  const endStage = (): void => {
    endWord()
    if (stage.words.length > 0 || stage.isUnsure || stage.isRedirected) stages.push(stage)
    stage = newStage()
  }
  const endPipeline = (after: Joint): void => {
    endStage()
    if (stages.length > 0) {
      pipelines.push({ stages, before, after })
      before = after
    } else if (after !== ';') before = after
    stages = []
  }
  const add = (text: string, isPlain = true): void => {
    word ??= { text: '', isPlain: true }
    word.text += text
    word.isPlain &&= isPlain
  }
  const isExpansion = (at: number): boolean => /[\w{@*#?!$-]/.test(command[at + 1] ?? '')

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!
    const next = command[i + 1]
    if (char === "'") {
      const end = command.indexOf("'", i + 1)
      if (end === -1) return null
      add(command.slice(i + 1, end))
      i = end
    } else if (char === '"') {
      add('')
      for (i += 1; command[i] !== '"'; i += 1) {
        if (i >= command.length || command[i] === '`' || (command[i] === '$' && command[i + 1] === '(')) return null
        if (command[i] === '\\' && /["\\$`\n]/.test(command[i + 1] ?? '')) {
          i += 1
          if (command[i] !== '\n') add(command[i]!)
        } else {
          if (command[i] === '$' && isExpansion(i)) stage.isUnsure = true
          add(command[i]!)
        }
      }
    } else if (char === '\\') {
      if (next === undefined) return null
      if (next !== '\n') add(next)
      i += 1
    } else if (char === '`' || char === '(' || char === ')') return null
    else if (char === '$') {
      if (next === '(' || next === "'" || next === '"') return null
      if (isExpansion(i)) stage.isUnsure = true
      add('$')
    } else if (char === ' ' || char === '\t') endWord()
    else if (char === '\n' || char === ';') endPipeline(';')
    else if (char === '#' && word === null) {
      const end = command.indexOf('\n', i)
      i = end === -1 ? command.length : end - 1
    } else if (char === '|') {
      if (next === '|') {
        endPipeline('||')
        i += 1
      } else {
        endStage()
        if (next === '&') i += 1
      }
    } else if (char === '&' && next === '>') {
      endWord()
      target = '1'
      i += command[i + 2] === '>' ? 2 : 1
      word = null
    } else if (char === '&') {
      if (next === '&') {
        endPipeline('&&')
        i += 1
      } else endPipeline('&')
    } else if (char === '<') {
      if (next === '<') return null
      endWord()
      stage.isUnsure = true
    } else if (char === '>') {
      const fd: Word | null = word
      let from = '1'
      if (fd !== null && /^\d$/.test((fd as Word).text)) {
        from = (fd as Word).text
        word = null
      } else endWord()
      target = from
      if (next === '>') i += 1
      if (command[i + 1] === '&') i += 1
    } else add(char, !/[*?[\]{}~]/.test(char))
  }
  endPipeline(';')
  return pipelines
}

const KEYWORDS = new Set('for while until if then else elif fi do done case esac select function { } ! [[ time coproc'.split(' '))
/** Print nothing that reads as a match, and do not fail. */
const QUIET = new Set(['cd', 'echo', 'printf', 'pwd', 'true', ':'])
const SEARCHERS = new Set(['rg', 'grep', 'egrep', 'fgrep'])
/** After one of these, a line of a search's output is still a whole line of it. */
const KEEPS_LINES = new Set(['head', 'tail', 'sort', 'uniq', 'grep', 'cat'])

type Args = { flags: string[]; operands: Word[] }

/** Splits options from operands; null on an option neither pattern knows. */
function options(words: readonly Word[], alone: RegExp, withValue: RegExp): Args | null {
  const out: Args = { flags: [], operands: [] }
  for (let i = 0; i < words.length; i += 1) {
    const { text } = words[i]!
    if (text === '--') {
      out.operands.push(...words.slice(i + 1))
      break
    }
    if (!text.startsWith('-') || text === '-') out.operands.push(words[i]!)
    else if (withValue.test(text)) {
      const value = words[i + 1]
      if (value === undefined) return null
      out.flags.push(text, value.text)
      i += 1
    } else if (alone.test(text)) out.flags.push(text)
    else return null
  }
  return out
}

/** The lines a command lets through, and the files it names. */
type Reader = { spans: Span[]; operands: Word[] }

function reader(name: string, words: readonly Word[]): Reader | null {
  if (name === 'cat') {
    const args = options(words, /^-[nAbsvetET]+$/, /^$/)
    return args && { spans: [WHOLE], operands: args.operands }
  }
  if (name === 'nl') {
    const args = options(words, /^-[bwns].+$/, /^-[bwns]$/)
    return args && { spans: [WHOLE], operands: args.operands }
  }
  if (name === 'cut') {
    // Shortens lines and drops none; on its own file it shows too little to call a read
    const args = options(words, /^-[bcdfs].*$/, /^-[bcdf]$/)
    return args && args.operands.length === 0 ? { spans: [WHOLE], operands: [] } : null
  }
  if (name === 'head' || name === 'tail') {
    const args = options(words, /^-(\d+|n\+?\d+|[qv]|-lines=\+?\d+)$/, /^(-n|--lines)$/)
    if (args === null) return null
    let lines = '10'
    for (const flag of args.flags) lines = /\+?\d+$/.exec(flag)?.[0] ?? (/^(-n|--lines|-[qv])$/.test(flag) ? lines : 'unknown')
    // `-n -5`: all but the last five
    if (args.flags.some(flag => /^-\d+$/.test(flag) && args.flags.includes('-n'))) return null
    const count = Number(lines)
    if (!(count > 0)) return null
    if (name === 'head') return lines.startsWith('+') ? null : { spans: [{ from: 1, to: count }], operands: args.operands }
    return { spans: [{ from: lines.startsWith('+') ? count : -count, to: null }], operands: args.operands }
  }
  if (name === 'sed') {
    const args = options(words, /^-(n|E|r|nE|nr|En|rn)$/, /^-(e|ne)$/)
    if (args === null || !args.flags.some(flag => /^-\w*n/.test(flag))) return null
    const scripts = args.flags.filter((_, i) => /^-n?e$/.test(args.flags[i - 1] ?? ''))
    const operands = scripts.length > 0 ? args.operands : args.operands.slice(1)
    if (scripts.length === 0) scripts.push(args.operands[0]?.text ?? '')
    const spans: Span[] = []
    for (const piece of scripts.join(';').split(/[;\n]/)) {
      const range = /^\s*(\d+)(?:,(\+?)(\d+|\$))?\s*p\s*$/.exec(piece)
      if (range) {
        const from = Number(range[1])
        const end = range[3]
        // A range that ends before it starts is its first line
        const to = end === undefined ? from : Math.max(from, Number(end) + (range[2] ? from : 0))
        spans.push({ from, to: end === '$' ? null : to })
      } else if (/^\s*\$\s*p\s*$/.test(piece)) spans.push({ from: -1, to: null })
      else if (!/^\s*(\d+\s*q\s*)?$/.test(piece)) return null
    }
    // With several files sed counts on from one to the next
    return spans.length === 0 || operands.length > 1 ? null : { spans, operands }
  }
  return null
}

/** Lines `inner` of a stream that is itself lines `outer` of a file. */
function within(outer: Span, inner: Span): Span | null {
  if (outer.from === null || inner.from === null) return null
  if (inner.from < 0) return outer.from === 1 && outer.to === null ? inner : null
  if (outer.from < 0) return inner.from === 1 && inner.to === null ? outer : null
  const shift = outer.from - 1
  const from = inner.from + shift
  const ends = [outer.to, inner.to === null ? null : inner.to + shift].filter(end => end !== null)
  const to = ends.length === 0 ? null : Math.min(...ends)
  return to !== null && to < from ? null : { from, to }
}

type Search = { operands: Word[]; isList: boolean; hasNumbers: boolean }

function search(words: readonly Word[]): Search | null {
  const args = options(
    words,
    /^(-[A-Za-z]*[ABCm]\d+|-[abcEFGHhiIlLnoPqrRsSuUvwxz0]+|-\d+|--(include|exclude|exclude-dir|glob|type|type-not|context|after-context|before-context|max-count|max-depth|color|colors|sort|iglob)=.*|--(ignore-case|line-number|files-with-matches|count|word-regexp|fixed-strings|no-heading|hidden|no-ignore|smart-case|multiline|only-matching|invert-match|recursive|extended-regexp|perl-regexp|no-messages|with-filename|no-filename|case-sensitive|pcre2|trim))$/,
    /^(-[a-zA-Z]*[ABCefgmtTj]|--(regexp|file|glob|iglob|type|type-not|context|after-context|before-context|max-count|max-depth|include|exclude|exclude-dir|sort|color|threads))$/,
  )
  if (args === null) return null
  const has = (letter: string, long: string): boolean =>
    args.flags.some(flag => flag === `--${long}` || (/^-[A-Za-z]/.test(flag) && flag.includes(letter)))
  const isPatternGiven = has('e', 'regexp') || has('f', 'file')
  return {
    operands: isPatternGiven ? args.operands : args.operands.slice(1),
    isList: has('l', 'files-with-matches'),
    hasNumbers: has('n', 'line-number'),
  }
}

/** The matches a search printed: `path:12:text`, `12:text` for one named file, `path:text`, or `path`. */
export function parseMatches(stdout: string, onlyFile: string | null, isList: boolean, hasNumbers: boolean): Access[] {
  const lines = new Map<string, number[]>()
  for (const line of stdout.split('\n', MAX_OUTPUT_LINES)) {
    let path: string | undefined
    let at: string | undefined
    if (isList) path = line
    else if (hasNumbers) {
      if (onlyFile !== null) at = /^(\d+):/.exec(line)?.[1]
      if (at !== undefined) path = onlyFile!
      else [, path, at] = /^([^:]+):(\d+):/.exec(line) ?? []
    } else if (onlyFile === null) path = /^([^:]+):/.exec(line)?.[1]
    if (!path) continue
    if (!lines.has(path)) lines.set(path, [])
    // Lines count from 1
    if (Number(at) > 0) lines.get(path)!.push(Number(at))
  }
  const out: Access[] = []
  for (const [path, numbers] of lines) {
    if (numbers.length === 0) out.push({ path, op: 'search', from: null, to: null })
    let open: Access | null = null
    for (const number of numbers) {
      if (open !== null && number === open.to! + 1) open.to = number
      else out.push((open = { path, op: 'search', from: number, to: number }))
    }
  }
  return out
}

const nameOf = (stage: Stage): string => stage.words[0]?.text ?? ''

/** The files a command that succeeded got to, in the order it names them. */
export function shellAccesses(command: string, stdout: string | null): Access[] {
  if (command.length > MAX_COMMAND) return []
  const pipelines = parse(command)
  if (pipelines === null) return []
  for (const { stages } of pipelines) {
    for (const stage of stages) {
      while (/^\w+=/.test(nameOf(stage))) stage.words.shift()
      if (KEYWORDS.has(nameOf(stage))) return []
    }
  }

  /** The folder `cd` left the shell in, or null once that is not known. */
  let folder: string | null = ''
  const out: Access[] = []
  const place = (path: string): string | null => (path.startsWith('/') ? path : folder === null ? null : folder + path)
  const placed = (words: readonly Word[]): string[] =>
    words.flatMap(({ text, isPlain }) => (isPlain && text !== '-' && text !== '' ? (place(text) ?? []) : []))

  pipelines.forEach((pipeline, i) => {
    const [first, ...rest] = pipeline.stages as [Stage, ...Stage[]]
    const name = nameOf(first)
    const words = first.words.slice(1)
    // Of `cd a && b &` nothing is known, and the shell that goes on is still where it was
    if (isBackground(pipelines, i)) return
    const isSure = didRun(pipelines, i)
    if (name === 'cd' || name === 'pushd' || name === 'popd') {
      const [to] = words
      const isPlainCd = isSure && pipeline.after !== '||' && rest.length === 0 && name === 'cd'
      const isKnown = isPlainCd && words.length === 1 && !first.isUnsure && to!.isPlain && !to!.text.startsWith('-') && to!.text !== ''
      const next = isKnown ? place(to!.text) : null
      folder = next === null ? null : next.replace(/\/*$/, '/')
      return
    }
    if (!isSure || first.isUnsure) return
    if (name === 'rm') {
      const args = options(words, /^(-[rRfvd]+|--(recursive|force|verbose))$/, /^$/)
      for (const path of placed(args?.operands ?? [])) out.push({ path, op: 'delete', from: null, to: null })
      return
    }
    if (SEARCHERS.has(name)) {
      const found = search(words)
      if (found === null) return
      const named = placed(found.operands)
      const isAlone = pipelines.every((other, k) => k === i || other.stages.every(stage => QUIET.has(nameOf(stage))))
      const isWhole = rest.every(stage => KEEPS_LINES.has(nameOf(stage)) && !stage.isRedirected)
      const matches =
        stdout !== null && isAlone && isWhole && !first.isRedirected
          ? parseMatches(stdout, found.operands.length === 1 ? found.operands[0]!.text : null, found.isList, found.hasNumbers)
          : []
      const placedMatches = matches.flatMap(match => {
        const path = place(match.path)
        return path === null ? [] : [{ ...match, path }]
      })
      const matched = new Set(placedMatches.map(match => match.path))
      for (const path of named) if (!matched.has(path)) out.push({ path, op: 'search', from: null, to: null })
      out.push(...placedMatches)
      return
    }

    const read = first.isRedirected ? null : reader(name, words)
    if (read === null) return
    let spans: Span[] | null = read.spans
    let isSearch = false
    for (const stage of rest) {
      const filter = nameOf(stage)
      if (stage.isUnsure || stage.isRedirected || read.operands.length !== 1) return
      if (SEARCHERS.has(filter) && search(stage.words.slice(1))?.operands.length === 0) {
        isSearch = true
        continue
      }
      const through = reader(filter, stage.words.slice(1))
      if (through === null || through.operands.length > 0) return
      if (!isSearch) spans = spans.flatMap(outer => through.spans.flatMap(inner => within(outer, inner) ?? []))
      if (spans.length > 1 && !['cat', 'nl', 'cut'].includes(filter)) return
    }
    for (const path of placed(read.operands)) {
      if (isSearch) out.push({ path, op: 'search', from: null, to: null })
      else for (const span of spans) out.push({ path, op: 'read', ...span })
    }
  })
  return out
}

/** Whether the list a command is in ends with `&`. */
function isBackground(pipelines: readonly Pipeline[], at: number): boolean {
  let end = at
  while (pipelines[end]!.after === '&&' || pipelines[end]!.after === '||') {
    if (end === pipelines.length - 1) return false
    end += 1
  }
  return pipelines[end]!.after === '&'
}

/** Whether a command after `&&` or `||` surely ran, given that the whole command succeeded. */
function didRun(pipelines: readonly Pipeline[], at: number): boolean {
  let start = at
  while (pipelines[start]!.before === '&&' || pipelines[start]!.before === '||') {
    if (pipelines[start]!.before === '||') return false
    start -= 1
  }
  if (start === at) return true
  const isSafe = pipelines.slice(start, at).every(({ stages }) => {
    const name = nameOf(stages[0]!)
    return QUIET.has(name) || SEARCHERS.has(name) || reader(name, []) !== null
  })
  if (isSafe) return true
  // The last chain decides the exit status, so all of it ran
  return pipelines.slice(at).every((pipeline, i, tail) => pipeline.after === '&&' || i === tail.length - 1)
}
