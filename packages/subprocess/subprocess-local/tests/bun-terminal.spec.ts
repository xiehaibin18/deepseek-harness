import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import LocalSubprocessRuntime from '../src/index.ts'
import { bunTerminalSpawn } from '../src/bun-terminal.ts'

const options = { cols: 80, rows: 24, name: 'dumb', cwd: process.cwd(), env: { TERM: 'dumb' } }

it('resumes in order, honors a second pause and flushes buffered UTF-8 before exit', async () => {
  const exited = Promise.withResolvers<number>()
  const terminal = { closed: false, close() { this.closed = true }, write: vi.fn(() => 0), resize: vi.fn() }
  type Runtime = NonNullable<Parameters<typeof bunTerminalSpawn>[1]>
  let callbacks!: Parameters<Runtime['spawn']>[1]['terminal']
  const spawn: Runtime['spawn'] = (_argv, config) => {
    callbacks = config.terminal
    return { pid: 1, terminal, exited: exited.promise, signalCode: null, kill: vi.fn() }
  }
  const runtime = { Terminal: vi.fn(), spawn }
  expect(bunTerminalSpawn('win32')).toBeUndefined()
  const pty = bunTerminalSpawn('darwin', runtime)!('shell', [], options)
  const events: string[] = []
  const disposed = vi.fn()
  pty.onData(disposed).dispose()
  pty.onExit(disposed).dispose()
  pty.onData((text) => {
    events.push(text)
    pty.pause()
  })
  const done = new Promise<void>(resolve => pty.onExit(({ exitCode }) => {
    events.push(String(exitCode))
    resolve()
  }))
  const send = (...bytes: number[]): void => { callbacks.data(terminal, Uint8Array.from(bytes)) }
  pty.pause()
  send(65, 0xe2)
  send(0x82)
  send(0xac)
  send(66)
  expect(events).toEqual([])
  pty.resume()
  expect(events).toEqual(['A'])
  pty.resume()
  expect(events).toEqual(['A', '€'])
  exited.resolve(23)
  await exited.promise
  send(67, 0xe2)
  callbacks.exit()
  await done
  expect(events).toEqual(['A', '€', 'B', 'C', '�', '23'])
  expect(terminal.closed).toBe(true)
  pty.write('after exit')
  pty.resize(100, 20)
  pty.kill()
  expect(disposed).not.toHaveBeenCalled()
})

it.each(['SIGTERM' as const, constants.signals.SIGTERM])('maps Bun signal %s to node-pty exit status', async (signalCode) => {
  const terminal = { closed: false, close() { this.closed = true }, write: vi.fn(() => 1), resize: vi.fn() }
  const kill = vi.fn()
  const spawn = bunTerminalSpawn('linux', {
    Terminal: vi.fn(),
    spawn(_argv, { terminal: callbacks }) {
      callbacks.exit()
      return { terminal, pid: 123, kill, signalCode, exited: Promise.resolve(143) }
    },
  })!
  const pty = spawn('shell', [], options)
  const done = new Promise(resolve => pty.onExit(resolve))
  pty.write('x')
  pty.resize(90, 30)
  pty.kill()
  expect(terminal.write).toHaveBeenCalledWith('x')
  expect(terminal.resize).toHaveBeenCalledWith(90, 30)
  expect(kill).toHaveBeenCalledWith('SIGHUP')
  await expect(done).resolves.toEqual({ exitCode: 0, signal: constants.signals.SIGTERM })
})

const nativeSpawn = bunTerminalSpawn(process.platform)
const nativeTest = it.skipIf(!process.versions.bun || process.platform === 'win32')
nativeTest('runs a shell with terminal I/O and resize through the local provider', async ({ onTestFinished }) => {
  const ctx = new Context()
  const fiber = await ctx.plugin(LocalSubprocessRuntime)
  onTestFinished(() => fiber.dispose())
  const handle = await ctx.subprocess.spawnTerminal({
    argv: ['/bin/sh', '-c', 'stty -echo; printf "ready\\342"; read -r line; printf "\\202\\254%s " "$line"; stty size; exit 17'],
    ...options, terminalType: options.name, graceMs: 500,
  })
  let output = ''
  handle.output.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  await expect.poll(() => output).toBe('ready')
  await handle.resize(97, 31)
  await handle.write('hello\n')
  await expect(handle.done).resolves.toEqual({ exitCode: 17, signal: null })
  expect(output).toBe('ready€hello 31 97\r\n')
  await handle.terminate()
})

nativeTest('kills a live shell and reports its numeric signal after the last output', async ({ onTestFinished }) => {
  const pty = nativeSpawn!('/bin/sh', ['-c', 'trap \'printf tail; trap - TERM; kill -TERM $$\' TERM; printf ready; read -r line'], options)
  let output = ''
  pty.onData((text) => {
    output += text
  })
  const done = new Promise<{ exitCode: number; signal?: number }>(resolve => pty.onExit(resolve))
  onTestFinished(async () => {
    pty.kill('SIGKILL')
    await done
  })
  await expect.poll(() => output).toBe('ready')
  pty.pause()
  pty.kill('SIGTERM')
  await expect(done).resolves.toEqual({ exitCode: 0, signal: constants.signals.SIGTERM })
  expect(output).toBe('readytail')
  pty.resize(10, 10)
  pty.write('after exit')
})

nativeTest('preserves native spawn errors for a missing executable or working directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pty-'))
  const missing = join(root, 'absent')
  try {
    expect(() => nativeSpawn!(missing, [], options)).toThrow(expect.objectContaining({ code: 'ENOENT' }))
    expect(() => nativeSpawn!('/bin/sh', ['-c', 'exit'], { ...options, cwd: missing })).toThrow(expect.objectContaining({ code: 'ENOENT' }))
  } finally {
    rmSync(root, { recursive: true })
  }
})
