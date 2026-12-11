// 校听领域类型与稿件清单
export type VersionId = 'R1' | 'R2'

export interface VersionSpec {
  id: VersionId
  label: string
  files: [string, string]
  markerHz: [number, number]
}

export interface Manifest {
  scriptName: string
  title: string
  segmentMs: number
  sampleRate: number
  segments: { index: 1 | 2; role: string; text: string }[]
  versions: VersionSpec[]
  comparison?: ComparisonSpec
}

// —— 站台对照试听 ——
// 甲(A)/乙(B)两路录音时长不同，靠 alignment 给出同一报站位置在各自录音里的声标时点。
// 丙(C)仅作为“未选择不下载”的样本存在于清单，界面不提供选择。
export type PostId = 'A' | 'B' | 'C'

export interface PostSpec {
  id: PostId
  label: string
  file: string
  durationSec: number
  markerHz: number[]
}

export interface AlignmentSpec {
  id: string
  label: string
  aSec: number | null
  aHz: number | null
  bSec: number | null
  bHz: number | null
  spanSec: number
}

export interface ComparisonSpec {
  bitrateBytesPerSec: number
  posts: PostSpec[]
  alignments: AlignmentSpec[]
}

export interface RangeTrace {
  id: number
  post: PostId
  file: string
  positionId: string
  anchorSec: number
  spanSec: number
  rangeStart: number
  rangeEnd: number
  requestedAt: number
  ttfbMs: number | null
  bytesReceived: number
  completed: boolean
  aborted: boolean
  cacheHit: boolean
  status: number | null
}

export type CompareState = 'idle' | 'preparing' | 'ready' | 'playing' | 'missing' | 'stopped'

export interface CompareSnapshot {
  selected: Record<'A' | 'B', boolean>
  positionId: string | null
  state: CompareState
  activePost: 'A' | 'B' | null
  // 首次选择两站 → 选中第一处对照位置至两路都可校听（两路首个窗口解码完成）
  readinessMs: number | null
  // 点击换站 → 对应位置实际出声（最近一次）
  switchOnsetMs: number | null
  // 换站时在共同区间内已播到的相对点位（秒）：切换后从同一报站时点续播，不跳回开头
  switchOffsetSec: number | null
  // 当前输出在窗口内已起播的偏移（秒）；换站续播后画面时点按“锚点 + 偏移”折算
  playbackOffsetSec: number | null
  // 首次点听 → 实际出声
  firstListenOnsetMs: number | null
  counterpartMissing: boolean
  missingMessage: string | null
  // 当前有效对照窗口长度（秒），由两路共同覆盖区间决定
  compareSpanSec: number | null
  // 画面所示对照时点（秒）：两路各自录音内的定位
  displayAnchor: Record<'A' | 'B', number | null>
  positions: {
    id: string
    label: string
    aSec: number | null
    bSec: number | null
    spanSec: number
    aMissing: boolean
    bMissing: boolean
  }[]
  traces: RangeTrace[]
  stats: Record<'A' | 'B', PostStats>
  repeatFetchedBytes: number
  repeatHits: number
  lastSwitchDetail: string | null
  // 实际出声 vs 画面所示对照时点的偏差：本段音频（AFTER_ACTION）首次可达声标帧相对请求的偏移
  firstMarkerOffsetMs: number | null
  switchMarkerOffsetMs: number | null
  traceFailed: boolean
  // 每路已收到的录音“时长”与本次完整录音时长的比；要求 < 0.5
  receiveFraction: Record<'A' | 'B', number>
  positionFullSec: Record<'A' | 'B', number>
  // 本次对照监听中实际播出的声标帧（用于“实际出声”核对）
  outputFrames: { post: PostId; hz: number; positionId: string }[]
  events: TimelineEvent[]
}

export interface PostStats {
  fetchedBytes: number
  fetchedSec: number
  heardSec: number
  unheardBytes: number
  expectedSec: number
}

export type EngineState = 'idle' | 'loading' | 'playing' | 'stopped' | 'finished'

// 单次音频抓取的完整轨迹：换版中止时 bytesReceived 即“已传到浏览器却未播放”的计量来源
export interface FetchTrace {
  id: number
  url: string
  version: VersionId
  segment: 1 | 2
  requestedAt: number
  headersAt?: number
  ttfbMs?: number
  bytesReceived: number
  bytesTotal?: number
  completed: boolean
  aborted: boolean
  status?: number
}

// worklet 上报帧，附浏览器侧 performance.now() 到达时间与音频时钟窗边界
export interface MeterFrame {
  at: number
  frame: number
  audioEndSec: number
  power: number
  hz: number
  band: VersionId | 'silent' | 'unknown'
}

export interface TimelineEvent {
  at: number
  kind: string
  detail?: string
}

export interface Signature {
  version: VersionId
  scriptName: string
  signedAt: number
  finishedAt: number
  onsetMs: number
  seamGapMs: number
}

export interface EngineSnapshot {
  state: EngineState
  activeVersion: VersionId | null
  finishedVersion: VersionId | null
  currentSegment: 0 | 1 | 2
  signableVersion: VersionId | null
  onsetMs: number | null
  seamGapMs: number | null
  traces: FetchTrace[]
  meter: MeterFrame[]
  events: TimelineEvent[]
  signatures: Signature[]
  lastReject: string | null
  // 换版/停止动作发生时的 AudioContext 时钟（秒），用于按音频时钟而非消息到达时间判定
  switchAudioClock: number | null
  stopAudioClock: number | null
}
