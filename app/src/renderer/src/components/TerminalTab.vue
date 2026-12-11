<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import type { Tab } from '../store'
import { errMsg, openVm, toast, vmById } from '../store'

const props = defineProps<{ tab: Tab; active: boolean }>()

const hostEl = ref<HTMLDivElement>()
const status = ref<'connecting' | 'connected' | 'closed' | 'error'>('connecting')
const statusMsg = ref('正在连接…')
const fontSize = ref(14)
const termId = ref<string | null>(null)
const pasteConfirmText = ref<string | null>(null)

const vm = computed(() => vmById(props.tab.vmId))
const pasteLineCount = computed(() => (pasteConfirmText.value ? pasteConfirmText.value.split(/\r\n|\r|\n/).length : 0))
const pastePreview = computed(() => {
  if (!pasteConfirmText.value) return ''
  const lines = pasteConfirmText.value.split(/\r\n|\r|\n/)
  const head = lines.slice(0, 12).join('\n')
  return lines.length > 12 ? `${head}\n…（共 ${lines.length} 行）` : head
})

let term: Terminal | null = null
let fitAddon: FitAddon | null = null
let ro: ResizeObserver | null = null
let resizeTimer: ReturnType<typeof setTimeout> | null = null
let ackTimer: ReturnType<typeof setTimeout> | null = null
let ackPending = 0
let lastCols = 0
let lastRows = 0
let offData: (() => void) | null = null
let offExit: (() => void) | null = null

function flushAck(): void {
  if (ackTimer) {
    clearTimeout(ackTimer)
    ackTimer = null
  }
  if (ackPending > 0 && termId.value) {
    const bytes = ackPending
    ackPending = 0
    window.api.ackTerminal(termId.value, bytes)
  }
}

function isContainerVisible(): boolean {
  const el = hostEl.value
  return Boolean(props.active && el && el.clientWidth > 20 && el.clientHeight > 20)
}

function fitAndResize(forceSend = false): { cols: number; rows: number } {
  if (!term || !fitAddon || !isContainerVisible()) {
    return { cols: lastCols || 100, rows: lastRows || 30 }
  }
  try {
    fitAddon.fit()
  } catch {
    return { cols: lastCols || 100, rows: lastRows || 30 }
  }
  const cols = term.cols
  const rows = term.rows
  if (cols > 0 && rows > 0) {
    const changed = cols !== lastCols || rows !== lastRows
    lastCols = cols
    lastRows = rows
    if (termId.value && status.value === 'connected' && (changed || forceSend)) {
      window.api.resizeTerminal(termId.value, cols, rows)
    }
  }
  return { cols: cols || 100, rows: rows || 30 }
}

function scheduleFit(): void {
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = setTimeout(() => {
    resizeTimer = null
    fitAndResize()
  }, 50)
}

async function copySelection(): Promise<boolean> {
  if (!term || !term.hasSelection()) return false
  const text = term.getSelection()
  if (!text) return false
  await window.api.writeClipboard(text)
  term.clearSelection()
  toast('已复制到剪贴板', 'ok')
  return true
}

async function handlePaste(): Promise<void> {
  if (!term || status.value !== 'connected') return
  const text = await window.api.readClipboard()
  if (!text) return
  if (/\r|\n/.test(text)) {
    pasteConfirmText.value = text
    return
  }
  term.paste(text)
  term.focus()
}

function confirmPaste(): void {
  const text = pasteConfirmText.value
  pasteConfirmText.value = null
  if (text && term && status.value === 'connected') {
    term.paste(text)
    term.focus()
  }
}

function cancelPaste(): void {
  pasteConfirmText.value = null
  term?.focus()
}

async function handleContextMenu(): Promise<void> {
  if (await copySelection()) return
  await handlePaste()
}

function adjustFont(delta: number): void {
  const next = Math.min(22, Math.max(11, fontSize.value + delta))
  if (next === fontSize.value) return
  fontSize.value = next
  if (term) {
    term.options.fontSize = next
    fitAndResize(true)
    term.focus()
  }
}

function clearScreen(): void {
  term?.clear()
  term?.focus()
}

