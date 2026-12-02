import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { seedSkinnedBounds } from '../packages/viewer/src/core/skinnedBounds.ts';

/** 一个绑了两根骨骼的骨骼网格；position 可传入共享的顶点数据 */
function skinned(position) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', position);
  const count = position.count;
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
  const weights = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) weights[i * 4] = 1;
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
  const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshBasicMaterial());
  const root = new THREE.Bone();
  const child = new THREE.Bone();
  child.position.y = 1;
  root.add(child);
  mesh.add(root);
  mesh.bind(new THREE.Skeleton([root, child]));
  return mesh;
}

const cube = (size) => {
  const g = new THREE.BoxGeometry(size, size, size);
  return g.getAttribute('position');
};

/** 让骨骼网格一旦走逐顶点套骨骼的路径就记一次 */
function countSkinning(meshes) {
  let calls = 0;
  for (const mesh of meshes) {
    const original = mesh.getVertexPosition.bind(mesh);
    mesh.getVertexPosition = (i, target) => { calls++; return original(i, target); };
  }
  return () => calls;
}

test('skinned meshes get object-level bounds from geometry, without per-vertex skinning', () => {
  const mesh = skinned(cube(2));
  const group = new THREE.Group();
  group.add(mesh);
  const calls = countSkinning([mesh]);

  assert.equal(seedSkinnedBounds(group), 1);
  assert.deepEqual(mesh.boundingBox.min.toArray(), [-1, -1, -1]);
  assert.deepEqual(mesh.boundingBox.max.toArray(), [1, 1, 1]);
  assert.ok(mesh.boundingSphere.radius >= Math.sqrt(3) - 1e-6, 'sphere must enclose the box');

  // 取景（Box3.setFromObject）和视锥裁剪（Frustum.intersectsObject）都直接用填好的范围
  group.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(group);
  assert.deepEqual(box.max.toArray(), [1, 1, 1]);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.set(0, 0, 5);
  camera.updateMatrixWorld(true);
  const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  assert.equal(frustum.intersectsObject(mesh), true);
  assert.equal(calls(), 0, 'no vertex was skinned');
});

test('meshes sharing one position buffer reuse the same computed bounds', () => {
  const shared = cube(4);
  const meshes = Array.from({ length: 5 }, () => skinned(shared));
  const group = new THREE.Group();
  meshes.forEach((m) => group.add(m));
  let reads = 0;
  const original = THREE.Box3.prototype.setFromBufferAttribute;
  THREE.Box3.prototype.setFromBufferAttribute = function (attribute) { reads++; return original.call(this, attribute); };
  try {
    assert.equal(seedSkinnedBounds(group), 5);
  } finally {
    THREE.Box3.prototype.setFromBufferAttribute = original;
  }
  assert.equal(reads, 1, 'shared vertex data is scanned once');
  for (const m of meshes) assert.deepEqual(m.boundingBox.max.toArray(), [2, 2, 2]);
  // 各自一份，互不影响
  meshes[0].boundingBox.max.set(9, 9, 9);
  assert.deepEqual(meshes[1].boundingBox.max.toArray(), [2, 2, 2]);
});

test('uses glTF-provided geometry bounds as is', () => {
  const mesh = skinned(cube(2));
  mesh.geometry.boundingBox = new THREE.Box3(new THREE.Vector3(-3, -3, -3), new THREE.Vector3(3, 3, 3));
  mesh.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 4);
  seedSkinnedBounds(mesh);
  assert.deepEqual(mesh.boundingBox.max.toArray(), [3, 3, 3]);
  assert.equal(mesh.boundingSphere.radius, 4);
  assert.notEqual(mesh.boundingSphere, mesh.geometry.boundingSphere, 'cloned, not shared');
});

test('leaves plain meshes and existing skinned bounds alone', () => {
  const plain = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
  const preset = skinned(cube(2));
  preset.boundingBox = new THREE.Box3(new THREE.Vector3(-7, -7, -7), new THREE.Vector3(7, 7, 7));
  preset.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 12);
  const group = new THREE.Group();
  group.add(plain, preset);
  assert.equal(seedSkinnedBounds(group), 0);
  assert.equal(plain.geometry.boundingBox, null);
  assert.deepEqual(preset.boundingBox.max.toArray(), [7, 7, 7]);
  assert.equal(preset.boundingSphere.radius, 12);
});

test('morph targets are included via three.js geometry bounds', () => {
  const mesh = skinned(cube(2));
  const morph = cube(2).clone();
  for (let i = 0; i < morph.count; i++) morph.setY(i, morph.getY(i) * 5);
  mesh.geometry.morphAttributes.position = [morph];
  seedSkinnedBounds(mesh);
  assert.ok(mesh.boundingBox.max.y >= 5 - 1e-6, 'morph range included');
});
