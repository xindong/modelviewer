import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { seedSkinnedBounds } from '../packages/viewer/src/core/skinnedBounds.ts';

/** 一份顶点与骨骼数据：上半部分顶点跟随第二根骨骼 */
function skinData(size = 2) {
  const position = new THREE.BoxGeometry(size, size, size, 2, 4, 2).getAttribute('position');
  const count = position.count;
  const index = new Uint16Array(count * 4);
  const weight = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const upper = position.getY(i) > 0;
    index[i * 4] = upper ? 1 : 0;
    weight[i * 4] = 1;
  }
  return { position, skinIndex: new THREE.Uint16BufferAttribute(index, 4), skinWeight: new THREE.Float32BufferAttribute(weight, 4) };
}

function skeleton() {
  const root = new THREE.Bone();
  const tip = new THREE.Bone();
  root.add(tip);
  return { root, tip, skeleton: new THREE.Skeleton([root, tip]) };
}

/** 用给定的数据和骨架建骨骼网格（数据对象直接共用，不复制） */
function skinned(data, rig) {
  const geometry = new THREE.BufferGeometry();
  for (const [name, attribute] of Object.entries(data)) geometry.setAttribute(name, attribute);
  const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshBasicMaterial());
  mesh.bind(rig.skeleton);
  return mesh;
}

/** 统计逐顶点套骨骼的次数 */
function countSkinning() {
  let calls = 0;
  const original = THREE.SkinnedMesh.prototype.getVertexPosition;
  THREE.SkinnedMesh.prototype.getVertexPosition = function (i, target) { calls++; return original.call(this, i, target); };
  return { calls: () => calls, restore: () => { THREE.SkinnedMesh.prototype.getVertexPosition = original; } };
}

function scene(meshes, rig) {
  const group = new THREE.Group();
  group.add(rig.root, ...meshes);
  return group;
}

test('bounds follow the current pose, like three.js computes them', () => {
  const data = skinData();
  const rig = skeleton();
  const mesh = skinned(data, rig);
  // 对照：同一份数据、同一骨架，交给 three.js 自己算（两个都先在原始姿势下绑定，bind 会按当时的姿势重算骨骼逆矩阵）
  const reference = skinned(data, rig);
  const group = scene([mesh, reference], rig);
  rig.tip.position.y = 3; // 姿势和原始姿势不同：上半部分抬高 3
  seedSkinnedBounds(mesh);

  group.updateMatrixWorld(true);
  rig.skeleton.update();
  reference.computeBoundingBox();
  assert.deepEqual(mesh.boundingBox.min.toArray(), reference.boundingBox.min.toArray());
  assert.deepEqual(mesh.boundingBox.max.toArray(), reference.boundingBox.max.toArray());
  assert.ok(mesh.boundingBox.max.y > 3.9, 'posed vertices are inside the box (geometry alone would stop at 1)');
  assert.ok(mesh.boundingSphere.containsPoint(mesh.boundingBox.max) && mesh.boundingSphere.containsPoint(mesh.boundingBox.min), 'sphere encloses the box');
});

test('meshes sharing vertex data and skeleton are skinned once; framing and culling reuse it', () => {
  const data = skinData();
  const rig = skeleton();
  const meshes = Array.from({ length: 5 }, () => skinned(data, rig));
  const group = scene(meshes, rig);
  const counter = countSkinning();
  try {
    assert.equal(seedSkinnedBounds(group), 5);
    assert.equal(counter.calls(), data.position.count, 'one pass for all five');

    // 取景（Box3.setFromObject）与视锥裁剪（Frustum.intersectsObject）不再逐顶点算
    new THREE.Box3().setFromObject(group);
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
    camera.position.set(0, 0, 6);
    camera.updateMatrixWorld(true);
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    for (const m of meshes) assert.equal(frustum.intersectsObject(m), true);
    assert.equal(counter.calls(), data.position.count, 'no extra skinning afterwards');
  } finally {
    counter.restore();
  }
  // 各自一份，互不影响
  meshes[0].boundingBox.max.set(9, 9, 9);
  assert.notDeepEqual(meshes[1].boundingBox.max.toArray(), [9, 9, 9]);
});

test('different skeletons or morph targets are not shared', () => {
  const data = skinData();
  const a = skeleton();
  const b = skeleton();
  b.tip.position.y = 2;
  const morphed = skinned(data, a);
  morphed.geometry.morphAttributes.position = [data.position.clone()];
  morphed.updateMorphTargets();
  const meshes = [skinned(data, a), skinned(data, b), morphed];
  const group = new THREE.Group();
  group.add(a.root, b.root, ...meshes);
  const counter = countSkinning();
  try {
    assert.equal(seedSkinnedBounds(group), 3);
    assert.equal(counter.calls(), data.position.count * 3);
  } finally {
    counter.restore();
  }
  assert.ok(meshes[1].boundingBox.max.y > meshes[0].boundingBox.max.y, 'each skeleton keeps its own pose');
});

test('leaves plain meshes and existing skinned bounds alone', () => {
  const rig = skeleton();
  const plain = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
  const preset = skinned(skinData(), rig);
  preset.boundingBox = new THREE.Box3(new THREE.Vector3(-7, -7, -7), new THREE.Vector3(7, 7, 7));
  preset.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 12);
  const group = scene([plain, preset], rig);
  const counter = countSkinning();
  try {
    assert.equal(seedSkinnedBounds(group), 0);
    assert.equal(counter.calls(), 0);
  } finally {
    counter.restore();
  }
  assert.equal(plain.geometry.boundingBox, null);
  assert.deepEqual(preset.boundingBox.max.toArray(), [7, 7, 7]);
  assert.equal(preset.boundingSphere.radius, 12);
});