async function connect(): Promise<void> {
  if (!term) return
  if (termId.value && status.value === 'connected') {
    const oldId = termId.value
    termId.value = null
    props.tab.termId = undefined
    await window.api.closeTerminal(oldId).catch(() => {})
  }

  flushAck()
  ackPending = 0
  status.value = 'connecting'
  statusMsg.value = '正在建立独立 SSH 连接…'

  const dims = fitAndResize()
  const targetLabel = props.tab.containerId
    ? `容器 ${props.tab.containerName || props.tab.containerId.slice(0, 12)}`
    : `${vm.value?.username || ''}@${vm.value?.host || ''}`
  term.writeln(`\x1b[90m正在通过独立 SSH 通道连接到 ${targetLabel}…\x1b[0m`)

  try {
    const res = await window.api.openTerminal(props.tab.vmId, {
      cols: dims.cols,
      rows: dims.rows,
      containerId: props.tab.containerId,
      containerName: props.tab.containerName
    })
    termId.value = res.termId
    props.tab.termId = res.termId
    status.value = 'connected'
    statusMsg.value = '已连接'
    await nextTick()
    fitAndResize(true)
    term.focus()
  } catch (e) {
    const msg = errMsg(e)
    status.value = 'error'
    statusMsg.value = '连接失败'
    term.writeln(`\r\n\x1b[31m[连接失败] ${msg}\x1b[0m`)
    toast('终端连接失败: ' + msg, 'error')
  }
}

onMounted(async () => {
  const el = hostEl.value
  if (!el) return

  term = new Terminal({
    cursorBlink: true,
    fontSize: fontSize.value,
    fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, 'Microsoft YaHei UI', monospace",
    scrollback: 5000,
    theme: {
      background: '#070c18',
      foreground: '#e2e8f0',
      cursor: '#22d3ee',
      cursorAccent: '#070c18',
      selectionBackground: '#3b82f655',
      black: '#0f172a',
      red: '#f87171',
      green: '#4ade80',
      yellow: '#fbbf24',
      blue: '#60a5fa',
      magenta: '#c084fc',
      cyan: '#22d3ee',
      white: '#e2e8f0',
      brightBlack: '#475569',
      brightRed: '#fca5a5',
      brightGreen: '#86efac',
      brightYellow: '#fde047',
      brightBlue: '#93c5fd',
      brightMagenta: '#d8b4fe',
      brightCyan: '#67e8f9',
      brightWhite: '#f8fafc'
    }
  })

  fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.loadAddon(
    new WebLinksAddon((_event, uri) => {
      void window.api.openExternal(uri)
    })
  )

  term.open(el)

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true
    const key = ev.key.toLowerCase()
    if (ev.ctrlKey && ev.shiftKey && key === 'c') {
      ev.preventDefault()
      void copySelection()
      return false
    }
    if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && key === 'c' && term?.hasSelection()) {
      ev.preventDefault()
      void copySelection()
      return false
    }
    if ((ev.ctrlKey && ev.shiftKey && key === 'v') || (ev.ctrlKey && !ev.altKey && key === 'v')) {
      ev.preventDefault()
      void handlePaste()
      return false
    }
    return true
  })

  term.onData((data) => {
    if (termId.value && status.value === 'connected') {
      window.api.sendTermInput(termId.value, data)
    } else if ((status.value === 'closed' || status.value === 'error') && data === '\r') {
      void connect()
    }
  })

  offData = window.api.onTermData((id, chunk) => {
    if (id !== termId.value || !term) return
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    term.write(bytes, () => {
      ackPending += bytes.byteLength
      if (ackPending >= 10 * 1024) {
        flushAck()
      } else if (!ackTimer) {
        ackTimer = setTimeout(flushAck, 50)
      }
    })
  })

  offExit = window.api.onTermExit((ev) => {
    if (ev.termId !== termId.value) return
    flushAck()
    status.value = 'closed'
    termId.value = null
    props.tab.termId = undefined
    const detail = ev.reason
      ? ev.reason
      : ev.code != null
        ? `会话已结束（退出码 ${ev.code}）`
        : ev.signal
          ? `会话被信号终止（${ev.signal}）`
          : '会话已结束'
    statusMsg.value = detail
    term?.writeln(`\r\n\x1b[33m[${detail}] 按 Enter 或点击右上角「重新连接」可重启会话。\x1b[0m`)
  })

  ro = new ResizeObserver(() => scheduleFit())
  ro.observe(el)

  await nextTick()
  await connect()
})

