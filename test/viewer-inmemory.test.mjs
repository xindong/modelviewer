import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeDataUri, usesMeshopt } from '../packages/viewer/src/core/gltfInMemory.ts';

const bytes = (u8) => Array.from(u8);
const glb = (json) => {
  // 最小 GLB：12 字节文件头 + JSON 块（4 字节对齐，空格填充）
  let text = JSON.stringify(json);
  while (text.length % 4) text += ' ';
  const body = new TextEncoder().encode(text);
  const out = new Uint8Array(20 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, out.length, true);
  view.setUint32(12, body.length, true); view.setUint32(16, 0x4e4f534a, true);
  out.set(body, 20);
  return out.buffer;
};
const text = (s) => new TextEncoder().encode(s).buffer;

test('decodeDataUri decodes base64, including percent-escaped base64 characters', () => {
  assert.deepEqual(bytes(decodeDataUri('data:application/octet-stream;base64,AP8+/w==').bytes), [0, 255, 62, 255]);
  assert.deepEqual(bytes(decodeDataUri('data:application/octet-stream;base64,AP8%2B%2Fw%3D%3D').bytes), [0, 255, 62, 255]);
  assert.equal(decodeDataUri('data:image/png;base64,iVBORw==').mime, 'image/png');
});

test('decodeDataUri restores percent escapes as raw bytes (no UTF-8 round trip)', () => {
  assert.deepEqual(bytes(decodeDataUri('data:application/octet-stream,%00%FF%80A').bytes), [0, 255, 128, 65]);
  assert.deepEqual(bytes(decodeDataUri('data:,ab').bytes), [97, 98]);
  // 未转义的非 ASCII 字符按 UTF-8 编码
  assert.deepEqual(bytes(decodeDataUri('data:text/plain,é').bytes), [0xc3, 0xa9]);
  assert.throws(() => decodeDataUri('blob:abc'));
});

test('usesMeshopt reads the declared extensions, not raw text', () => {
  assert.equal(usesMeshopt(glb({ asset: { version: '2.0' }, extensionsUsed: ['EXT_meshopt_compression'] })), true);
  assert.equal(usesMeshopt(glb({ asset: { version: '2.0' }, extensionsRequired: ['KHR_meshopt_compression'] })), true);
  // JSON 转义写法仍然识别
  assert.equal(usesMeshopt(text('{"asset":{"version":"2.0"},"extensionsUsed":["E\\u0058T_meshopt_compression"]}')), true);
  // 说明文字里出现扩展名不算
  assert.equal(usesMeshopt(text('{"asset":{"version":"2.0","generator":"EXT_meshopt_compression"}}')), false);
  assert.equal(usesMeshopt(glb({ asset: { version: '2.0' } })), false);
  // 读不出 JSON 时交给 GLTFLoader 报错
  assert.equal(usesMeshopt(text('not json')), false);
  assert.equal(usesMeshopt(new ArrayBuffer(0)), false);
});
