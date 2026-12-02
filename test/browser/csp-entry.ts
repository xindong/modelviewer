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

// ---- 骨骼模型：现场生成一个「多个子网格共用一份顶点数据」的骨骼 GLB，经真实的加载与出图流程，
// 统计有没有走 three.js 逐顶点套骨骼算范围的路径（大模型上这一步会卡住主线程数秒）
import * as THREE from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'

async function skinnedGlb(parts: number): Promise<Blob> {
  const base = new THREE.CylinderGeometry(0.3, 0.3, 2, 48, 64)
  const count = base.getAttribute('position').count
  const skinIndex = new Uint16Array(count * 4)
  const skinWeight = new Float32Array(count * 4)
  const position = base.getAttribute('position')
  for (let i = 0; i < count; i++) {
    const t = (position.getY(i) + 1) / 2
    skinIndex[i * 4 + 1] = 1
    skinWeight[i * 4] = 1 - t
    skinWeight[i * 4 + 1] = t
  }
  base.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndex, 4))
  base.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeight, 4))
  const scene = new THREE.Scene()
  const root = new THREE.Bone()
  const tip = new THREE.Bone()
  tip.position.y = 1
  root.add(tip)
  scene.add(root)
  const skeleton = new THREE.Skeleton([root, tip])
  for (let p = 0; p < parts; p++) {
    // 每个子网格只画一段索引，但共用同一份顶点数据（与问题模型的结构一致）
    const geometry = base.clone()
    geometry.attributes = base.attributes
    const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshStandardMaterial({ color: 0x8899aa }))
    scene.add(mesh)
    mesh.bind(skeleton)
  }
  tip.rotation.z = 0.6
  const glb = (await new GLTFExporter().parseAsync(scene, { binary: true })) as ArrayBuffer
  return new Blob([glb], { type: 'model/gltf-binary' })
}

;(window as unknown as { runSkinned: (parts: number) => Promise<unknown> }).runSkinned = async (parts) => {
  const blob = await skinnedGlb(parts)
  let skinned = 0
  const original = THREE.SkinnedMesh.prototype.getVertexPosition
  THREE.SkinnedMesh.prototype.getVertexPosition = function (index, target) { skinned++; return original.call(this, index, target) }
  const thumbs = createThumbnailRenderer({ width: 256, idleMs: 0 })
  const before = violations.length
  try {
    const image = await thumbs.render({ model: blob, fileName: 'skinned.glb', format: 'png', background: 'transparent' })
    return { ok: true, skinned, ...(await stats(image.blob)), violations: violations.slice(before) }
  } catch (error) {
    return { ok: false, skinned, error: String((error as Error)?.message ?? error) }
  } finally {
    THREE.SkinnedMesh.prototype.getVertexPosition = original
    thumbs.dispose()
  }
}
