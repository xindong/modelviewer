// 浏览器测试的页面入口（由 csp.test.mjs 用 Vite 构建）：直接引用源码，不经过 dist
import { createThumbnailRenderer, setEnabledFormats } from '../../packages/viewer/src/core/index.ts'

setEnabledFormats(['glb', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'dae', '3mf', '3ds'])
const violations: string[] = []
document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI.slice(0, 32)}`))

async function stats(blob: Blob) {
  const bitmap = await createImageBitmap(blob)
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')!
  context.drawImage(bitmap, 0, 0)
  const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data
  let opaque = 0
  let red = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! > 0) opaque++
    // 测试贴图是红白棋盘格：数红色像素，确认贴图真的贴上了
    if (data[i]! > 150 && data[i + 1]! < 110 && data[i + 2]! < 100 && data[i + 3]! > 0) red++
  }
  const total = data.length / 4
  return { opaque: opaque / total, red: red / total }
}

;(window as unknown as { run: (names: string[]) => Promise<unknown> }).run = async (names) => {
  const thumbs = createThumbnailRenderer({ width: 256, idleMs: 0 })
  const results: Record<string, unknown> = {}
  for (const name of names) {
    const before = violations.length
    try {
      const blob = await (await fetch(`./${name}`)).blob()
      const image = await thumbs.render({ model: blob, fileName: name, format: 'png', background: 'transparent' })
      results[name] = { ok: true, ...(await stats(image.blob)), violations: violations.slice(before) }
    } catch (error) {
      results[name] = { ok: false, error: String((error as Error)?.message ?? error), violations: violations.slice(before) }
    }
  }
  thumbs.dispose()
  return results
}
