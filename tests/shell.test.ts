import { expect, test } from 'claude-code/testing'

import { shellAccesses } from '../src/shell'
import { cases } from './cases/shell'

for (const { group, command, stdout, expected } of cases) {
  test(`${group}: ${command || '(empty)'}`, () =>
    expect(shellAccesses(command, stdout).map(({ op, path, from, to }) => [op, path, from, to])).toEqual(expected))
}

test('a long command is quick to give up on', () => {
  expect(shellAccesses('cat ' + '\\'.repeat(100_000), null)).toEqual([])
})
