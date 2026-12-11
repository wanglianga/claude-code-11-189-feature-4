import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { AuditionEngine } from './audio/engine'
import { ComparisonEngine } from './audio/compare'
import type { Manifest, VersionId } from './audio/types'
import './style.css'

async function bootstrap() {
  // 入口先呈现稿件：manifest 体积小且不加网络成型，保证“先读稿”不被音频延迟影响
  const manifest = (await fetch('./samples/manifest.json', { cache: 'no-store' }).then((r) => r.json())) as Manifest
  const engine = new AuditionEngine(manifest)
  const compare = new ComparisonEngine(manifest)
  // 自动化校听与控制台复核入口
  ;(window as unknown as { __audition: AuditionEngine }).__audition = engine
  ;(window as unknown as { __compare: ComparisonEngine }).__compare = compare

  const root = createRoot(document.getElementById('root')!)
  root.render(
    <StrictMode>
      <App engine={engine} compare={compare} manifest={manifest} />
    </StrictMode>,
  )

  // 事件绑定在 React 之外做一次：读稿门控由复选框受控状态保证；停止/签认始终可达
  document.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-testid]')
    if (!btn || btn.disabled) return
    const testid = btn.dataset.testid
    if (testid === 'play-R1') void engine.play('R1' as VersionId)
    else if (testid === 'play-R2') void engine.play('R2' as VersionId)
    else if (testid === 'stop') engine.stop()
    else if (testid === 'sign') engine.sign()
  })
}

void bootstrap()
