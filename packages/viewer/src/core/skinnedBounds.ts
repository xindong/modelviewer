import * as THREE from 'three'

/**
 * 给骨骼网格（SkinnedMesh）预先算好物体级包围盒与包围球，结果与 three.js 自己算的一致（当前骨骼姿势），
 * 但相同输入只算一次。
 *
 * three.js 第一次用到骨骼网格的包围盒 / 包围球时（`Box3.setFromObject` 取景、渲染时的视锥裁剪），会把每个顶点
 * 按当前骨骼姿势算一遍再取范围，并且包围盒、包围球各算一遍、每个子网格各算一遍。几百个子网格共用一份十几万顶点
 * 数据的模型，这要几千万次矩阵运算，主线程卡住数秒。
 *
 * 这里：
 * - 顶点、骨骼索引、骨骼权重、骨架、绑定矩阵和网格位置都相同的子网格，结果必然相同，只算一次再复制；
 * - 包围球取包围盒的外接球（偏大，视锥裁剪不会误剔），不再逐顶点算第二遍；
 * - 有位置变形目标的网格结果还取决于各自的变形权重，不共用，交给 three.js 逐个算。
 * 不能改用几何本身（原始姿势）的范围：加载时的姿势和原始姿势不同的模型会取景过紧、画面被裁。
 * 已经有范围的网格不动。返回处理了几个骨骼网格。
 */
export function seedSkinnedBounds(root: THREE.Object3D): number {
  root.updateMatrixWorld(true)
  const ids = new WeakMap<object, number>()
  let nextId = 0
  const id = (value: object | null | undefined) => {
    if (!value) return 0
    let found = ids.get(value)
    if (found === undefined) ids.set(value, (found = ++nextId))
    return found
  }
  const boxes = new Map<string, THREE.Box3>()
  const posed = new Set<THREE.Skeleton>()
  let seeded = 0
  root.traverse((child) => {
    const mesh = child as THREE.SkinnedMesh
    if (!mesh.isSkinnedMesh || (mesh.boundingBox && mesh.boundingSphere)) return
    const geometry = mesh.geometry
    if (!geometry?.getAttribute('position')) return
    if (!mesh.boundingBox) {
      // 骨骼矩阵按当前姿势更新（渲染时 three.js 也会这样做），同一骨架只更新一次；
      // 骨骼不一定在 root 下面，先把每根骨骼的世界矩阵刷新到最新
      if (mesh.skeleton && !posed.has(mesh.skeleton)) {
        for (const bone of mesh.skeleton.bones) bone?.updateWorldMatrix(true, false)
        mesh.skeleton.update()
        posed.add(mesh.skeleton)
      }
      const key = geometry.morphAttributes.position?.length
        ? ''
        : [
            id(geometry.getAttribute('position')),
            id(geometry.getAttribute('skinIndex')),
            id(geometry.getAttribute('skinWeight')),
            id(mesh.skeleton),
            mesh.bindMode,
            mesh.bindMatrix.elements.join(','),
            mesh.matrixWorld.elements.join(',')
          ].join('|')
      const shared = key ? boxes.get(key) : undefined
      if (shared) mesh.boundingBox = shared.clone()
      else {
        mesh.computeBoundingBox()
        // computeBoundingBox 填好了 boundingBox，但类型收窄还停在上面的 null 判断
        if (key) boxes.set(key, (mesh.boundingBox as THREE.Box3 | null)!.clone())
      }
    }
    if (!mesh.boundingSphere) mesh.boundingSphere = mesh.boundingBox!.getBoundingSphere(new THREE.Sphere())
    seeded++
  })
  return seeded
}
