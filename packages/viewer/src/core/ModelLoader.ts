import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js'
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js'
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js'
import { TDSLoader } from 'three/examples/jsm/loaders/TDSLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { createAssetPackFromZip, type AssetPack } from './AssetPack'
import { registerInMemoryResources } from './gltfInMemory'

/**
 * Meshopt 解码器按需加载：模块一导入就会初始化 WebAssembly，宿主 CSP 不允许 WASM 时每次都会报
 * `script-src` 违规（即使模型没用 Meshopt 压缩）。只有模型声明了 EXT_meshopt_compression 时才加载。
 */
let meshoptDecoder: Promise<unknown> | undefined
const loadMeshopt = () =>
  (meshoptDecoder ??= import('three/examples/jsm/libs/meshopt_decoder.module.js').then((m) => m.MeshoptDecoder))

/** 不解析整个文件，只看 glTF JSON 里有没有用到 Meshopt 扩展（GLB 读 JSON 块，.gltf 读全文） */
function usesMeshopt(buffer: ArrayBuffer): boolean {
  const view = new DataView(buffer)
  const isGlb = buffer.byteLength >= 20 && view.getUint32(0, true) === 0x46546c67
  const json = isGlb
    ? new Uint8Array(buffer, 20, Math.min(view.getUint32(12, true), buffer.byteLength - 20))
    : new Uint8Array(buffer)
  return new TextDecoder().decode(json).includes('EXT_meshopt_compression')
}
import {
  applyMaterialFallback,
  tryLoadMtlFromPack,
  type MaterialReport
} from './MaterialResolver'
import {
  loadVrmlFromBuffer,
  loadStepFromBuffer,
  VRML_EXTENSIONS,
  VRML_ACCEPT,
  STEP_EXTENSIONS,
  STEP_ACCEPT
} from './experimental'

export type ProgressCallback = (percent: number) => void

export interface LoadResult {
  object: THREE.Group
  animations: THREE.AnimationClip[]
  fileName: string
  fileBlob: Blob | null
  materialReport: MaterialReport
  /** 实际加载的入口（ZIP 时为包内文件） */
  entryName: string
  /** true = experimental format (VRML / STEP), simple preview only */
  experimental?: boolean
}

const MODEL_EXTENSIONS: readonly string[] = [
  'glb',
  'gltf',
  'obj',
  'fbx',
  'stl',
  'ply',
  'dae',
  '3mf',
  '3ds',
  'zip',
  ...VRML_EXTENSIONS,
  ...STEP_EXTENSIONS
]

/** 当前启用的扩展名（小写、无点）。null = 全部启用（默认，向后兼容）。 */
let enabledExtensions: ReadonlySet<string> | null = null

/**
 * 限定本进程内可加载的格式。传扩展名数组（如 `['glb','gltf','fbx']`，大小写、
 * 前导点均可），不在列表内的格式会被 `isSupportedModelFile` 判为不支持，
 * `ModelLoader.loadFromFile` 也会拒绝加载；传 `null` 恢复全部格式。
 *
 * 全局生效，请在创建查看器 / 渲染器之前调用。未识别的扩展名会被忽略。
 */
export function setEnabledFormats(exts: readonly string[] | null): void {
  if (exts === null) {
    enabledExtensions = null
    return
  }
  const known = new Set(MODEL_EXTENSIONS)
  const next = new Set<string>()
  for (const raw of exts) {
    const ext = raw.trim().replace(/^\./, '').toLowerCase()
    if (known.has(ext)) next.add(ext)
  }
  enabledExtensions = next
}

/** 当前启用的扩展名列表（无点、小写）。 */
export function getEnabledFormats(): string[] {
  return MODEL_EXTENSIONS.filter((ext) => isExtensionEnabled(ext))
}

function isExtensionEnabled(ext: string): boolean {
  if (!MODEL_EXTENSIONS.includes(ext)) return false
  return enabledExtensions === null || enabledExtensions.has(ext)
}

const BASE_ACCEPT_EXTENSIONS = ['glb', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'dae', '3mf', '3ds', 'zip']

/** 默认（全部格式）的 `<input accept>`；受 `setEnabledFormats` 影响请用 {@link getSupportedAccept}。 */
export const SUPPORTED_ACCEPT = [
  BASE_ACCEPT_EXTENSIONS.map((e) => `.${e}`).join(','),
  VRML_ACCEPT,
  STEP_ACCEPT
].join(',')

