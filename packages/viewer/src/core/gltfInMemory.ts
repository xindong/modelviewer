import * as THREE from 'three'
import type { GLTFLoader, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js'

/**
 * GLTFLoader 插件：内嵌在文件里的图片与数据直接从字节解码，不经过任何 URL。
 *
 * 默认情况下 GLTFLoader 会把 GLB 里的贴图（bufferView）转成 blob: 地址再用 ImageBitmapLoader 读取，
 * `.gltf` 里 base64 的 data: 地址（贴图和 buffer）也是用 fetch 读取。宿主页面的 CSP 只允许同源时
 * （`default-src 'self'`，connect-src 不含 blob: / data:），这些读取都会被拒绝。
 *
 * 这里接管两处：
 * - 图片：bufferView 与 data: 图片直接 `createImageBitmap(Blob)`（与 ImageBitmapLoader 同样的选项）；
 * - buffer：data: 地址直接 base64 解码。
 * 引用外部文件的图片 / buffer（相对路径、http 地址）仍走 GLTFLoader 原来的流程。
 */
export function registerInMemoryResources(loader: GLTFLoader): void {
  loader.register((parser) => {
    patchImageSource(parser)
    patchBuffer(parser)
    return { name: 'MIVO_in_memory_resources' }
  })
}

type ParserInternals = GLTFParser & {
  sourceCache: Record<number, Promise<THREE.Texture>>
  loadImageSource(sourceIndex: number, loader: THREE.Loader): Promise<THREE.Texture>
  loadBuffer(bufferIndex: number): Promise<ArrayBuffer>
}

const DATA_URI = /^data:([^;,]*)(;base64)?,/i

function decodeDataUri(uri: string): { bytes: Uint8Array<ArrayBuffer>; mime: string } {
  const match = DATA_URI.exec(uri)
  if (!match) throw new Error('THREE.GLTFLoader: invalid data URI')
  const payload = uri.slice(match[0].length)
  if (match[2]) {
    const binary = atob(payload)
    const bytes = new Uint8Array(new ArrayBuffer(binary.length))
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return { bytes, mime: match[1] }
  }
  return { bytes: new Uint8Array(new TextEncoder().encode(decodeURIComponent(payload))), mime: match[1] }
}

function patchImageSource(parser: GLTFParser): void {
  const internals = parser as ParserInternals
  const original = internals.loadImageSource.bind(parser)
  internals.loadImageSource = (sourceIndex, loader) => {
    const sourceDef = parser.json.images?.[sourceIndex] ?? {}
    const embedded = sourceDef.bufferView !== undefined || (typeof sourceDef.uri === 'string' && DATA_URI.test(sourceDef.uri))
    if (!embedded || typeof createImageBitmap === 'undefined') return original(sourceIndex, loader)
    if (internals.sourceCache[sourceIndex] !== undefined) {
      return internals.sourceCache[sourceIndex].then((texture) => texture.clone())
    }
    const promise = (async () => {
      let bytes: BufferSource
      let mime: string = sourceDef.mimeType ?? ''
      if (sourceDef.bufferView !== undefined) {
        bytes = await parser.getDependency('bufferView', sourceDef.bufferView)
      } else {
        const decoded = decodeDataUri(sourceDef.uri)
        bytes = decoded.bytes
        mime = mime || decoded.mime
      }
      // 与 ImageBitmapLoader 的默认选项一致：不预乘 alpha、不做色彩空间转换（GLTFLoader 随后会设 flipY = false）
      const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
      const texture = new THREE.Texture(bitmap)
      texture.needsUpdate = true
      if (sourceDef.extras && typeof sourceDef.extras === 'object') Object.assign(texture.userData, sourceDef.extras)
      texture.userData.mimeType = mime
      return texture
    })()
    internals.sourceCache[sourceIndex] = promise
    return promise
  }
}

function patchBuffer(parser: GLTFParser): void {
  const internals = parser as ParserInternals
  const original = internals.loadBuffer.bind(parser)
  internals.loadBuffer = (bufferIndex) => {
    const uri = parser.json.buffers?.[bufferIndex]?.uri
    if (typeof uri !== 'string' || !DATA_URI.test(uri)) return original(bufferIndex)
    const { bytes } = decodeDataUri(uri)
    return Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  }
}
