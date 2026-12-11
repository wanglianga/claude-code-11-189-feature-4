// 零依赖样本生成器：重建两版换乘广播的四段 800ms 录音。
// 规格与题面附件一致：16kHz / 16bit / mono / 每段 0.8s / 恒幅正弦声标。
// 旧版 R1：260Hz（换乘方向段）+ 340Hz（入口段）
// 现行版 R2：440Hz（换乘方向段）+ 520Hz（入口段）
// 四段文件同尺寸（25644 字节），两轮冷开校听复用同一批文件。
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(here, '..', 'public', 'samples')

const SAMPLE_RATE = 16000
const DURATION_S = 0.8
const PEAK = 22937 // 与附件样本相同的 16bit 振幅
const VERSIONS = [
  { id: 'R1', label: '旧版', markers: [260, 340] },
  { id: 'R2', label: '现行版', markers: [440, 520] },
]

function encodeWavPcm16(samples) {
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24)
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28) // byte rate
  buf.writeUInt16LE(2, 32) // block align
  buf.writeUInt16LE(16, 34) // bits per sample
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i]))), 44 + i * 2)
  }
  return buf
}

function sine(freqHz) {
  const n = Math.round(SAMPLE_RATE * DURATION_S)
  const out = new Array(n)
  for (let i = 0; i < n; i++) out[i] = PEAK * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE)
  return out
}

const manifest = {
  scriptName: '换乘方向与东口入口',
  title: '换乘广播（新旧两版共用同一稿名）',
  segmentMs: 800,
  sampleRate: SAMPLE_RATE,
  segments: [
    { index: 1, role: '换乘方向', text: '请从东侧通道换乘。' },
    { index: 2, role: '入口', text: '请使用东口进站。' },
  ],
  versions: [],
  // —— 站台对照试听（同一条广播的两个站台版本）——
  // 音频为仓库附带的合成样本，不随本生成器重建；这里只维护可对齐的元数据。
  // 甲乙两路的录音时长不同，但同一报站位置在甲站 2.000s、乙站 1.250s 对齐；
  // 甲站 5.000s 起乙站已无对应内容（乙站总长 4.000s）。
  comparison: {
    bitrateBytesPerSec: 500000,
    posts: [
      { id: 'A', label: '甲站', file: 'platform-left.wav', durationSec: 6, markerHz: [300, 400, 500] },
      { id: 'B', label: '乙站', file: 'platform-right.wav', durationSec: 4, markerHz: [800, 1000, 1200] },
      // 丙站只为“未选择不下载”的核对而存在，界面不提供试听
      { id: 'C', label: '丙站', file: 'platform-third.wav', durationSec: 5, markerHz: [720] },
    ],
    alignments: [
      { id: 'P1', label: '开头', aSec: 0, bSec: 0, spanSec: 1.2, aHz: 300, bHz: 800 },
      { id: 'P2', label: '交叉声标', aSec: 2, bSec: 1.25, spanSec: 1.2, aHz: 400, bHz: 1000 },
      { id: 'P3', label: '仅甲站', aSec: 5, bSec: null, spanSec: 0.9, aHz: 500, bHz: null },
    ],
  },
}

await mkdir(OUT_DIR, { recursive: true })
for (const v of VERSIONS) {
  const files = []
  for (let seg = 0; seg < 2; seg++) {
    const suffix = seg === 0 ? 'a' : 'b'
    const name = `${v.id}-${suffix}.wav`
    const wav = encodeWavPcm16(sine(v.markers[seg]))
    await writeFile(join(OUT_DIR, name), wav)
    files.push(name)
    console.log(`${name}  ${v.markers[seg]}Hz  ${wav.length}B  ${DURATION_S}s`)
  }
  manifest.versions.push({ id: v.id, label: v.label, files, markerHz: v.markers })
}
await writeFile(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2))
console.log('manifest.json 已写出')
