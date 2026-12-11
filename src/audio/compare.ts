// 站台对照试听引擎。
//
// 设计要点（与题面逐条对应）：
// 1. 同一处报站点：position 给出两路各自录音内的声标时点（甲 2.000s ↔ 乙 1.250s），
//    切站时两路都从“同一报站位置”起播，不拿甲的开头比乙的后半句。
// 2. 只取窗口：每路用 HTTP Range + 自拼 WAV 头只抓该位置的字节，
//    从不整段下载；选中两站之前不发起任何音频请求，未选择的丙站永不请求。
// 3. 共同区间：窗口长度取两路录音在该位置附近“都能覆盖”的最长时长，
//    越过共同区间的位置（甲 5s，乙站无对应）明确给出“无对照片段”。
// 4. 每次只输出当前站台：换站先停旧节点再排新节点，旧声不留在输出端。
// 5. 不跳回开头：同一位置的重复点听/换站直接复用已解码窗口；
//    首次成功点听之后，从不在后台补齐整条录音。

import type {
  AlignmentSpec,
  CompareSnapshot,
  CompareState,
  ComparisonSpec,
  Manifest,
  PostId,
  RangeTrace,
} from './types'

type Post = 'A' | 'B'
const POSTS: Post[] = ['A', 'B']
const SAMPLE_RATE = 16000
// PCM 16bit mono 每秒字节数；与 manifest.bitrateBytesPerSec(500000) 只用于折算“已收到时长”
const BYTES_PER_SEC = SAMPLE_RATE * 2
// 换站调度余量：确保新声排在未来、不晚于 300ms 的验收余量
const SWITCH_LOOKAHEAD_SEC = 0.035
// 单个对照窗口上限 1.2s：保证第一处对照时每路已收到的录音不到该路时长的一半
const MAX_COMPARE_SEC = 1.2
const HZ_TOLERANCE = 45

interface WindowSpec {
  post: Post
  positionId: string
  anchorSec: number
  spanSec: number
  rangeStart: number
  rangeEnd: number
}

interface CachedWindow {
  id: string
  post: Post
  positionId: string
  anchorSec: number
  bytes: Uint8Array
  buffer: AudioBuffer | null
  trace: RangeTrace | null
}

// WAV 头（PCM 16bit mono），SampleRate/长度按窗口改写
function wavHeader(dataBytes: number): Uint8Array {
  const head = new Uint8Array(44)
  const view = new DataView(head.buffer)
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) head[at + i] = s.charCodeAt(i)
  }
  text(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, dataBytes, true)
  return head
}

function concatBytes(head: Uint8Array, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + body.length)
  out.set(head, 0)
  out.set(body, head.length)
  return out
}

export function classifyPostFrame(power: number, hz: number, spec: ComparisonSpec): PostId | null {
  if (power < 0.01) return null
  for (const post of spec.posts) {
    if (post.markerHz.some((f) => Math.abs(hz - f) <= HZ_TOLERANCE)) return post.id
  }
  return null
}

export class ComparisonEngine {
  private selected: Record<Post, boolean> = { A: false, B: false }
  private positionId: string | null = null
  private state: CompareState = 'idle'
  private activePost: Post | null = null
  private counterpartMissing = false
  private missingMessage: string | null = null
  private compareSpanSec: number | null = null
  private displayAnchor: Record<Post, number | null> = { A: null, B: null }

  private monitor: AudioWorkletNode | null = null
  private graphPromise: Promise<AudioContext> | null = null
  private node: AudioBufferSourceNode | null = null
  // 当前输出节点在音频时钟上的起播时刻、起点偏移与窗口长度，用于换站续播
  private nodeStartAt: number | null = null
  private nodeOffset: number | null = null
  private switchOffsetSec: number | null = null
  private playbackOffsetSec: number | null = null
  private token = 0
  private traceSeq = 0
  private controllers = new Set<AbortController>()

