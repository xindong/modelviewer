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

/**
 * 按 RFC 2397 把 data: 地址还原成原始字节，不经过 UTF-8 文本解码（`%FF` 这类二进制字节也合法）。
 * - base64：没有百分号转义时（最常见）直接 atob；有转义时只把转义还原成字符（base64 正文只有 ASCII）再解码。
 * - 非 base64：百分号转义还原成字节，未转义的非 ASCII 字符按 UTF-8 编码。
 */
export function decodeDataUri(uri: string): { bytes: Uint8Array<ArrayBuffer>; mime: string } {
  const match = DATA_URI.exec(uri)
  if (!match) throw new Error('THREE.GLTFLoader: invalid data URI')
  const payload = uri.slice(match[0].length)
  if (!match[2]) return { bytes: percentDecode(payload), mime: match[1] }
  let base64 = payload.includes('%') ? payload.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) : payload
  if (/\s/.test(base64)) base64 = base64.replace(/\s+/g, '')
  const binary = atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return { bytes, mime: match[1] }
}

function percentDecode(payload: string): Uint8Array<ArrayBuffer> {
  // 每个字符最多 4 个 UTF-8 字节；先按上限分配，最后截取
  const out = new Uint8Array(new ArrayBuffer(payload.length * 4))
  const utf8 = new TextEncoder()
  let length = 0
  for (let i = 0; i < payload.length; i++) {
    const code = payload.charCodeAt(i)
    if (code === 0x25 /* % */ && /^[0-9a-f]{2}$/i.test(payload.slice(i + 1, i + 3))) {
      out[length++] = parseInt(payload.slice(i + 1, i + 3), 16)
      i += 2
    } else if (code < 0x80) {
      out[length++] = code
    } else {
      // 非 ASCII 字符（含代理对）按 UTF-8 编码
      const codePoint = payload.codePointAt(i)!
      length += utf8.encodeInto(String.fromCodePoint(codePoint), out.subarray(length)).written
      if (codePoint > 0xffff) i++
    }
  }
  return new Uint8Array(out.buffer.slice(0, length))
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

const MESHOPT_EXTENSIONS = ['EXT_meshopt_compression', 'KHR_meshopt_compression']

/**
 * 看 glTF 有没有声明 Meshopt 扩展（GLB 读 JSON 块，.gltf 读全文）：解析 JSON 后检查
 * extensionsUsed / extensionsRequired，不做文本搜索（JSON 转义写法、说明文字里出现扩展名都不会误判）。
 * JSON 读不出来时返回 false，交给 GLTFLoader 报真正的错误。
 */
export function usesMeshopt(buffer: ArrayBuffer): boolean {
  try {
    const view = new DataView(buffer)
    const isGlb = buffer.byteLength >= 20 && view.getUint32(0, true) === 0x46546c67
    const bytes = isGlb
      ? new Uint8Array(buffer, 20, Math.min(view.getUint32(12, true), buffer.byteLength - 20))
      : new Uint8Array(buffer)
    const json = JSON.parse(new TextDecoder().decode(bytes)) as { extensionsUsed?: unknown; extensionsRequired?: unknown }
    const declared = [json.extensionsUsed, json.extensionsRequired].flatMap((list) => (Array.isArray(list) ? list : []))
    return declared.some((name) => MESHOPT_EXTENSIONS.includes(name))
  } catch {
    return false
  }
}
