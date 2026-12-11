import { EventEmitter } from 'events'
import { randomUUID } from 'crypto'
import type { ClientChannel } from 'ssh2'
import { SshSession } from './ssh'
import { redactVm, store } from './store'
import {
  buildDockerExecCommand,
  clampTerminalSize,
  MAX_TERMINALS_PER_VM,
  TerminalFlowController
} from './coreLogic'
import type { TermExitEvent, TermOpenOptions, TermOpenResult } from '@shared/types'

const IDLE_DISCONNECT_MS = 30_000
const FLUSH_INTERVAL_MS = 16

interface InteractiveVmPool {
  vmId: string
  session: SshSession | null
  connecting: Promise<SshSession> | null
  termIds: Set<string>
  idleTimer: NodeJS.Timeout | null
}

interface ActiveTerminal {
  termId: string
  vmId: string
  ownerWebContentsId: number
  channel: ClientChannel
  flow: TerminalFlowController
  pendingChunks: Buffer[]
  flushTimer: NodeJS.Timeout | null
  closed: boolean
  exitCode: number | null
  exitSignal: string | null
}

/**
 * Manages interactive SSH terminal sessions on a dedicated per-VM SSH connection,
 * completely isolated from the monitoring/tunnel SSH connection in VmManager.
 */
export class TerminalManager extends EventEmitter {
  private pools = new Map<string, InteractiveVmPool>()
  private terminals = new Map<string, ActiveTerminal>()

  private getPool(vmId: string): InteractiveVmPool {
    let pool = this.pools.get(vmId)
    if (!pool) {
      pool = { vmId, session: null, connecting: null, termIds: new Set(), idleTimer: null }
      this.pools.set(vmId, pool)
    }
    return pool
  }

  private clearIdleTimer(pool: InteractiveVmPool): void {
    if (pool.idleTimer) {
      clearTimeout(pool.idleTimer)
      pool.idleTimer = null
    }
  }

  private scheduleIdleDisconnect(pool: InteractiveVmPool): void {
    this.clearIdleTimer(pool)
    if (pool.termIds.size > 0 || !pool.session) return
    pool.idleTimer = setTimeout(() => {
      pool.idleTimer = null
      if (pool.termIds.size === 0 && pool.session) {
        const s = pool.session
        pool.session = null
        s.end()
      }
    }, IDLE_DISCONNECT_MS)
  }

  private async ensureInteractiveSession(vmId: string): Promise<SshSession> {
    const vm = store.getVm(vmId)
    if (!vm) throw new Error('虚拟机不存在')
    if (vm.kind !== 'ssh') throw new Error('演示虚拟机不支持 SSH 终端')

    const pool = this.getPool(vmId)
    this.clearIdleTimer(pool)

    if (pool.session?.connected) return pool.session
    if (pool.connecting) return pool.connecting

    const connectPromise = (async (): Promise<SshSession> => {
      const session = new SshSession({ ...vm })
      await session.connect(store.settings.proxy, {
        allowDirectFallback: store.settings.allowDirectFallback,
        onPinFingerprint: (fp) => {
          const updated = store.patchVm(vmId, { hostFingerprint: fp })
          if (updated) this.emit('vm-updated', redactVm(updated))
        }
      })

      pool.session = session
      session.on('close', () => {
        if (pool.session === session) pool.session = null
        this.clearIdleTimer(pool)
        for (const tid of [...pool.termIds]) {
          this.finalizeTerminal(tid, 'SSH 连接已断开')
        }
      })
      return session
    })()

    pool.connecting = connectPromise
    try {
      return await connectPromise
    } finally {
      if (pool.connecting === connectPromise) pool.connecting = null
    }
  }

