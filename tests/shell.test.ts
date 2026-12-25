import { describe, expect, test } from 'claude-code/testing'

import { shellAccesses } from '../src/shell'

/** `op path from-to`, with `$` for the end of the file and nothing for no lines. */
const seen = (command: string, stdout: string | null = null): string[] =>
  shellAccesses(command, stdout).map(({ op, path, from, to }) =>
    [op, path, from === null ? '' : `${from}-${to ?? '$'}`].join(' ').trim(),
  )

describe('reads', () => {
  const CASES: [command: string, expected: string[]][] = [
    ['cat src/a.ts', ['read src/a.ts 1-$']],
    ['cat -n a.ts b.ts', ['read a.ts 1-$', 'read b.ts 1-$']],
    ['cat "my file.ts" \'it.ts\'', ['read my file.ts 1-$', 'read it.ts 1-$']],
    ['cat /r/a.ts 2>/dev/null', ['read /r/a.ts 1-$']],
    ['head a.ts', ['read a.ts 1-10']],
    ['head -n 40 a.ts', ['read a.ts 1-40']],
    ['head -40 a.ts', ['read a.ts 1-40']],
    ['head -n40 a.ts b.ts', ['read a.ts 1-40', 'read b.ts 1-40']],
    ['tail -n 5 a.ts', ['read a.ts -5-$']],
    ['tail -5 a.ts', ['read a.ts -5-$']],
    ['tail -n +30 a.ts', ['read a.ts 30-$']],
    ["sed -n '10,20p' a.ts", ['read a.ts 10-20']],
    ['sed -n 7p a.ts', ['read a.ts 7-7']],
    ["sed -n '10,$p' a.ts", ['read a.ts 10-$']],
    ["sed -n '1,5p;40,+2p' a.ts", ['read a.ts 1-5', 'read a.ts 40-42']],
    ["sed -n -e '1,5p' -e '9p' a.ts", ['read a.ts 1-5', 'read a.ts 9-9']],
    ['LC_ALL=C cat a.ts', ['read a.ts 1-$']],
  ]
  for (const [command, expected] of CASES) test(command, () => expect(seen(command)).toEqual(expected))
})

describe('several commands', () => {
  const CASES: [command: string, expected: string[]][] = [
    ['cat a.ts; echo ---; head -3 b.ts', ['read a.ts 1-$', 'read b.ts 1-3']],
    ['cat a.ts\ncat b.ts # and cat c.ts', ['read a.ts 1-$', 'read b.ts 1-$']],
    ['cd src && cat a.ts ../b.ts', ['read src/a.ts 1-$', 'read src/../b.ts 1-$']],
    ['cd /r/src && cat a.ts', ['read /r/src/a.ts 1-$']],
    ['make && cat a.ts', ['read a.ts 1-$']],
    ['cat a.ts | head -20', ['read a.ts 1-20']],
    ["cat a.ts | sed -n '5,9p'", ['read a.ts 5-9']],
    ["nl -ba a.ts | sed -n '5,9p'", ['read a.ts 5-9']],
    ["sed -n '100,200p' a.ts | head -5", ['read a.ts 100-104']],
    ['tail -n +50 a.ts | head -n 10', ['read a.ts 50-59']],
    ['cat a.ts | tail -5', ['read a.ts -5-$']],
    ['cat a.ts | grep foo', ['search a.ts']],
    ["sed -n '5,9p' a.ts | cut -c1-300", ['read a.ts 5-9']],
  ]
  for (const [command, expected] of CASES) test(command, () => expect(seen(command)).toEqual(expected))
})

