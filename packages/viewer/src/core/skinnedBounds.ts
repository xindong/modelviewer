import * as THREE from 'three'

/**
 * 给骨骼网格（SkinnedMesh）预先填好物体级包围盒与包围球，取几何本身（原始姿势）的范围。
 *
 * three.js 第一次用到骨骼网格的包围盒 / 包围球时（`Box3.setFromObject` 取景、渲染时的视锥裁剪），
 * 会把每个顶点按当前骨骼姿势算一遍再取范围，算完缓存、之后不再更新。顶点多、子网格多的模型
 * （例如几百个子网格共用一份十几万顶点的数据）这一步要几千万次矩阵运算，主线程卡住数秒。
 *
 * 这里改用几何的范围：glTF 加载器已按 accessor 的 min / max 填好（不用遍历顶点）；其他格式没有时
 * 才遍历一次，并且同一份顶点数据只算一次。语义与 three.js 一致（算一次、之后不更新），只是取的是
 * 原始姿势而不是加载时的姿势：两者差别很大的模型，取景可能略有偏差。已经有包围盒的网格不动。
 *
 * 返回处理了几个骨骼网格。
 */
export function seedSkinnedBounds(root: THREE.Object3D): number {
  const boxes = new Map<THREE.BufferAttribute | THREE.InterleavedBufferAttribute, THREE.Box3>()
  let seeded = 0
  root.traverse((child) => {
    const mesh = child as THREE.SkinnedMesh
    if (!mesh.isSkinnedMesh || (mesh.boundingBox && mesh.boundingSphere)) return
    const geometry = mesh.geometry
    const position = geometry?.getAttribute('position')
    if (!position) return
    if (!geometry.boundingBox) {
      // 有位置变形目标时交给 three.js 按几何算（会把变形范围也算进去），不按顶点数据共享
      if (geometry.morphAttributes.position?.length) geometry.computeBoundingBox()
      else {
        let box = boxes.get(position)
        // 类型只声明了 BufferAttribute；实现按 fromBufferAttribute 逐个读，交错存储的顶点数据同样可用
        if (!box) boxes.set(position, (box = new THREE.Box3().setFromBufferAttribute(position as THREE.BufferAttribute)))
        geometry.boundingBox = box.clone()
      }
    }
    const box = geometry.boundingBox!
    if (box.isEmpty()) return
    if (!mesh.boundingBox) mesh.boundingBox = box.clone()
    if (!mesh.boundingSphere) {
      // glTF 已给出几何包围球就直接用；否则用包围盒的外接球（偏大，视锥裁剪不会误剔）
      mesh.boundingSphere = geometry.boundingSphere ? geometry.boundingSphere.clone() : box.getBoundingSphere(new THREE.Sphere())
    }
    seeded++
  })
  return seeded
}