  async open(vmId: string, ownerWebContentsId: number, opts: TermOpenOptions = {}): Promise<TermOpenResult> {
    const vm = store.getVm(vmId)
    if (!vm) throw new Error('虚拟机不存在')
    if (vm.kind !== 'ssh') throw new Error('演示虚拟机不支持 SSH 终端')

    const pool = this.getPool(vmId)
    if (pool.termIds.size >= MAX_TERMINALS_PER_VM) {
      throw new Error(`单台虚拟机最多同时打开 ${MAX_TERMINALS_PER_VM} 个终端，请先关闭部分终端标签`)
    }

    const { cols, rows } = clampTerminalSize(opts.cols, opts.rows)
    const cmd = opts.containerId ? buildDockerExecCommand(opts.containerId) : null
    const session = await this.ensureInteractiveSession(vmId)

    // Re-check quota after async connect in case concurrent opens happened
    if (pool.termIds.size >= MAX_TERMINALS_PER_VM) {
      this.scheduleIdleDisconnect(pool)
      throw new Error(`单台虚拟机最多同时打开 ${MAX_TERMINALS_PER_VM} 个终端，请先关闭部分终端标签`)
    }

    let channel: ClientChannel
    try {
      channel = cmd ? await session.execPty(cmd, cols, rows) : await session.openShell(cols, rows)
    } catch (e) {
      this.scheduleIdleDisconnect(pool)
      throw new Error(`打开远端终端失败: ${(e as Error).message}`)
    }

    const termId = randomUUID()
    const term: ActiveTerminal = {
      termId,
      vmId,
      ownerWebContentsId,
      channel,
      flow: new TerminalFlowController(),
      pendingChunks: [],
      flushTimer: null,
      closed: false,
      exitCode: null,
      exitSignal: null
    }

    this.terminals.set(termId, term)
    pool.termIds.add(termId)
    this.clearIdleTimer(pool)

    const pushChunk = (buf: Buffer): void => {
      if (term.closed || buf.length === 0) return
      term.pendingChunks.push(buf)
      if (!term.flushTimer) {
        term.flushTimer = setTimeout(() => this.flush(term), FLUSH_INTERVAL_MS)
      }
    }

    channel.on('data', (d: Buffer) => pushChunk(d))
    channel.stderr?.on('data', (d: Buffer) => pushChunk(d))
    channel.on('exit', (code: number | null, signal?: string | null) => {
      term.exitCode = code ?? null
      term.exitSignal = signal ?? null
    })
    channel.on('error', (err: Error) => {
      this.finalizeTerminal(termId, `终端通道错误: ${err.message}`)
    })
    channel.on('close', () => {
      this.finalizeTerminal(termId)
    })

    const title = opts.containerId
      ? `${opts.containerName || opts.containerId.slice(0, 12)} · ${vm.name}`
      : `${vm.name} (${vm.username}@${vm.host})`

    return { termId, title }
  }

  private flush(term: ActiveTerminal): void {
    term.flushTimer = null
    if (term.closed || term.pendingChunks.length === 0) return
    const merged =
      term.pendingChunks.length === 1 ? term.pendingChunks[0] : Buffer.concat(term.pendingChunks)
    term.pendingChunks = []

    const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
    if (term.flow.onEmit(bytes.byteLength)) {
      try {
        term.channel.pause()
      } catch {
        /* ignore */
      }
    }
    this.emit('data', term.ownerWebContentsId, term.termId, bytes)
  }

  private finalizeTerminal(termId: string, reason?: string): void {
    const term = this.terminals.get(termId)
    if (!term || term.closed) return
    if (term.flushTimer) {
      clearTimeout(term.flushTimer)
      this.flush(term)
    }
    term.closed = true
    this.terminals.delete(termId)

    const pool = this.pools.get(term.vmId)
    if (pool) {
      pool.termIds.delete(termId)
      this.scheduleIdleDisconnect(pool)
    }

    const payload: TermExitEvent = {
      termId,
      code: term.exitCode,
      signal: term.exitSignal,
      reason
    }
    this.emit('exit', term.ownerWebContentsId, payload)
  }

  write(termId: string, senderId: number, data: string): void {
    const term = this.terminals.get(termId)
    if (!term || term.closed || term.ownerWebContentsId !== senderId) return
    if (typeof data !== 'string' || data.length === 0) return
    try {
      term.channel.write(data)
    } catch {
      /* ignore write on closing channel */
    }
  }

  resize(termId: string, senderId: number, cols: number, rows: number): void {
    const term = this.terminals.get(termId)
    if (!term || term.closed || term.ownerWebContentsId !== senderId) return
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return
    const clamped = clampTerminalSize(cols, rows)
    try {
      term.channel.setWindow(clamped.rows, clamped.cols, 0, 0)
    } catch {
      /* ignore */
    }
  }

  ack(termId: string, senderId: number, bytes: number): void {
    const term = this.terminals.get(termId)
    if (!term || term.closed || term.ownerWebContentsId !== senderId) return
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return
    if (term.flow.onAck(bytes)) {
      try {
        term.channel.resume()
      } catch {
        /* ignore */
      }
    }
  }

  close(termId: string, senderId: number): void {
    const term = this.terminals.get(termId)
    if (!term || term.ownerWebContentsId !== senderId) return
    try {
      term.channel.close()
    } catch {
      /* ignore */
    }
    this.finalizeTerminal(termId, '已关闭终端')
  }

  closeAllForVm(vmId: string): void {
    const pool = this.pools.get(vmId)
    if (!pool) return
    this.clearIdleTimer(pool)
    for (const tid of [...pool.termIds]) {
      const term = this.terminals.get(tid)
      if (term) {
        try {
          term.channel.close()
        } catch {
          /* ignore */
        }
        this.finalizeTerminal(tid, '虚拟机已移除')
      }
    }
    if (pool.session) {
      const s = pool.session
      pool.session = null
      s.end()
    }
    this.pools.delete(vmId)
  }

  closeAll(): void {
    for (const vmId of [...this.pools.keys()]) {
      this.closeAllForVm(vmId)
    }
  }
}

export const terminalManager = new TerminalManager()