/** 按当前启用格式生成 `<input accept>`。 */
export function getSupportedAccept(): string {
  if (enabledExtensions === null) return SUPPORTED_ACCEPT
  return getEnabledFormats().map((e) => `.${e}`).join(',')
}

export function isSupportedModelFile(file: File): boolean {
  const ext = file.name.split('.').pop()?.toLowerCase() || ''
  return isExtensionEnabled(ext)
}

export function isExperimentalModelFile(file: File): boolean {
  const ext = file.name.split('.').pop()?.toLowerCase() || ''
  return (
    (VRML_EXTENSIONS as readonly string[]).includes(ext) ||
    (STEP_EXTENSIONS as readonly string[]).includes(ext)
  )
}

function ensureGroup(object: THREE.Object3D): THREE.Group {
  if (object instanceof THREE.Group) return object
  const group = new THREE.Group()
  group.add(object)
  return group
}

function normalizeObject(root: THREE.Object3D, options: ModelLoadOptions = {}) {
  const shouldCenter = options.center ?? true
  const shouldShadow = options.shadows ?? true

  if (shouldCenter) {
    const box = new THREE.Box3().setFromObject(root)
    if (!box.isEmpty()) {
      const center = new THREE.Vector3()
      box.getCenter(center)
      root.position.sub(center)
    }
  }

  root.traverse((child) => {
    const mesh = child as THREE.Mesh
    if (mesh.isMesh) {
      mesh.castShadow = shouldShadow
      mesh.receiveShadow = shouldShadow
      if (!mesh.geometry.attributes.normal) {
        mesh.geometry.computeVertexNormals()
      }
    }
  })
}

function emptyReport(note = ''): MaterialReport {
  return {
    texturesFound: 0,
    texturesMissing: 0,
    missingSlots: [],
    notes: note ? [note] : []
  }
}

function defaultPbrMaterial(color = 0xb0b0b0): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.7,
    metalness: 0.05,
    side: THREE.DoubleSide
  })
}

export interface ModelLoadOptions {
  /** 是否把模型包围盒中心移到原点 @default true；多模型编排建议 false，保留原始坐标 */
  center?: boolean
  /** 是否自动设置 castShadow / receiveShadow @default true */
  shadows?: boolean
}

const DEFAULT_DRACO_DECODER_PATH = 'https://www.gstatic.com/draco/versioned/decoders/1.5.7/'
let dracoDecoderPath = DEFAULT_DRACO_DECODER_PATH

/**
 * 自托管 Draco 解码器目录（需包含 draco_decoder.js / draco_decoder.wasm /
 * draco_wasm_wrapper.js，可从 `three/examples/jsm/libs/draco/gltf/` 拷贝）。
 * 默认走 gstatic CDN；严格 CSP / 离线环境请在加载模型前设置。
 * 路径末尾的 `/` 会自动补齐；传空串恢复默认值。
 */
export function setDracoDecoderPath(url: string): void {
  const trimmed = url.trim()
  if (!trimmed) {
    dracoDecoderPath = DEFAULT_DRACO_DECODER_PATH
    return
  }
  dracoDecoderPath = trimmed.endsWith('/') ? trimmed : `${trimmed}/`
}

export function getDracoDecoderPath(): string {
  return dracoDecoderPath
}

/** Draco 解码器目录里 DRACOLoader 会请求的文件名。 */
export type DracoDecoderFileName = 'draco_wasm_wrapper.js' | 'draco_decoder.wasm' | 'draco_decoder.js'

/** 文件名 → 实际 URL。`draco_decoder.js`（无 wasm 时的回退）可省略。 */
export type DracoDecoderFiles = Partial<Record<DracoDecoderFileName, string>>

let dracoDecoderFiles: DracoDecoderFiles | null = null

/**
 * 按文件名指定 Draco 解码器文件的 URL，优先于 {@link setDracoDecoderPath}。
 *
 * 目录式的 `setDracoDecoderPath` 要求宿主能用 HTTP(S) 暴露一个目录。有些宿主做不到
 * （例如 Electron 从 `file://` 加载页面，页面不能 fetch 本地文件），但可以把解码器
 * 打进自己的包，运行时转成 `blob:` URL 交给这里。
 *
 * `draco_wasm_wrapper.js` 与 `draco_decoder.wasm` 必须同时提供，并来自同一版本；
 * 传 `null` 恢复目录模式。已经完成过一次解码的 DRACOLoader 会缓存解码器，请在首次
 * 加载 Draco 压缩的模型之前设置。
 */