  private windows = new Map<string, CachedWindow>()
  private traces: RangeTrace[] = []
  private fetchedBytes: Record<Post, number> = { A: 0, B: 0 }
  private heardSec: Record<Post, number> = { A: 0, B: 0 }
  private repeatFetchedBytes = 0
  private repeatHits = 0

  private readinessMs: number | null = null
  private switchOnsetMs: number | null = null
  private firstListenOnsetMs: number | null = null
  // “选中第一处对照位置”的时刻；首次两路可校听等待从这里起算
  private prepStartAt: number | null = null
  private firstListenDone = false
  private pending: {
    kind: 'listen' | 'switch'
    post: Post
    positionId: string
    // 动作发生时的音频时钟（秒）与排定的声标起播时刻（秒），以及本段起播的窗口内偏移
    actionAudioSec: number
    scheduledAt: number
    offset: number
  } | null = null
  private lastSwitchDetail: string | null = null
  private firstMarkerOffsetMs: number | null = null
  private switchMarkerOffsetMs: number | null = null
  private traceFailed = false
  private outputFrames: { post: PostId; hz: number; positionId: string }[] = []
  private events: { at: number; kind: string; detail?: string }[] = []

  private listeners = new Set<() => void>()
  private emitQueued = false
  private snapshotCache: CompareSnapshot | null = null

  constructor(private readonly manifest: Manifest) {
    if (!manifest.comparison) throw new Error('清单缺少站台对照元数据')
  }

  private get spec(): ComparisonSpec {
    return this.manifest.comparison!
  }

  private postSpec(post: Post) {
    const spec = this.spec.posts.find((p) => p.id === post)
    if (!spec) throw new Error(`清单缺少 ${post} 站`)
    return spec
  }

  // —— 对外快照 ——

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  getSnapshot = (): CompareSnapshot => {
    if (!this.snapshotCache) this.snapshotCache = this.buildSnapshot()
    return this.snapshotCache
  }

  private buildSnapshot(): CompareSnapshot {
    const spec = this.spec
    const positions = spec.alignments.map((a: AlignmentSpec) => ({
      id: a.id,
      label: a.label,
      aSec: a.aSec,
      bSec: a.bSec,
      spanSec: a.spanSec,
      aMissing: a.aSec === null,
      bMissing: a.bSec === null,
    }))
    return {
      selected: { ...this.selected },
      positionId: this.positionId,
      state: this.state,
      activePost: this.activePost,
      readinessMs: this.readinessMs,
      switchOnsetMs: this.switchOnsetMs,
      switchOffsetSec: this.switchOffsetSec,
      playbackOffsetSec: this.playbackOffsetSec,
      firstListenOnsetMs: this.firstListenOnsetMs,
      counterpartMissing: this.counterpartMissing,
      missingMessage: this.missingMessage,
      compareSpanSec: this.compareSpanSec,
      displayAnchor: { ...this.displayAnchor },
      positions,
      traces: [...this.traces],
      stats: { A: this.statsFor('A'), B: this.statsFor('B') },
      repeatFetchedBytes: this.repeatFetchedBytes,
      repeatHits: this.repeatHits,
      lastSwitchDetail: this.lastSwitchDetail,
      firstMarkerOffsetMs: this.firstMarkerOffsetMs,
      switchMarkerOffsetMs: this.switchMarkerOffsetMs,
      traceFailed: this.traceFailed,
      receiveFraction: {
        A: this.fetchedBytes.A / (this.postSpec('A').durationSec * BYTES_PER_SEC),
        B: this.fetchedBytes.B / (this.postSpec('B').durationSec * BYTES_PER_SEC),
      },
      positionFullSec: { A: this.postSpec('A').durationSec, B: this.postSpec('B').durationSec },
      outputFrames: [...this.outputFrames],
      events: [...this.events],
    }
  }

  private emit() {
    if (this.emitQueued) return
    this.emitQueued = true
    queueMicrotask(() => {
      this.emitQueued = false
      this.snapshotCache = this.buildSnapshot()
      for (const fn of this.listeners) fn()
    })
  }

  private log(kind: string, detail?: string) {
    this.events.push({ at: performance.now(), kind, detail })
    this.emit()
  }

