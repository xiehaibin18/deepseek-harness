/** POSIX Bun.Terminal transport for the local subprocess provider. */
import { EventEmitter } from 'node:events'
import { constants } from 'node:os'
import type { IPtyForkOptions } from 'node-pty'
import type { LocalPty } from './terminal.ts'

type PtyOptions = Required<Pick<IPtyForkOptions, 'cols' | 'rows' | 'name' | 'cwd' | 'env'>>

interface BunTerminal {
  readonly closed: boolean
  write(data: string | Uint8Array): number
  resize(cols: number, rows: number): void
  close(): void
}

// Keep Bun's ambient types out of the Node provider's declarations.
declare const Bun: {
  Terminal?: object
  spawn(argv: string[], options: Pick<PtyOptions, 'cwd' | 'env'> & {
    terminal: Pick<PtyOptions, 'cols' | 'rows' | 'name'> & {
      data(terminal: BunTerminal, chunk: Uint8Array): void
      exit(): void
    }
  }): {
    pid: number
    terminal: BunTerminal
    exited: Promise<number>
    signalCode: NodeJS.Signals | number | null
    kill(signal: string): void
  }
}

function spawnBunTerminal(runtime: typeof Bun, file: string, args: string[], options: PtyOptions): LocalPty {
  const events = new EventEmitter<{ data: [string]; exit: [{ exitCode: number; signal?: number }] }>()
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  const eof = Promise.withResolvers<void>()
  let pausedOutput: string[] | undefined

  function deliver(text: string): void {
    if (!text) return
    if (pausedOutput === undefined) events.emit('data', text)
    else pausedOutput.push(text)
  }

  function resume(): void {
    const queued = pausedOutput
    pausedOutput = undefined
    if (queued !== undefined) for (const text of queued) deliver(text)
  }

  const child = runtime.spawn([file, ...args], {
    cwd: options.cwd,
    env: options.env,
    terminal: {
      cols: options.cols, rows: options.rows, name: options.name,
      data(_terminal, chunk) { deliver(decoder.decode(chunk, { stream: true })) },
      exit() { eof.resolve() },
    },
  })

  void Promise.all([child.exited, eof.promise]).then(([code]) => {
    child.terminal.close()
    resume()
    deliver(decoder.decode())
    const signal = child.signalCode
    events.emit('exit', signal === null ? { exitCode: code } : {
      exitCode: 0, signal: typeof signal === 'number' ? signal : constants.signals[signal],
    })
  })

  return {
    pid: child.pid,
    onData(listener) {
      events.on('data', listener)
      return { dispose() { events.off('data', listener) } }
    },
    onExit(listener) {
      events.on('exit', listener)
      return { dispose() { events.off('exit', listener) } }
    },
    pause() { if (!child.terminal.closed) pausedOutput ??= [] },
    resume,
    write(data) { if (!child.terminal.closed) child.terminal.write(data) },
    resize(cols, rows) { if (!child.terminal.closed) child.terminal.resize(cols, rows) },
    kill(signal = 'SIGHUP') { if (!child.terminal.closed) child.kill(signal) },
  }
}

/**
 * Select the native terminal transport when the host provides POSIX Bun.Terminal.
 * @param platform - Execution platform of the provider.
 * @param runtime - Host Bun API when available.
 * @returns The native spawn function, or undefined for a node-pty host.
 */
export function bunTerminalSpawn(
  platform: NodeJS.Platform, runtime = typeof Bun === 'undefined' ? undefined : Bun,
): ((file: string, args: string[], options: PtyOptions) => LocalPty) | undefined {
  if (platform === 'win32' || typeof runtime?.Terminal !== 'function') return undefined
  return (file, args, options) => spawnBunTerminal(runtime, file, args, options)
}
