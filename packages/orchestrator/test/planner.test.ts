import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { ClaudeCall } from '../src/final-decision.ts'
import { parsePlanExecution, Planner } from '../src/planner.ts'

const task = (key: string, needs: string[] = []) => ({ key, title: key, brief: `do ${key}`, needs })

describe('plan mode', () => {
  test('a plan splits into tasks whose needs are other tasks of the plan, with no circle', () => {
    const plan = parsePlanExecution({ reply: 'ok', tasks: [task('base'), task('api', ['base']), task('web', ['base'])] })
    assert.deepEqual(plan.tasks.map((entry) => entry.key), ['base', 'api', 'web'])
    assert.equal(plan.repository, null)
    assert.throws(() => parsePlanExecution({ reply: 'ok', tasks: [task('a', ['b']), task('b', ['a'])] }), /circle/)
    assert.throws(() => parsePlanExecution({ reply: 'ok', tasks: [task('a', ['x'])] }), /not another task/)
    assert.throws(() => parsePlanExecution({ reply: 'ok', tasks: [task('a'), task('a')] }), /same key/)
    assert.throws(() => parsePlanExecution({ reply: 'ok', tasks: [] }), /no tasks/)
  })

  test('the first call starts the plan session with the brief; later calls resume it with the message alone', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'planner-'))
    try {
      const calls: ClaudeCall[] = []
      const copies: string[] = []
      const planner = new Planner({
        claude: async (input) => { calls.push(input); return { reply: 'r', plan: '# Plan' } },
        directory, adviser: () => 'claude-opus-5-5', railway: { command: 'railway', args: ['mcp', 'local'] }, timeoutMs: 1_000,
        workingCopy: async (repository, target) => { copies.push(`${repository}>${target}`) },
      })
      const context = { task: '7', channel: 'shop', repository: 'local:shop', railway: null }
      const brief = { by: 'meow', text: 'a shop' }
      assert.deepEqual(await planner.round(context, brief, null), { reply: 'r', plan: '# Plan' })
      await planner.round(context, brief, { by: 'meow', text: 'use postgres' })
      assert.equal(calls[0]!.session!.resume, false)
      assert.equal(calls[1]!.session!.resume, true)
      assert.equal(calls[1]!.session!.id, calls[0]!.session!.id)
      assert.match(calls[0]!.prompt, /a shop/)
      assert.doesNotMatch(calls[1]!.prompt, /a shop/)
      assert.match(calls[1]!.prompt, /use postgres/)
      assert.equal(calls[0]!.tools, 'all')
      assert.equal(calls[0]!.advisor, 'claude-opus-5-5')
      assert.deepEqual(Object.keys(calls[0]!.mcpServers ?? {}), ['railway'])
      assert.equal(calls[0]!.directory, join(directory, '7', 'workspace'))
      assert.equal(copies.length, 2)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