  private statsFor(post: Post) {
    const duration = this.postSpec(post).durationSec
    return {
      fetchedBytes: this.fetchedBytes[post],
      fetchedSec: this.fetchedBytes[post] / BYTES_PER_SEC,
      heardSec: this.heardSec[post],
      unheardBytes: Math.max(0, this.fetchedBytes[post] - Math.round(this.heardSec[post] * BYTES_PER_SEC)),
      expectedSec: duration,
    }
  }

  // —— 音频图 ——

  private ensureGraph(): Promise<AudioContext> {
    this.graphPromise ??= (async () => {
      const context = new AudioContext()
      await context.resume()
      await context.audioWorklet.addModule('./worklet/output-meter.js')
      const monitor = new AudioWorkletNode(context, 'output-meter', { outputChannelCount: [1] })
      monitor.port.onmessage = (event: MessageEvent<{ audioEndSec: number; power: number; hz: number }>) => {
        const data = event.data
        const post = classifyPostFrame(data.power, data.hz, this.spec)
        if (post) this.onAudibleFrame(post, data.hz, data.audioEndSec)
      }
      monitor.connect(context.destination)
      this.monitor = monitor
      return context
    })()
    return this.graphPromise
  }

  private onAudibleFrame(post: PostId, hz: number, audioEndSec: number) {
    if (post !== 'A' && post !== 'B') return
    this.heardSec[post] += 0.025
    const pending = this.pending
    if (!pending) return
    if (post !== pending.post) return
    const positionId = pending.positionId
    this.outputFrames.push({ post, hz, positionId })
    if (this.outputFrames.length > 200) this.outputFrames.shift()
    // 实际声标与画面所示对照时点的偏差 = 首个有声音频窗起点 - 排定的声标起播时刻。
    // 窗口 25ms，窗起点早于排定起点属正常包含关系，取非负值。
    // 换站续播时本段从同一相对点位起播，画面时点按“锚点 + 偏移”折算，偏差同样按排定起点计。
    const markerOffsetMs = Math.max(0, (audioEndSec - 0.025 - pending.scheduledAt) * 1000)
    // 动作→实际出声按音频时钟计量，避免消息到达抖动
    const onsetMs = Math.max(0, (audioEndSec - 0.025 - pending.actionAudioSec) * 1000)
    if (pending.kind === 'listen' && this.firstListenOnsetMs === null) {
      this.firstListenOnsetMs = onsetMs
    }
    if (pending.kind === 'switch' && this.switchOnsetMs === null) {
      this.switchOnsetMs = onsetMs
      this.switchMarkerOffsetMs = markerOffsetMs
      this.firstMarkerOffsetMs = markerOffsetMs
      const detail = `${this.postSpec(pending.post).label} 换站起声 ${onsetMs.toFixed(0)}ms，声标偏差 ${markerOffsetMs.toFixed(0)}ms（${positionId}）`
      this.lastSwitchDetail = detail
      this.log('compare-switch-onset', detail)
    }
    this.emit()
  }

  // —— 选择站台 ——

  setSelected(post: Post, on: boolean): void {
    if (this.selected[post] === on) return
    this.selected[post] = on
    this.log('compare-select', `${post}=${on}`)
    if (!this.selected.A || !this.selected.B) {
      // 取消任一站台 → 不能继续对照，当前输出立即停止
      this.halt()
      if (!this.selected.A && !this.selected.B) {
        this.state = 'idle'
        this.activePost = null
      } else {
        this.state = 'ready'
        this.activePost = null
      }
      this.prepStartAt = null
      this.readinessMs = null
    }
    this.emit()
  }

  // —— 选择对照位置 ——

