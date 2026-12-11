import { useSyncExternalStore, useState } from 'react'
import type { AuditionEngine } from './audio/engine'
import type { ComparisonEngine } from './audio/compare'
import type { CompareSnapshot, EngineSnapshot, Manifest } from './audio/types'

export interface AppProps {
  engine: AuditionEngine
  compare: ComparisonEngine
  manifest: Manifest
}

const STATE_TEXT: Record<EngineSnapshot['state'], string> = {
  idle: '待校听',
  loading: '取音中',
  playing: '试听中',
  stopped: '已停止',
  finished: '两段已听完',
}

const COMPARE_STATE_TEXT: Record<CompareSnapshot['state'], string> = {
  idle: '待选择两站',
  preparing: '取对照片段中',
  ready: '可校听',
  playing: '对照试听中',
  missing: '该位置无对照片段',
  stopped: '已停止',
}

function formatClock(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

export function App({ engine, compare, manifest }: AppProps) {
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot)
  const signable = snap.signableVersion !== null && snap.state === 'finished'
  // 读稿门控：未勾选确认前，两个试听按钮一律禁用
  const [readAck, setReadAck] = useState(false)

  return (
    <main>
      <header>
        <p className="eyebrow">站务 · 交班前校听</p>
        <h1>换乘广播校听台</h1>
        <p className="sub">两版共用稿名：<strong>{manifest.scriptName}</strong>（{manifest.title}）</p>
      </header>

      <section className="card script-card" aria-label="广播原稿">
        <h2>① 先读稿</h2>
        <ol className="script-lines">
          {manifest.segments.map((seg) => (
            <li key={seg.index}>
              <span className="seg-role">第 {seg.index} 段 · {seg.role}</span>
              <span className="seg-text">{seg.text}</span>
            </li>
          ))}
        </ol>
        <p className="marker-note">
          声标（合成纯音，用于核对实际播出）：旧版 R1 = 260 / 340 Hz，现行版 R2 = 440 / 520 Hz；每段录音 {manifest.segmentMs} 毫秒。
        </p>
        <label className="read-confirm">
          <input
            id="read-ack"
            type="checkbox"
            checked={readAck}
            onChange={(e) => setReadAck(e.target.checked)}
          />
          我已读完上述稿件，再开始试听
        </label>
      </section>

      <section className="card" aria-label="校听操作">
        <h2>② 选版 · 完整校听 · 停止 · 签认</h2>
        <div className="tools">
          <button className="play old" data-testid="play-R1" data-version="R1" disabled={!readAck}>试听旧版 R1</button>
          <button className="play current" data-testid="play-R2" data-version="R2" disabled={!readAck}>试听现行版 R2</button>
          <button className="stop" data-testid="stop">停止</button>
          <button className="sign" data-testid="sign" disabled={!signable}>
            {signable ? `签认 ${snap.signableVersion}` : '签认（需完整听完两段）'}
          </button>
        </div>

        <div className="status-grid" data-testid="status-panel">
          <div><span>状态</span><strong data-testid="state">{STATE_TEXT[snap.state]}</strong></div>
          <div><span>当前版本</span><strong data-testid="active-version">{snap.activeVersion ?? '—'}</strong></div>
          <div><span>当前段落</span><strong data-testid="segment">{snap.currentSegment === 0 ? '—' : `第 ${snap.currentSegment} 段`}</strong></div>
          <div><span>可签认版本</span><strong data-testid="signable">{snap.signableVersion ?? '不可签认'}</strong></div>
          <div>
            <span>点击→实际起声</span>
            <strong data-testid="onset">{snap.onsetMs === null ? '—' : `${snap.onsetMs.toFixed(1)} ms`}</strong>
          </div>
          <div>
            <span>两段接缝间隔（实测）</span>
            <strong data-testid="seam">{snap.seamGapMs === null ? '—' : `${snap.seamGapMs.toFixed(1)} ms`}</strong>
          </div>
        </div>
        {snap.lastReject && <p className="reject" role="alert" data-testid="reject">{snap.lastReject}</p>}
      </section>

      <section className="card" aria-label="实时声学监测">
        <h2>③ 输出实测（AudioWorklet 旁路表，25ms 一帧）</h2>
        <MeterStrip engine={engine} />
      </section>

      <section className="card" aria-label="音频抓取轨迹">
        <h2>④ 网络抓取轨迹（字节级计量）</h2>
        <table className="traces" data-testid="traces">
          <thead>
            <tr><th>文件</th><th>版本/段</th><th>TTFB</th><th>已收字节</th><th>完整</th><th>中止</th></tr>
          </thead>
          <tbody>
            {snap.traces.length === 0 && (
              <tr><td colSpan={6} className="muted">尚未点开任何播报——未点开的音频不会整段取得</td></tr>
            )}
            {snap.traces.map((t) => (
              <tr key={t.id} data-testid={`trace-${t.version}-${t.segment}`}>
                <td>{t.url.replace('./samples/', '')}</td>
                <td>{t.version} 第{t.segment}段</td>
                <td>{t.ttfbMs === undefined ? '—' : `${t.ttfbMs.toFixed(0)} ms`}</td>
                <td data-testid={`bytes-${t.version}-${t.segment}`}>{t.bytesReceived}</td>
                <td>{t.completed ? '是' : '否'}</td>
                <td>{t.aborted ? '是' : '否'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card" aria-label="签认回查">
        <h2>⑤ 签认记录（本机持久化，可回查）</h2>
        {snap.signatures.length === 0 ? (
          <p className="muted">暂无签认</p>
        ) : (
          <ul className="sign-list" data-testid="signatures">
            {snap.signatures.map((s, i) => (
              <li key={i}>
                <strong>{s.version}</strong>
                <span>稿名：{s.scriptName}</span>
                <span>签认时间：{formatClock(s.signedAt)}</span>
                <span>起声 {s.onsetMs.toFixed(1)} ms｜接缝 {s.seamGapMs.toFixed(1)} ms</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card" aria-label="事件日志">
        <h2>事件日志</h2>
        <ul className="event-log" data-testid="events">
          {snap.events.map((e, i) => (
            <li key={i}><code>{e.at.toFixed(1)}</code> {e.kind}{e.detail ? ` — ${e.detail}` : ''}</li>
          ))}
        </ul>
      </section>

      <StationCompare compare={compare} />
    </main>
  )
}

// —— 站台对照试听 ——
// 校听员先勾选两站（默认未选，两站未选齐前不取任何音频），再选一处报站位置，
// 点听当前站台或换站；每次只输出当前选中的站台。
function StationCompare({ compare }: { compare: ComparisonEngine }) {
  const snap = useSyncExternalStore(compare.subscribe, compare.getSnapshot)
  const positions = snap.positions
  const current = positions.find((p) => p.id === snap.positionId)
  const both = snap.selected.A && snap.selected.B
  const aLabel = '甲站'
  const bLabel = '乙站'

  return (
    <section className="card" aria-label="站台对照试听" data-testid="compare-card">
      <h2>⑥ 站台对照试听（同一处报站点，甲乙两版对照）</h2>
      <p className="marker-note">
        两路录音时长不同，但同一报站位置的声标时点已给出：甲站在 2.00s 的报站点，乙站在 1.25s；
        对照从“两路各自的同一报站位置”起播，不拿一处的开头比另一处的后半句。
      </p>

      <div className="compare-tools">
        <span className="compare-label">选择站台：</span>
        <label className="station-check">
          <input
            type="checkbox"
            data-testid="select-A"
            checked={snap.selected.A}
            onChange={(e) => compare.setSelected('A', e.target.checked)}
          />
          甲站
        </label>
        <label className="station-check">
          <input
            type="checkbox"
            data-testid="select-B"
            checked={snap.selected.B}
            onChange={(e) => compare.setSelected('B', e.target.checked)}
          />
          乙站
        </label>
        <span className="muted">丙站未提供选择，也不下载。</span>
      </div>

      <div className="compare-tools">
        <span className="compare-label">对照位置：</span>
        {positions.map((p) => (
          <button
            key={p.id}
            className={p.id === snap.positionId ? 'pos active' : 'pos'}
            data-testid={`position-${p.id}`}
            disabled={!both}
            onClick={() => void compare.selectPosition(p.id)}
          >
            {p.label}（甲 {p.aSec === null ? '无' : `${p.aSec.toFixed(2)}s`} / 乙 {p.bSec === null ? '无' : `${p.bSec.toFixed(2)}s`}）
          </button>
        ))}
      </div>

      <div className="compare-tools">
        <button
          className="prefix-A"
          data-testid="listen-A"
          disabled={!both || !snap.positionId}
          onClick={() => void compare.listen(snap.positionId ?? undefined, 'A')}
        >{`听${aLabel}`}</button>
        <button
          className="prefix-B"
          data-testid="listen-B"
          disabled={!both || !snap.positionId}
          onClick={() => void compare.listen(snap.positionId ?? undefined, 'B')}
        >{`听${bLabel}`}</button>
        <button
          className="switch"
          data-testid="switch-post"
          disabled={!both || !snap.positionId}
          onClick={() => void compare.switchPost()}
        >{`换站（当前输出：${snap.activePost === null ? '无' : snap.activePost === 'A' ? aLabel : bLabel}）`}</button>
        <button className="stop" data-testid="compare-stop" disabled={snap.state === 'idle'} onClick={() => compare.leavePosition()}>
          离开该位置
        </button>
      </div>

      <div className="status-grid compare-status" data-testid="compare-status">
        <div><span>状态</span><strong data-testid="compare-state">{COMPARE_STATE_TEXT[snap.state]}</strong></div>
        <div>
          <span>当前输出</span>
          <strong data-testid="compare-active">{snap.activePost === null ? '—' : snap.activePost === 'A' ? aLabel : bLabel}</strong>
        </div>
        <div>
          <span>画面所示对照时点（含续播偏移）</span>
          <strong data-testid="compare-anchor">
            {current
              ? `甲 ${current.aSec === null ? '无' : `${(current.aSec + (snap.playbackOffsetSec ?? 0)).toFixed(2)}s`} / 乙 ${current.bSec === null ? '无' : `${(current.bSec + (snap.playbackOffsetSec ?? 0)).toFixed(2)}s`}`
              : '—'}
          </strong>
        </div>
        <div>
          <span>可选两路长达</span>
          <strong data-testid="compare-span">{snap.compareSpanSec === null ? '—' : `${snap.compareSpanSec.toFixed(2)} s`}</strong>
        </div>
        <div>
          <span>首次两路可校听</span>
          <strong data-testid="compare-readiness">{snap.readinessMs === null ? '—' : `${snap.readinessMs.toFixed(0)} ms`}</strong>
        </div>
        <div>
          <span>点听→实际出声</span>
          <strong data-testid="compare-first-onset">{snap.firstListenOnsetMs === null ? '—' : `${snap.firstListenOnsetMs.toFixed(0)} ms`}</strong>
        </div>
        <div>
          <span>换站→实际出声</span>
          <strong data-testid="compare-switch-onset">{snap.switchOnsetMs === null ? '—' : `${snap.switchOnsetMs.toFixed(0)} ms`}</strong>
        </div>
        <div>
          <span>换站续播点位</span>
          <strong data-testid="compare-switch-offset">{snap.switchOffsetSec === null ? '—' : `${snap.switchOffsetSec.toFixed(2)} s`}</strong>
        </div>
        <div>
          <span>声标偏差（实际 vs 画面）</span>
          <strong data-testid="compare-marker-offset">{snap.switchMarkerOffsetMs === null ? '—' : `${snap.switchMarkerOffsetMs.toFixed(0)} ms`}</strong>
        </div>
      </div>

      {snap.counterpartMissing && (
        <p className="missing" role="status" data-testid="compare-missing">
          无对照片段：{snap.missingMessage}
        </p>
      )}

      <div className="compare-stats" data-testid="compare-stats">
        {(['A', 'B'] as const).map((id) => {
          const stats = snap.stats[id]
          const fraction = snap.receiveFraction[id]
          return (
            <div key={id} data-testid={`stats-${id}`}>
              <strong>{id === 'A' ? aLabel : bLabel}</strong>
              <span>已收到 {stats.fetchedBytes}B（{fraction < 0.005 ? '<0.1' : (fraction * 100).toFixed(1)}%，上限 50%）</span>
              <span>实际出声 {stats.heardSec.toFixed(2)}s</span>
              <span>收到但未听 {stats.unheardBytes}B</span>
            </div>
          )
        })}
        <div data-testid="repeat-stats">
          <strong>重复取得</strong>
          <span>同位置重复取音 {snap.repeatFetchedBytes}B（{snap.repeatHits} 次命中缓存）</span>
          {snap.lastSwitchDetail && <span>{snap.lastSwitchDetail}</span>}
        </div>
      </div>

      <table className="traces" data-testid="compare-traces">
        <thead>
          <tr><th>站台</th><th>位置</th><th>Range</th><th>TTFB</th><th>已收字节</th><th>状态</th></tr>
        </thead>
        <tbody>
          {snap.traces.length === 0 && (
            <tr><td colSpan={6} className="muted">选齐两站并选位置后才会按 Range 取对照片段；此前不取任何音频</td></tr>
          )}
          {snap.traces.map((t) => (
            <tr key={t.id} data-testid={`compare-trace-${t.id}`}>
              <td>{t.post === 'A' ? aLabel : bLabel}</td>
              <td>{t.positionId}</td>
              <td>{`${t.rangeStart}–${t.rangeEnd}`}</td>
              <td>{t.ttfbMs === null ? '—' : `${t.ttfbMs.toFixed(0)} ms`}</td>
              <td>{t.bytesReceived}</td>
              <td>{t.aborted ? '中止' : t.completed ? `完整 ${t.status ?? ''}` : '进行中'}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {snap.outputFrames.length > 0 && (
        <p className="meter-latest" data-testid="compare-output">
          最近实际出声：{snap.outputFrames.slice(-1).map((f) => `${f.post === 'A' ? aLabel : bLabel} ${f.hz.toFixed(0)}Hz（${f.positionId}）`).join('')}
        </p>
      )}

      <ul className="event-log" data-testid="compare-events">
        {snap.events.map((e, i) => (
          <li key={i}><code>{e.at.toFixed(1)}</code> {e.kind}{e.detail ? ` — ${e.detail}` : ''}</li>
        ))}
      </ul>
    </section>
  )
}

function MeterStrip({ engine }: { engine: AuditionEngine }) {
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot)
  const recent = snap.meter.slice(-12)
  const latest = snap.meter[snap.meter.length - 1]
  return (
    <div>
      <p className="meter-latest" data-testid="meter-latest">
        {latest
          ? `主频 ${latest.hz.toFixed(0)} Hz｜功率 ${latest.power.toFixed(3)}｜判定 ${latest.band}`
          : '尚无输出帧'}
      </p>
      <div className="meter-bars" data-testid="meter-bars">
        {recent.map((f, i) => (
          <i
            key={i}
            className={`bar band-${f.band}`}
            title={`${f.at.toFixed(0)}ms ${f.hz.toFixed(0)}Hz`}
            style={{ height: `${Math.min(100, Math.sqrt(f.power) * 180)}%` }}
          />
        ))}
      </div>
    </div>
  )
}