export function setDracoDecoderFiles(files: DracoDecoderFiles | null): void {
  if (files === null) {
    dracoDecoderFiles = null
    return
  }
  for (const required of ['draco_wasm_wrapper.js', 'draco_decoder.wasm'] as const) {
    const value = files[required]
    if (typeof value !== 'string' || !value) {
      throw new Error(`setDracoDecoderFiles: "${required}" is required`)
    }
  }
  const next: DracoDecoderFiles = {}
  for (const name of ['draco_wasm_wrapper.js', 'draco_decoder.wasm', 'draco_decoder.js'] as const) {
    const value = files[name]
    if (typeof value === 'string' && value) next[name] = value
  }
  dracoDecoderFiles = next
}

export function getDracoDecoderFiles(): DracoDecoderFiles | null {
  return dracoDecoderFiles ? { ...dracoDecoderFiles } : null
}

/** DRACOLoader 请求的 URL → 按文件名映射后的 URL；未设置映射或不是解码器文件时原样返回。 */
function resolveDracoUrl(url: string): string {
  const files = dracoDecoderFiles
  if (!files) return url
  const base = url.split(/[?#]/, 1)[0]?.split('/').pop() ?? ''
  const mapped = (files as Record<string, string | undefined>)[base]
  return mapped ?? url
}

export class ModelLoader {
  private draco: DRACOLoader | null = null
  private manager = new THREE.LoadingManager()
  private activePack: AssetPack | null = null
  /** 本次加载的选项（ModelLoader 一次只加载一个模型，与 activePack 的生命周期一致） */
  private loadOptions: ModelLoadOptions = {}

  constructor() {
    // 专属 manager：只给 DRACOLoader 用，URL 改写（setDracoDecoderFiles）不会波及其它加载
    const dracoManager = new THREE.LoadingManager()
    dracoManager.setURLModifier(resolveDracoUrl)
    this.draco = new DRACOLoader(dracoManager)
    this.draco.setDecoderPath(dracoDecoderPath)
  }

  private releasePack() {
    if (this.activePack) {
      this.activePack.dispose()
      this.activePack = null
    }
  }

  async loadFromFile(
    file: File,
    onProgress?: ProgressCallback,
    options: ModelLoadOptions = {}
  ): Promise<LoadResult> {
    const ext = file.name.split('.').pop()?.toLowerCase() || ''
    if (!isExtensionEnabled(ext)) {
      throw new Error(`Unsupported model format: ${file.name}`)
    }
    this.loadOptions = options
    this.releasePack()
    this.draco?.setDecoderPath(dracoDecoderPath)

    if (ext === 'zip') {
      return this.loadFromZip(file, onProgress)
    }

    if ((VRML_EXTENSIONS as readonly string[]).includes(ext)) {
      return this.loadExperimentalFile(file, ext, onProgress)
    }

    if ((STEP_EXTENSIONS as readonly string[]).includes(ext)) {
      return this.loadExperimentalFile(file, ext, onProgress)
    }

    // 直接从文件内容解析（各 Loader 的 parse），不建 blob: 地址：宿主页面 CSP 只允许同源时
    // （connect-src 不含 blob:），fetch(blob:) 会被拒绝。GLB 内嵌贴图同样从字节解码（gltfInMemory）。
    onProgress?.(5)
    const buffer = await file.arrayBuffer()
    onProgress?.(40)
    const object = await this.loadSceneFromBuffer(buffer, ext, file.name)
    onProgress?.(90)
    const result = this.finishLoad(object, ext, file.name, file.name)
    result.fileBlob = file
    return result
  }

  /** Experimental VRML / STEP — simple mesh preview, not production CAD fidelity */
  private async loadExperimentalFile(
    file: File,
    ext: string,
    onProgress?: ProgressCallback
  ): Promise<LoadResult> {
    onProgress?.(5)
    const buffer = await file.arrayBuffer()
    onProgress?.(30)

    let object: THREE.Group
    let materialReport: MaterialReport

    if ((VRML_EXTENSIONS as readonly string[]).includes(ext)) {
      const loaded = await loadVrmlFromBuffer(buffer, file.name)
      object = loaded.object
      materialReport = loaded.materialReport
    } else if ((STEP_EXTENSIONS as readonly string[]).includes(ext)) {
      const loaded = await loadStepFromBuffer(buffer, file.name)
      object = loaded.object
      materialReport = loaded.materialReport
    } else {
      throw new Error(`不支持的实验性格式: .${ext}`)
    }

    onProgress?.(80)
    normalizeObject(object, this.loadOptions)
    onProgress?.(100)

    return {
      object,
      animations: [],
      fileName: file.name,
      fileBlob: file,
      materialReport,
      entryName: file.name,
      experimental: true
    }
  }

  private async loadFromZip(file: File, onProgress?: ProgressCallback): Promise<LoadResult> {
    onProgress?.(5)
    const pack = await createAssetPackFromZip(file)
    // ZIP 本身启用不代表包内入口格式也启用：入口走的是同一批加载器，必须同样受限。
    // 在登记 activePack / 生成 blob URL 之前拒绝，并立即释放资源包。
    if (!isExtensionEnabled(pack.entryExt)) {
      pack.dispose()
      throw new Error(`Unsupported model format: ${pack.entryPath}`)
    }
    this.activePack = pack

    const entry = pack.files.get(pack.entryPath)
    if (!entry) {
      pack.dispose()
      throw new Error('ZIP 入口模型读取失败')
    }
    if (!entry.blobUrl) {
      entry.blobUrl = URL.createObjectURL(
        new Blob([entry.data as unknown as BlobPart], { type: entry.mimeType })
      )
      // AssetPack.dispose() owns all generated blob URLs, including the entry model.
      pack.blobUrls.push(entry.blobUrl)
    }

    onProgress?.(15)
    const manager = pack.manager
    manager.onProgress = (_url, loaded, total) => {
      if (total > 0) onProgress?.(20 + (loaded / total) * 70)
    }

    try {
      const object = await this.loadSceneFromUrl(
        entry.blobUrl,
        pack.entryExt,
        manager,
        pack.entryPath
      )

      // OBJ：尝试包内 MTL
      if (pack.entryExt === 'obj') {
        tryLoadMtlFromPack(pack, object)
      }

      // FBX/OBJ/3DS/DAE：材质启发式补全
      let materialReport = emptyReport('独立文件，无外挂资源包')
      if (['fbx', 'obj', '3ds', 'dae'].includes(pack.entryExt)) {
        materialReport = applyMaterialFallback(object, pack)
      } else if (pack.entryExt === 'gltf' || pack.entryExt === 'glb') {
        materialReport = emptyReport('GLTF/GLB 自带材质')
      }

      normalizeObject(object, this.loadOptions)
      onProgress?.(100)
      return {
        object,
        animations: (object.animations as THREE.AnimationClip[]) || [],
        fileName: file.name,
        fileBlob: file,
        materialReport,
        entryName: pack.entryPath
      }
    } catch (error) {
      pack.dispose()
      this.activePack = null
      throw error
    }
  }

  /** 与 loadSceneFromUrl 同样的格式分支，但用各 Loader 的 parse 从内存解析，不发任何请求 */
  private async loadSceneFromBuffer(buffer: ArrayBuffer, ext: string, name: string): Promise<THREE.Group> {
    const manager = this.manager
    const text = () => new TextDecoder().decode(buffer)
    switch (ext) {
      case 'glb':
      case 'gltf': {
        const loader = new GLTFLoader(manager)
        if (this.draco) loader.setDRACOLoader(this.draco)
        if (usesMeshopt(buffer)) loader.setMeshoptDecoder((await loadMeshopt()) as never)
        registerInMemoryResources(loader)
        const gltf = await loader.parseAsync(buffer, '')
        const group = ensureGroup(gltf.scene)
        group.animations = gltf.animations || []
        return group
      }
      case 'obj':
        return ensureGroup(new OBJLoader(manager).parse(text()))
      case 'fbx':
        return ensureGroup(new FBXLoader(manager).parse(buffer, ''))
      case '3ds':
        return ensureGroup(new TDSLoader(manager).parse(buffer, ''))
      case 'dae':
        return ensureGroup(new ColladaLoader(manager).parse(text(), '').scene)
      case '3mf':
        return ensureGroup(new ThreeMFLoader(manager).parse(buffer))
      case 'ply': {
        const geometry = new PLYLoader(manager).parse(buffer)
        geometry.computeVertexNormals()
        return ensureGroup(new THREE.Mesh(geometry, defaultPbrMaterial()))
      }
      case 'stl': {
        const geometry = new STLLoader(manager).parse(buffer)
        geometry.computeVertexNormals()
        return ensureGroup(new THREE.Mesh(geometry, defaultPbrMaterial()))
      }
      default:
        throw new Error(`不支持的模型格式: .${ext} (${name})`)
    }
  }

  private async loadSceneFromUrl(
    url: string,
    ext: string,
    manager: THREE.LoadingManager,
    name: string
  ): Promise<THREE.Group> {
    switch (ext) {
      case 'glb':
      case 'gltf': {
        const loader = new GLTFLoader(manager)
        if (this.draco) loader.setDRACOLoader(this.draco)
        // URL 加载拿不到内容，无法预先判断，照旧总是配上 Meshopt 解码器
        loader.setMeshoptDecoder((await loadMeshopt()) as never)
        const gltf = await loader.loadAsync(url)
        const group = ensureGroup(gltf.scene)
        // GLTFLoader 把动画挂在 gltf.animations 上（不在 scene 上），这里补挂到 Object3D，
        // 上层才拿得到（ViewerEngine.getAnimations / 导演台时间轴）
        group.animations = gltf.animations || []
        return group
      }
      case 'obj': {
        const loader = new OBJLoader(manager)
        return ensureGroup(await loader.loadAsync(url))
      }
      case 'fbx': {
        const loader = new FBXLoader(manager)
        return ensureGroup(await loader.loadAsync(url))
      }
      case '3ds': {
        const loader = new TDSLoader(manager)
        const group = await loader.loadAsync(url)
        return ensureGroup(group)
      }
      case 'dae': {
        const loader = new ColladaLoader(manager)
        const collada = await loader.loadAsync(url)
        // ColladaLoader 已经把动画挂在 scene.animations 上，ensureGroup 后即可被上层读到
        return ensureGroup(collada.scene)
      }
      case '3mf': {
        const loader = new ThreeMFLoader(manager)
        return ensureGroup(await loader.loadAsync(url))
      }
      case 'ply': {
        const loader = new PLYLoader(manager)
        const geometry = await loader.loadAsync(url)
        geometry.computeVertexNormals()
        const mesh = new THREE.Mesh(geometry, defaultPbrMaterial())
        return ensureGroup(mesh)
      }
      case 'stl': {
        const loader = new STLLoader(manager)
        const geometry = await loader.loadAsync(url)
        geometry.computeVertexNormals()
        const mesh = new THREE.Mesh(geometry, defaultPbrMaterial())
        return ensureGroup(mesh)
      }
      case 'wrl':
      case 'vrml':
      case 'step':
      case 'stp':
        throw new Error(
          `实验性格式 .${ext} 请通过 loadFromFile / createModelViewer 的 File 入口加载（当前 URL 管线未接）`
        )
      default:
        throw new Error(`不支持的模型格式: .${ext} (${name})`)
    }
  }

  async loadFromUrl(
    url: string,
    ext: string,
    onProgress?: ProgressCallback,
    displayName?: string
  ): Promise<LoadResult> {
    // 公开方法，宿主可能绕过 loadFromFile 直接调用，这里再卡一次启用列表。
    ext = ext.toLowerCase()
    if (!isExtensionEnabled(ext)) {
      throw new Error(`Unsupported model format: ${displayName || url}`)
    }
    const manager = this.manager
    manager.onProgress = (_url, loaded, total) => {
      if (total > 0) onProgress?.((loaded / total) * 100)
    }

    const object = await this.loadSceneFromUrl(
      url,
      ext,
      manager,
      displayName || url
    )
    return this.finishLoad(object, ext, displayName || url.split('/').pop() || `model.${ext}`, displayName || url)
  }

  /** 解析完成后的公共收尾：OBJ 缺材质时补默认材质、按加载选项归一化 */
  private finishLoad(object: THREE.Group, ext: string, fileName: string, entryName: string): LoadResult {
    let materialReport = emptyReport()
    if (ext === 'obj') {
      object.traverse((child) => {
        const mesh = child as THREE.Mesh
        if (mesh.isMesh && !mesh.material) {
          mesh.material = defaultPbrMaterial(0xcccccc)
        } else if (mesh.isMesh) {
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
          mats.forEach((m) => {
            const anyM = m as unknown as Record<string, unknown>
            if (m && !anyM.map) {
              anyM.roughness = 0.7
              anyM.metalness = 0.05
              m.needsUpdate = true
            }
          })
        }
      })
      materialReport = emptyReport('OBJ 未提供外挂 MTL/贴图时使用默认材质')
    }

    normalizeObject(object, this.loadOptions)
    return {
      object,
      animations: (object.animations as THREE.AnimationClip[]) || [],
      fileName,
      fileBlob: null,
      materialReport,
      entryName
    }
  }

  dispose() {
    this.releasePack()
    this.draco?.dispose()
  }
}