  async selectPosition(id: string): Promise<void> {
    const alignment = this.spec.alignments.find((a) => a.id === id)
    if (!alignment) return
    const selectedPosts = POSTS.filter((p) => this.selected[p])
    if (selectedPosts.length !== 2) {
      // 首次选择两站是前置条件；未选齐时不发起任何请求
      this.log('compare-position-needs-both', id)
      return
    }
    this.positionId = id
    this.displayAnchor = {
      A: alignment.aSec,
      B: alignment.bSec,
    }
    const aMissing = alignment.aSec === null
    const bMissing = alignment.bSec === null
    this.counterpartMissing = aMissing || bMissing
    this.missingMessage = this.missingMessageFor(alignment, aMissing, bMissing)
    this.compareSpanSec = this.effectiveSpan(alignment)
    this.state = 'preparing'
    // “选中第一处对照位置”的时刻：仅首次（readinessMs 仍为空）记下
    if (this.readinessMs === null) this.prepStartAt = performance.now()
    this.emit()

    const token = ++this.token
    this.stopProduction()
    // 换到新位置后旧输出立即清空；点听/换站前面板显示“当前输出 —”
    this.activePost = null
    this.pending = null
    this.counterpartMissing = aMissing || bMissing
    this.firstListenOnsetMs = null
    this.switchOnsetMs = null
    this.firstMarkerOffsetMs = null
    this.switchMarkerOffsetMs = null
    this.lastSwitchDetail = null
    this.traceFailed = false

    // 预取两路：只抓该位置窗口，绝不整段；选中的两站并行
    const targets = (['A', 'B'] as Post[])
      .filter((p) => this.selected[p])
      .filter((p) => !this.positionMissing(alignment, p))
    await Promise.all(targets.map((p) => this.prepareWindow(p, alignment, token).catch(() => undefined)))
    if (token !== this.token) return
    // 首次两路可校听：从“选中第一处对照位置”起算；测试期望 ≤ 1.2s
    if (this.readinessMs === null && this.prepStartAt !== null) {
      this.readinessMs = performance.now() - this.prepStartAt
      this.log('compare-ready', `${id} 两路可校听 ${this.readinessMs.toFixed(0)}ms`)
    }
    // 预取完成只代表“可校听”；点听之前不排任何声音，也不在后台补整条
    this.state = 'ready'
    this.emit()
  }

  private positionMissing(alignment: AlignmentSpec, post: Post): boolean {
    return (post === 'A' ? alignment.aSec : alignment.bSec) === null
  }

  // 共同区间：从各自锚点起，两路录音都还能覆盖的最长时长。
  private effectiveSpan(alignment: AlignmentSpec): number | null {
    const spans: number[] = []
    if (alignment.aSec !== null) {
      spans.push(this.postSpec('A').durationSec - alignment.aSec)
    }
    if (alignment.bSec !== null) {
      spans.push(this.postSpec('B').durationSec - alignment.bSec)
    }
    if (spans.length === 0) return null
    return Math.min(alignment.spanSec, MAX_COMPARE_SEC, Math.min(...spans))
  }

  private missingMessageFor(alignment: AlignmentSpec, aMissing: boolean, bMissing: boolean): string | null {
    if (aMissing && bMissing) return '两路都没有该报站位置的录音'
    if (aMissing) return `甲站在 ${alignment.bSec?.toFixed(2)}s 处无对照片段（乙站录音更短）`
    if (bMissing) return `乙站在 ${alignment.aSec?.toFixed(2)}s 处无对照片段（乙站录音更短）`
    return null
  }

  // —— 对照窗口抓取 ——

  private windowSpec(post: Post, alignment: AlignmentSpec, spanSec: number): WindowSpec {
    const anchorSec = post === 'A' ? alignment.aSec! : alignment.bSec!
    const fileSec = this.postSpec(post).durationSec
    const span = Math.min(spanSec, fileSec - anchorSec)
    const start = Math.floor(anchorSec * SAMPLE_RATE) * 2 + 44
    const bytes = Math.ceil(span * SAMPLE_RATE) * 2
    return {
      post,
      positionId: alignment.id,
      anchorSec,
      spanSec: span,
      rangeStart: start,
      rangeEnd: start + bytes - 1,
    }
  }