describe('anything unsure is skipped', () => {
  const CASES = [
    'cat $FILE',
    'cat *.ts',
    'cat ~/a.ts',
    'cat {a,b}.ts',
    'cat < a.ts',
    'cat a.ts > b.ts',
    'cat > a.ts <<EOF\ncat b.ts\nEOF',
    'cat $(ls)',
    'cat `ls`',
    'for f in a b; do cat a.ts; done',
    'if true; then cat a.ts; fi',
    '(cat a.ts)',
    'cat a.ts | python3',
    'cat a.ts | wc -l',
    'cat a.ts b.ts | head -5',
    'cat --weird a.ts',
    'cat "a.ts',
    'cat -',
    'head -n -5 a.ts',
    'head -c 100 a.ts',
    'tail -f a.ts',
    "sed 's/a/b/' a.ts",
    "sed -n '/x/p' a.ts",
    "sed -n '1,5p' a.ts b.ts",
    "sed -i '1,5p' a.ts",
    'cat a.ts &',
    'test -f x || cat a.ts',
    'cd "$DIR" && cat a.ts',
    'cd - && cat a.ts',
    'cd a 2>/dev/null || cd b; cat a.ts',
    'make && cd a; cat a.ts',
    'cd a | true; cat a.ts',
    'make && cat a.ts; true',
    'echo cat a.ts',
    'xargs cat a.ts',
    '',
  ]
  for (const command of CASES) test(command || '(empty)', () => expect(seen(command)).toEqual([]))

  test('but only that part of the command', () => {
    expect(seen('cat $X; cat a.ts')).toEqual(['read a.ts 1-$'])
    expect(seen('cat *.ts b.ts')).toEqual(['read b.ts 1-$'])
  })
})

describe('searches', () => {
  test('matched lines come from the output, joined where they touch', () => {
    const stdout = 'src/a.ts:3:x\nsrc/a.ts:4:y\nsrc/a.ts:9:z: 1\nsrc/b.ts:1:x\n'
    const expected = ['search src/a.ts 3-4', 'search src/a.ts 9-9', 'search src/b.ts 1-1']
    expect(seen('rg -n x src', stdout)).toEqual(['search src', ...expected])
    expect(seen('grep -rn --include="*.ts" x src | head -20', stdout)).toEqual(['search src', ...expected])
    expect(seen('cd src && rg -n x', 'a.ts:3:x\n')).toEqual(['search src/a.ts 3-3'])
  })

  test('one named file gets its line numbers from the output', () => {
    expect(seen('grep -n x a.ts', '3:x\n7:x\n')).toEqual(['search a.ts 3-3', 'search a.ts 7-7'])
    expect(seen('grep x a.ts', 'an x\n')).toEqual(['search a.ts'])
  })

  test('a list of files', () => {
    expect(seen('rg -l x', 'a.ts\nsrc/b.ts\n')).toEqual(['search a.ts', 'search src/b.ts'])
    expect(seen('rg x', 'a.ts:one x\na.ts:two x\n')).toEqual(['search a.ts'])
  })

  test('a pattern is not taken for a file', () => {
    expect(seen('rg -e x -g "*.ts" -A 3 a.ts')).toEqual(['search a.ts'])
    expect(seen('grep -A3 "x$" a.ts b.ts')).toEqual(['search a.ts', 'search b.ts'])
    expect(seen('rg --unheard-of thing a.ts')).toEqual([])
  })

  test('output that may be of another command is not read', () => {
    expect(seen('cat a.ts; rg -n x', 'b.ts:3:x\n')).toEqual(['read a.ts 1-$'])
    expect(seen('rg -n x | cut -d: -f1', 'b.ts:3:x\n')).toEqual([])
    expect(seen('rg -n x > out', 'b.ts:3:x\n')).toEqual([])
    expect(seen('make; rg -n x', 'b.ts:3:x\n')).toEqual([])
  })
})

test('rm names the files it deletes', () => {
  expect(seen('rm -f a.ts src/b.ts')).toEqual(['delete a.ts', 'delete src/b.ts'])
  expect(seen('rm *.ts')).toEqual([])
})

test('a long command is quick to give up on', () => {
  expect(seen('cat ' + '\\'.repeat(100_000))).toEqual([])
})