watch(
  () => props.active,
  async (isActive) => {
    if (!isActive) return
    await nextTick()
    requestAnimationFrame(() => {
      fitAndResize()
      term?.focus()
    })
  }
)

onBeforeUnmount(() => {
  if (resizeTimer) clearTimeout(resizeTimer)
  if (ackTimer) clearTimeout(ackTimer)
  ro?.disconnect()
  offData?.()
  offExit?.()
  if (termId.value) {
    const id = termId.value
    termId.value = null
    props.tab.termId = undefined
    void window.api.closeTerminal(id)
  }
  term?.dispose()
  term = null
})
</script>

<template>
  <div class="ttab">
    <div class="bar">
      <button v-if="tab.vmId" class="ghost sm" title="返回该 VM 详情" @click="openVm(tab.vmId)">🖥️ VM</button>
      <span class="badge" :class="status">
        <i class="dot" :class="{ pulse: status === 'connected' }" />
        {{ statusMsg }}
      </span>
      <span class="mono muted ellipsis target">
        <template v-if="tab.containerId">
          docker exec · {{ tab.containerName || tab.containerId.slice(0, 12) }} @ {{ vm?.name }}
        </template>
        <template v-else-if="vm">
          {{ vm.username }}@{{ vm.host }}:{{ vm.port }}
        </template>
      </span>
      <span class="grow" />
      <span class="dim hint">选中 Ctrl+C 复制 · 右键复制/粘贴</span>
      <button class="ghost sm" title="缩小字号" @click="adjustFont(-1)">A-</button>
      <span class="dim mono" style="font-size: 11.5px">{{ fontSize }}px</span>
      <button class="ghost sm" title="放大字号" @click="adjustFont(1)">A+</button>
      <button class="ghost sm" title="清屏" @click="clearScreen">清空</button>
      <button
        :class="status === 'closed' || status === 'error' ? 'primary sm' : 'sm'"
        :disabled="status === 'connecting'"
        @click="connect"
      >
        <span :class="{ spin: status === 'connecting' }">⟳</span> 重新连接
      </button>
    </div>

    <div ref="hostEl" class="term-host" @contextmenu.prevent="handleContextMenu" />

    <!-- Multi-line paste safety confirmation modal -->
    <div v-if="pasteConfirmText !== null" class="modal-mask" @mousedown.self="cancelPaste">
      <div class="modal" style="width: 560px">
        <header>⚠️ 确认粘贴多行文本（共 {{ pasteLineCount }} 行）</header>
        <div class="body">
          <div class="muted" style="font-size: 12.5px">
            剪贴板包含换行符，直接粘贴到终端可能会立即依次执行其中的命令。请确认内容无误后再粘贴：
          </div>
          <pre class="paste-pre mono">{{ pastePreview }}</pre>
        </div>
        <footer>
          <button @click="cancelPaste">取消</button>
          <button class="primary" @click="confirmPaste">确认粘贴</button>
        </footer>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ttab { display: flex; flex-direction: column; height: 100%; background: #070c18; }
.bar { height: 42px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 12px; background: var(--panel); border-bottom: 1px solid var(--border); }
.target { font-size: 12px; }
.hint { font-size: 11.5px; }
.badge.connected { color: var(--green); }
.badge.connected .dot { background: var(--green); }
.badge.connecting { color: var(--blue); }
.badge.connecting .dot { background: var(--blue); }
.badge.closed { color: var(--yellow); }
.badge.closed .dot { background: var(--yellow); }
.badge.error { color: var(--red); }
.badge.error .dot { background: var(--red); }
.term-host { flex: 1; min-height: 0; padding: 8px 10px 6px; overflow: hidden; }
.term-host :deep(.xterm) { height: 100%; }
.paste-pre { margin: 0; max-height: 240px; overflow: auto; background: #060b16; border: 1px solid var(--border2); border-radius: 8px; padding: 10px 12px; font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-all; color: #e2e8f0; }
</style>