  private async prepareWindow(post: Post, alignment: AlignmentSpec, token: number): Promise<AudioBuffer | null> {
    const span = this.effectiveSpan(alignment)
    if (span === null) return null
    const spec = this.windowSpec(post, alignment, span)
    const cacheId = `${post}:${alignment.id}:${spec.rangeStart}-${spec.rangeEnd}`
    const cached = this.windows.get(cacheId)
    if (cached?.buffer) {
      this.log('compare-window-cache-hit', cacheId)
      return cached.buffer
    }
    const controller = new AbortController()
    this.controllers.add(controller)
    const trace: RangeTrace = {
      id: ++this.traceSeq,
      post,
      file: this.postSpec(post).file,
      positionId: alignment.id,
      anchorSec: spec.anchorSec,
      spanSec: spec.spanSec,
      rangeStart: spec.rangeStart,
      rangeEnd: spec.rangeEnd,
      requestedAt: performance.now(),
      ttfbMs: null,
      bytesReceived: 0,
      completed: false,
      aborted: false,
      cacheHit: false,
      status: null,
    }
    this.traces.push(trace)
    this.emit()

    try {
      const response = await fetch(`./samples/${trace.file}`, {
        headers: { Range: `bytes=${spec.rangeStart}-${spec.rangeEnd}` },
        signal: controller.signal,
        cache: 'no-store',
      })
      trace.status = response.status
      trace.ttfbMs = performance.now() - trace.requestedAt
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          chunks.push(value)
          trace.bytesReceived += value.length
          this.fetchedBytes[post] += value.length
          this.emit()
        }
        if (token !== this.token) {
          trace.aborted = true
          controller.abort()
          await reader.cancel().catch(() => undefined)
          return null
        }
      }
      trace.completed = true
      const body = new Uint8Array(trace.bytesReceived)
      let offset = 0
      for (const chunk of chunks) {
        body.set(chunk, offset)
        offset += chunk.length
      }
      const wav = concatBytes(wavHeader(body.length), body)
      const context = await this.ensureGraph()
      if (token !== this.token) return null
      const buffer = await context.decodeAudioData(wav.buffer.slice(0))
      const entry: CachedWindow = {
        id: cacheId,
        post,
        positionId: alignment.id,
        anchorSec: spec.anchorSec,
        bytes: body,
        buffer,
        trace,
      }
      this.windows.set(cacheId, entry)
      return buffer
    } catch {
      this.traceFailed = true
      trace.aborted = trace.aborted || token !== this.token
      this.log('compare-window-failed', `${post} ${alignment.id}`)
      return null
    } finally {
      this.controllers.delete(controller)
      this.emit()
    }
  }

  // —— 点听 / 换站 ——

  async listen(positionId?: string, post?: Post): Promise<void> {
    if (positionId && positionId !== this.positionId) await this.selectPosition(positionId)
    if (!this.positionId) return
    const target = post && this.selected[post] ? post : (this.activePost ?? (this.selected.A ? 'A' : 'B'))
    await this.playPosition(target, 'listen')
  }

  // 换到另一路；未显式给出则切到当前未输出的那一路
  async switchPost(post?: Post): Promise<void> {
    if (!this.positionId) return
    const target = post ?? (this.activePost === 'A' ? 'B' : this.activePost === 'B' ? 'A' : 'A')
    if (!this.selected[target]) return
    await this.playPosition(target, 'switch')
  }

  private async playPosition(post: Post, kind: 'listen' | 'switch'): Promise<void> {
    const positionId = this.positionId!
    const alignment = this.spec.alignments.find((a) => a.id === positionId)
    if (!alignment) return
    // 换站动作让在途动作作废，但不中止已完成的窗口抓取；
    // 已解码的窗口留在缓存里，返回该位置时直接复用
    ++this.token
    const previous = this.stopProduction()
    this.activePost = post
    this.state = 'preparing'
    this.pending = null
    this.emit()

    if (this.positionMissing(alignment, post)) {
      // 该路在这一位置没有对应内容：明确提示，输出保持静默
      this.state = 'missing'
      this.counterpartMissing = true
      this.activePost = post
      this.missingMessage = post === 'A'
        ? `甲站在该位置无对照片段`
        : `乙站在该位置无对照片段`
      this.log('compare-missing', `${post} ${positionId}`)
      this.emit()
      return
    }

    this.counterpartMissing = false
    this.missingMessage = null
    const span = this.effectiveSpan(alignment)
    if (span === null) return
    // token 已在上方 stopProduction 之后由调用者递增；这里沿用当前 token，
    // 换站动作只替换输出节点，不使已解码窗口失效
    const token = this.token
    const spec = this.windowSpec(post, alignment, span)
    const cacheId = `${post}:${positionId}:${spec.rangeStart}-${spec.rangeEnd}`
    let buffer = this.windows.get(cacheId)?.buffer ?? null
    if (buffer) {
      this.repeatHits++
      this.log('compare-repeat-hit', cacheId)
    } else {
      // 缓存被挤出等少数情况：重新取该窗口，计入“重复取得的录音”
      this.repeatFetchedBytes += spec.rangeEnd - spec.rangeStart + 1
      this.log('compare-repeat-fetch', `${post} ${positionId}`)
      buffer = await this.prepareWindow(post, alignment, token)
    }
    if (!buffer || token !== this.token) {
      // 取音期间用户已经又换站/离开：这次动作作废
      return
    }

    const context = await this.ensureGraph()
    if (token !== this.token) return
    // 已切到该位置：在可对照的共同区间内从声标起播。
    // 换站时若旧节点仍在共同区间内播放，切换后从同一相对点位续播，不跳回开头，
    // 也不越过共同区间（越界则回落到锚点起点）。
    const actionAudioSec = context.currentTime
    let offset = 0
    if (kind === 'switch' && previous !== null) {
      const played = actionAudioSec - previous.startAt
      if (played > 0 && previous.offset + played < span) {
        offset = previous.offset + played
      }
    }
    this.switchOffsetSec = kind === 'switch' ? offset : null
    this.playbackOffsetSec = offset
    const startAt = actionAudioSec + SWITCH_LOOKAHEAD_SEC
    this.pending = { kind, post, positionId, actionAudioSec, scheduledAt: startAt, offset }
    const node = context.createBufferSource()
    node.buffer = buffer
    node.connect(this.monitor!)
    this.node = node
    this.nodeStartAt = startAt
    this.nodeOffset = offset
    this.state = 'playing'
    const firstEver = !this.firstListenDone
    node.start(startAt, offset)
    node.onended = () => {
      if (this.node === node) {
        this.node = null
        this.state = 'ready'
        this.pending = null
        this.emit()
      }
    }
    this.firstListenDone = true
    if (firstEver) {
      this.log('compare-first-listen', `${post} ${positionId}`)
    }
    this.log('compare-scheduled', `${post} ${positionId} 窗口 ${spec.spanSec.toFixed(2)}s 起播 +${(startAt - context.currentTime).toFixed(0)}ms`)
    this.emit()
  }

  private stopProduction(): { startAt: number; offset: number } | null {
    const previous = this.nodeStartAt !== null && this.nodeOffset !== null
      ? { startAt: this.nodeStartAt, offset: this.nodeOffset }
      : null
    if (this.node) {
      this.node.onended = null
      try {
        this.node.stop()
      } catch {
        // 已停止的节点重复 stop 会抛错
      }
      this.node = null
    }
    this.nodeStartAt = null
    this.nodeOffset = null
    return previous
  }

  halt(): void {
    ++this.token
    this.stopProduction()
    this.pending = null
    this.abortAllFetches()
    if (this.state === 'playing' || this.state === 'preparing') this.state = 'stopped'
    this.log('compare-halt')
    this.emit()
  }

  private abortAllFetches() {
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
  }

  // 离开该位置：旧声停止、旧窗口仍在缓存中（返回时复用，不重复取得）
  leavePosition(): void {
    this.halt()
    this.activePost = null
    this.state = this.selected.A && this.selected.B ? 'ready' : 'idle'
    this.log('compare-leave')
    this.emit()
  }

  getCachedWindowCount(): number {
    return this.windows.size
  }
}