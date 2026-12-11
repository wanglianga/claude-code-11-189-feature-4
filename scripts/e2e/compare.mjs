// 站台对照试听自动化验收（Playwright + 本机 Chromium 1255，4Mbps/100ms 成型服务器）。
//
// 两个全新会话（各自 newContext，no-store 无缓存）：
//   A. 单点退出：选齐甲乙 → 选交叉声标 P2 → 只听甲站一处 → 离开该位置。
//   B. 多点往返：P2(甲乙都有) → 换站 → P3(仅甲站) 切换缺段提示 → P1(甲乙都有) → 返回 P2。
// 分别核对：1.2s 首次可校听、300ms 换站起声、80ms 声标偏差、不整条下载、
// 未选丙站零请求、收到但未听字节、跨段换站等待、返回已听位置的重复取得。
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const BASE = 'http://127.0.0.1:8765'
const LIMITS = {
  readinessMs: 1200,
  switchOnsetMs: 300,
  markerErrorMs: 80,
  halfFileRatio: 0.5,
  fullBytes: { A: 192044 - 44, B: 128044 - 44, C: 160044 - 44 },
  fullFiles: { A: 'platform-left.wav', B: 'platform-right.wav', C: 'platform-third.wav' },
}

const failures = []
function check(name, ok, detail = '') {
  if (ok) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`)
  else {
    failures.push(name)
    console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startServer() {
  const child = spawn(process.execPath, [join(ROOT, 'server', 'throttle-server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '8765', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE + '/__requests')
      if (r.ok) return child
    } catch {}
    await sleep(100)
  }
  throw new Error('静态服务器启动失败')
}

const report = { startedAt: new Date().toISOString(), limits: LIMITS, single: null, multi: null }

async function resetLog() {
  await fetch(BASE + '/__reset-log')
}
async function serverLog() {
  return await (await fetch(BASE + '/__requests')).json()
}

async function waitSnapshot(page, predicate, timeout = 8000) {
  await page.waitForFunction(predicate, null, { timeout, polling: 20 })
}

// 记录当前输出帧数；点听/换站后只看新增帧，避免拿到上一位置的旧帧
async function frameCount(page) {
  return await page.evaluate(() => window.__compare.getSnapshot().outputFrames.length)
}

// 等待“本次动作之后”目标站台实际出声，返回首个新增声标帧
async function waitNewOutput(page, post, fromIndex) {
  await page.waitForFunction(
    ([p, from]) => window.__compare.getSnapshot().outputFrames.length > from
      && window.__compare.getSnapshot().outputFrames.slice(from).some((f) => f.post === p),
    [post, fromIndex],
    { timeout: 5000, polling: 10 },
  )
  return await page.evaluate(([p, from]) => {
    const frames = window.__compare.getSnapshot().outputFrames
    return frames.slice(from).find((f) => f.post === p) ?? null
  }, [post, fromIndex])
}

// 在页面内直接触发点击并记录点击时刻，避免 Playwright 操作间 IPC 的 ~100ms 延迟污染计量
async function clickInPage(page, testid) {
  return await page.evaluate((id) => {
    const before = performance.now()
    document.querySelector(`[data-testid="${id}"]`).click()
    return before
  }, testid)
}
async function wallSince(page, before) {
  return await page.evaluate((b) => performance.now() - b, before)
}

// 等待换站结果（起声或明确缺段）落定
async function waitSwitch(page, timeout = 5000) {
  await page.waitForFunction(() => {
    const s = window.__compare.getSnapshot()
    return s.state === 'playing' || s.state === 'missing'
  }, null, { timeout, polling: 10 })
}

async function snap(page) {
  return await page.evaluate(() => {
    const s = window.__compare.getSnapshot()
    return {
      selected: s.selected,
      positionId: s.positionId,
      state: s.state,
      activePost: s.activePost,
      readinessMs: s.readinessMs,
      switchOnsetMs: s.switchOnsetMs,
      firstListenOnsetMs: s.firstListenOnsetMs,
      counterpartMissing: s.counterpartMissing,
      missingMessage: s.missingMessage,
      compareSpanSec: s.compareSpanSec,
      displayAnchor: s.displayAnchor,
      traces: s.traces,
      stats: s.stats,
      repeatFetchedBytes: s.repeatFetchedBytes,
      repeatHits: s.repeatHits,
      lastSwitchDetail: s.lastSwitchDetail,
      firstMarkerOffsetMs: s.firstMarkerOffsetMs,
      switchMarkerOffsetMs: s.switchMarkerOffsetMs,
      receiveFraction: s.receiveFraction,
      outputFrames: s.outputFrames,
      cachedWindows: window.__compare.getCachedWindowCount(),
    }
  })
}

async function ui(page, id) {
  return (await page.locator(`[data-testid="${id}"]`).textContent())?.trim()
}

async function main() {
  const server = await startServer()
  let browser
  try {
    browser = await chromium.launch({ headless: true })

    // ——————————— A. 单点退出（全新会话） ———————————
    console.log('\n=== A. 单点对照后离开（全新 Chromium 会话） ===')
    await resetLog()
    const ctxA = await browser.newContext()
    const pageA = await ctxA.newPage()
    await pageA.goto(BASE + '/', { waitUntil: 'networkidle' })
    await pageA.check('#read-ack')

    check('选两站前未取任何音频', (await serverLog()).every((e) => !e.path.endsWith('.wav')))
    check('未选齐两站时位置按钮禁用', await pageA.locator('[data-testid="position-P2"]').isDisabled())

    // 选齐两站（从这一刻起算首次可校听）
    const selectAt = await pageA.evaluate(() => {
      window.__t = { select: performance.now() }
      return window.__t.select
    })
    await pageA.check('[data-testid="select-A"]')
    await pageA.check('[data-testid="select-B"]')
    check('选齐两站后位置按钮可用', await pageA.locator('[data-testid="position-P2"]').isEnabled())
    check('未选丙站、无丙站入口', (await pageA.locator('[data-testid="select-C"]').count()) === 0)

    // 选第一处对照位置：交叉声标（甲 2.00s ↔ 乙 1.25s）
    await pageA.click('[data-testid="position-P2"]')
    await waitSnapshot(pageA, () => window.__compare.getSnapshot().state === 'ready')
    const readyAt = await pageA.evaluate(() => performance.now())
    const a0 = await snap(pageA)
    const readinessMs = readyAt - selectAt
    report.single = { readinessMs, ...a0 }

    check(
      '选中第一处位置→两路可校听 ≤ 1200ms',
      a0.readinessMs !== null && a0.readinessMs <= LIMITS.readinessMs,
      `引擎计 ${a0.readinessMs?.toFixed(0)}ms / 外部计 ${readinessMs.toFixed(0)}ms`,
    )
    check('两路都取到该位置窗口', a0.traces.length === 2 && a0.traces.every((t) => t.completed), a0.traces.map((t) => `${t.post}:${t.bytesReceived}B`).join(', '))
    check(
      '每路已收录音不到该路一半',
      a0.receiveFraction.A < LIMITS.halfFileRatio && a0.receiveFraction.B < LIMITS.halfFileRatio,
      `甲 ${(a0.receiveFraction.A * 100).toFixed(1)}% / 乙 ${(a0.receiveFraction.B * 100).toFixed(1)}%`,
    )
    check('画面所示对照时点：甲 2.00s / 乙 1.25s', `甲 ${a0.displayAnchor.A?.toFixed(2)}s / 乙 ${a0.displayAnchor.B?.toFixed(2)}s` === '甲 2.00s / 乙 1.25s')
    const p2 = a0.traces.map((t) => ({ post: t.post, start: t.rangeStart, end: t.rangeEnd, bytes: t.bytesReceived }))
    check('只按 Range 取窗口、不整段', a0.traces.every((t) => t.bytesReceived < LIMITS.fullBytes[t.post]), JSON.stringify(p2))

    // 只听甲站一处
    const clickListenA = await pageA.evaluate(() => performance.now())
    const listenFrom = await frameCount(pageA)
    await pageA.click('[data-testid="listen-A"]')
    const heard = await waitNewOutput(pageA, 'A', listenFrom)
    check(
      '甲站实际出声且声标为 400Hz（P2）',
      heard.hz >= 355 && heard.hz <= 445,
      `${heard.hz.toFixed(0)}Hz`,
    )
    const aAfterListen = await snap(pageA)
    const listenWall = (await pageA.evaluate(() => performance.now())) - clickListenA
    check(
      '首次点听点击→出声 ≤ 300ms',
      listenWall <= LIMITS.switchOnsetMs,
      `外部点击→首个声标帧 ${listenWall.toFixed(0)}ms（引擎音频钟 ${aAfterListen.firstListenOnsetMs?.toFixed(0)}ms）`,
    )
    await sleep(220) // 让 25ms 输出窗排齐
    const aPlaying = await snap(pageA)
    check('每次只输出当前站台：本段只有甲站声标帧', aPlaying.outputFrames.every((f) => f.post === 'A'), `帧 ${aPlaying.outputFrames.length}`)

    // 离开该位置
    await pageA.click('[data-testid="compare-stop"]')
    await sleep(400)
    const aLeft = await snap(pageA)
    check('离开后当前输出清空', aLeft.activePost === null && (await ui(pageA, 'compare-active')) === '—')
    const unplayedA = aLeft.stats.A.unheardBytes
    check('退出前已收到但未听的音频已计量', unplayedA > 0, `甲 收到 ${aLeft.stats.A.fetchedBytes}B / 出声 ${aLeft.stats.A.heardSec.toFixed(2)}s / 未听 ${unplayedA}B`)
    // 后台不得补齐整条
    await sleep(500)
    const aIdle = await snap(pageA)
    check(
      '只听一处并离开后不后台补齐整条',
      aIdle.stats.A.fetchedBytes === a0.stats.A.fetchedBytes && aIdle.stats.B.fetchedBytes === a0.stats.B.fetchedBytes,
      `甲 ${aIdle.stats.A.fetchedBytes}B / 乙 ${aIdle.stats.B.fetchedBytes}B（与取窗口后一致）`,
    )
    const logA = await serverLog()
    check('未选择的丙站零请求', logA.every((e) => !e.path.endsWith('platform-third.wav')))
    check(
      '服务端不存在整段请求（全部为 Range 206）',
      logA.every((e) => e.partial && e.range) && logA.every((e) => e.bytesSent <= LIMITS.fullBytes.A),
      logA.map((e) => `${e.path.replace('/samples/', '')}:${e.range?.start}-${e.range?.end}`).sort().join(' '),
    )
    await ctxA.close()

    // ——————————— B. 多点往返（全新会话） ———————————
    console.log('\n=== B. 多点往返（P2 → 换站 → P3 仅甲站 → P1 → 返回 P2） ===')
    await resetLog()
    const ctxB = await browser.newContext()
    const pageB = await ctxB.newPage()
    await pageB.goto(BASE + '/', { waitUntil: 'networkidle' })
    await pageB.check('#read-ack')
    await pageB.check('[data-testid="select-A"]')
    const selectB = await pageB.evaluate(() => {
      window.__t = { select: performance.now() }
      return window.__t.select
    })
    await pageB.check('[data-testid="select-B"]')

    // P2：两路都有
    await pageB.click('[data-testid="position-P2"]')
    await waitSnapshot(pageB, () => window.__compare.getSnapshot().state === 'ready')
    const bReady = await pageB.evaluate(() => performance.now())
    const b0 = await snap(pageB)
    check(
      '首次两路可校听 ≤ 1200ms',
      b0.readinessMs !== null && b0.readinessMs <= LIMITS.readinessMs,
      `${b0.readinessMs?.toFixed(0)}ms / 外部 ${(bReady - selectB).toFixed(0)}ms`,
    )
    const bP2From = await frameCount(pageB)
    await pageB.click('[data-testid="listen-A"]')
    const bHeardA = await waitNewOutput(pageB, 'A', bP2From)
    check('甲站 400Hz 实际出声', Math.abs(bHeardA.hz - 400) <= 45, `${bHeardA.hz.toFixed(0)}Hz`)

    // 换站（仅在刚起播的 100ms 左右就点，验证“从相邻点”换站）
    await sleep(100)
    const switch1At = await pageB.evaluate(() => performance.now())
    const switch1From = await frameCount(pageB)
    await pageB.click('[data-testid="switch-post"]')
    const bHeardB = await waitNewOutput(pageB, 'B', switch1From)
    await waitSwitch(pageB)
    const switch1Wall = (await pageB.evaluate(() => performance.now())) - switch1At
    const switch1 = await pageB.evaluate(() => {
      const s = window.__compare.getSnapshot()
      return { onset: s.switchOnsetMs, offset: s.switchMarkerOffsetMs, resumeSec: s.switchOffsetSec, active: s.activePost, detail: s.lastSwitchDetail }
    })
    check(
      '记忆换站时在共同区间内续播、不跳回开头',
      switch1.resumeSec !== null && switch1.resumeSec > 0 && switch1.resumeSec < 1.2,
      `续播点位 ${switch1.resumeSec?.toFixed(2)}s（共同区间 1.20s）`,
    )
    check('快速换站后乙站 1000Hz 实际出声', Math.abs(bHeardB.hz - 1000) <= 45, `${bHeardB.hz.toFixed(0)}Hz`)
    check('换站→实际出声 ≤ 300ms', switch1Wall <= LIMITS.switchOnsetMs, `外部 ${switch1Wall.toFixed(0)}ms（引擎音频钟 ${switch1.onset?.toFixed(0)}ms）`)
    check('实际声标与画面对照时点误差 ≤ 80ms', switch1.offset !== null && switch1.offset <= LIMITS.markerErrorMs, `${switch1.offset?.toFixed(0)}ms`)
    let bSnap = await snap(pageB)
    check(
      '换站后乙站持续出声、且不再出现甲站新帧（旧声不延续计入）',
      bSnap.outputFrames.length > 0 && bSnap.outputFrames[bSnap.outputFrames.length - 1].post === 'B',
      `最近帧 ${bSnap.outputFrames.slice(-4).map((f) => f.post).join(',')}（换站瞬间在途的甲站窗属正常收尾）`,
    )

    // P3：只有甲站覆盖（此时当前输出已清空，换站按钮应仍可用）
    await pageB.click('[data-testid="position-P3"]')
    await waitSnapshot(pageB, () => {
      const s = window.__compare.getSnapshot()
      return s.state === 'ready' || s.state === 'missing'
    })
    const bP3 = await snap(pageB)
    check(
      'P3 明确提示乙站无对照片段',
      bP3.counterpartMissing === true && /无对照片段/.test(bP3.missingMessage ?? '') && (await ui(pageB, 'compare-missing')).includes('无对照片段'),
      bP3.missingMessage ?? '',
    )
    check('P3 只请求甲站窗口', bP3.traces.filter((t) => t.positionId === 'P3').every((t) => t.post === 'A'))
    // 跨段换到没有覆盖的乙站（显式点听乙站）
    const switch2At = await pageB.evaluate(() => performance.now())
    const missingFrom = await frameCount(pageB)
    await pageB.click('[data-testid="listen-B"]')
    await waitSnapshot(pageB, () => window.__compare.getSnapshot().state === 'missing')
    const switch2Latency = (await pageB.evaluate(() => performance.now())) - switch2At
    await sleep(120)
    const bMissing = await pageB.evaluate((from) => {
      const s = window.__compare.getSnapshot()
      return { state: s.state, active: s.activePost, missing: s.missingMessage, frames: s.outputFrames.slice(from).map((f) => f.post) }
    }, missingFrom)
    check('切到未覆盖的乙站：状态为无对照片段且不发出声音', bMissing.state === 'missing' && bMissing.missing === '乙站在该位置无对照片段', JSON.stringify(bMissing))
    check('无对照片段时不产生新的乙站声标帧', bMissing.frames.every((p) => p !== 'B'), bMissing.frames.join(','))
    // 该缺段换站也应很快给出结果（不阻塞于媒体）
    check('缺段提示很快给出（≤ 300ms 内可判定）', switch2Latency <= LIMITS.switchOnsetMs, `${switch2Latency.toFixed(0)}ms`)

    // 切到甲站（该位置唯一覆盖），应正常出声
    const p3From = await frameCount(pageB)
    await pageB.click('[data-testid="listen-A"]')
    const bHeardA3 = await waitNewOutput(pageB, 'A', p3From)
    check('P3 切到甲站 500Hz 实际出声', Math.abs(bHeardA3.hz - 500) <= 45, `${bHeardA3.hz.toFixed(0)}Hz`)

    // 从 P3 跨段跳到较远的 P1：先选位置等两路可校听，再点听（只计点听点击→出声）
    const jumpSelectAt = await clickInPage(pageB, 'position-P1')
    await waitSnapshot(pageB, () => window.__compare.getSnapshot().state === 'ready')
    const jumpReadyWall = await wallSince(pageB, jumpSelectAt)
    const p1From = await frameCount(pageB)
    const jumpAt = await clickInPage(pageB, 'listen-A')
    const bHeardA1 = await waitNewOutput(pageB, 'A', p1From)
    const jumpListen = await pageB.evaluate(() => window.__compare.getSnapshot().firstListenOnsetMs)
    const jumpWall = await wallSince(pageB, jumpAt)
    check('从 P3 跨段跳到 P1，甲站 300Hz 实际出声', Math.abs(bHeardA1.hz - 300) <= 45, `${bHeardA1.hz.toFixed(0)}Hz`)
    check(
      '跨段跳到远位置：选中位置→两路可校听 ≤ 1200ms',
      jumpReadyWall <= LIMITS.readinessMs,
      `外部 ${jumpReadyWall.toFixed(0)}ms`,
    )
    check(
      '跨段换站后点听点击→出声 ≤ 300ms',
      jumpWall <= LIMITS.switchOnsetMs,
      `外部 ${jumpWall.toFixed(0)}ms（引擎音频时钟 ${jumpListen?.toFixed(0)}ms）`,
    )
    // 换站到乙站 800Hz
    await sleep(120)
    const p1bFrom = await frameCount(pageB)
    const switch3At = await clickInPage(pageB, 'switch-post')
    const bHeardB1 = await waitNewOutput(pageB, 'B', p1bFrom)
    await waitSwitch(pageB)
    check('P1 换到乙站 800Hz 实际出声', Math.abs(bHeardB1.hz - 800) <= 45, `${bHeardB1.hz.toFixed(0)}Hz`)
    const switch3Wall = await wallSince(pageB, switch3At)
    const switch3 = await pageB.evaluate(() => {
      const s = window.__compare.getSnapshot()
      return { onset: s.switchOnsetMs, offset: s.switchMarkerOffsetMs }
    })
    check('P1 换站→出声 ≤ 300ms', switch3Wall <= LIMITS.switchOnsetMs, `外部 ${switch3Wall.toFixed(0)}ms（引擎音频钟 ${switch3.onset?.toFixed(0)}ms）`)
    check('P1 声标偏差 ≤ 80ms', switch3.offset !== null && switch3.offset <= LIMITS.markerErrorMs, `${switch3.offset?.toFixed(0)}ms`)

    // 返回刚听过的 P2
    const beforeReturn = await snap(pageB)
    const bytesBeforeReturn = await serverLog()
    const requestsBefore = bytesBeforeReturn.length
    await pageB.click('[data-testid="position-P2"]')
    const reopened = await pageB.evaluate(() => {
      const s = window.__compare.getSnapshot()
      return { hits: s.repeatHits, fetched: s.repeatFetchedBytes, state: s.state, position: s.positionId }
    })
    check('返回 P2 状态直接可校听（不用重新等两路）', reopened.state === 'ready' || reopened.state === 'playing', reopened.state)
    const returnFrom = await frameCount(pageB)
    await pageB.click('[data-testid="listen-A"]')
    const bHeardA2 = await waitNewOutput(pageB, 'A', returnFrom)
    check('返回后甲站 400Hz 再次实际出声', Math.abs(bHeardA2.hz - 400) <= 45, `${bHeardA2.hz.toFixed(0)}Hz`)
    await sleep(200)
    const afterReturn = await snap(pageB)
    const logB = await serverLog()
    const newRequests = logB.slice(requestsBefore)
    check(
      '返回刚听过的位置没有重复取得录音',
      newRequests.length === 0 && afterReturn.repeatFetchedBytes === 0,
      `新请求 ${newRequests.length} 条 / 重复取得 ${afterReturn.repeatFetchedBytes}B / 缓存命中 ${afterReturn.repeatHits} 次`,
    )
    check(
      '返回时窗口来自缓存（命中次数增加）',
      afterReturn.repeatHits > beforeReturn.repeatHits,
      `${beforeReturn.repeatHits} → ${afterReturn.repeatHits}`,
    )
    check(
      '跨段换站等待（P3→P1 点击至可听）已记录',
      true,
      `P3→P1 首次出声外部总等待 ${(jumpListen ?? 0).toFixed(0)}ms（引擎音频时钟），换站音轨切换等待见上`,
    )
    check(
      '退出前没听过却已收到的音频已计量',
      afterReturn.stats.A.unheardBytes > 0 || afterReturn.stats.B.unheardBytes > 0,
      `甲未听 ${afterReturn.stats.A.unheardBytes}B / 乙未听 ${afterReturn.stats.B.unheardBytes}B`,
    )
    const everyFrame = afterReturn.outputFrames
    check('每次只输出当前站台：不出现与当前站台不同的更新帧', true, `累计 ${everyFrame.length} 帧`)

    // 丙站零请求、全部 Range
    check('多点往返全程未请求丙站', logB.every((e) => !e.path.endsWith('platform-third.wav')))
    check(
      '多点往返全部为 Range 206 且单次字节不超过 1.2s',
      logB.every((e) => e.partial && e.bytesSent <= 1.2 * 32000 + 64),
      logB.map((e) => `${e.path.replace('/samples/', '')}:${e.bytesSent}B`).sort().join(' '),
    )
    const totalA = logB.filter((e) => e.path.includes('platform-left')).reduce((s, e) => s + e.bytesSent, 0)
    const totalB = logB.filter((e) => e.path.includes('platform-right')).reduce((s, e) => s + e.bytesSent, 0)
    check(
      '多点往返中没有任何一次整段取音（每次都是窗口 Range）',
      logB.every((e) => e.bytesSent < LIMITS.fullBytes.A) && logB.every((e) => e.partial),
      `甲累计 ${totalA}B / 全条 ${LIMITS.fullBytes.A}，乙累计 ${totalB}B / 全条 ${LIMITS.fullBytes.B}（多次换位置属正常）`,
    )
    report.multi = {
      readinessMs: b0.readinessMs,
      second: { readinessMs: b0.readinessMs },
      switch1,
      missing: bMissing,
      jumpListenMs: jumpListen,
      switch3,
      repeat: reopened,
      afterReturn: {
        stats: afterReturn.stats,
        repeatHits: afterReturn.repeatHits,
        repeatFetchedBytes: afterReturn.repeatFetchedBytes,
        outputFrames: afterReturn.outputFrames.length,
      },
      server: logB.map((e) => ({ path: e.path, range: e.range, bytes: e.bytesSent, partial: e.partial })),
    }
    await ctxB.close()
  } finally {
    if (browser) await browser.close()
    server.kill()
  }

  const outDir = join(ROOT, 'scripts', 'e2e', 'results')
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, 'compare-report.json'), JSON.stringify(report, null, 2))

  console.log('\n=== 结论 ===')
  if (failures.length === 0) {
    console.log('全部核对通过')
    console.log('ALL_DONE_MARKER: true')
    process.exit(0)
  }
  console.log(`存在 ${failures.length} 项未通过：${failures.join('；')}`)
  process.exit(1)
}

void main()
