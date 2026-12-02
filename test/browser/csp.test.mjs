// 严格 CSP（default-src 'self'，与 Cindy 插件页同款）下的浏览器加载测试。
// 运行：npm run test:browser（需要 Playwright Chromium：npx playwright install chromium；本地未安装时跳过，CI 中报错）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cpSync, createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../..');
const STRICT_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' data: blob:";
const TEXTURED = ['cube.glb', 'cube-datauri.gltf', 'cube-percent.gltf'];
const PLAIN = ['BoxAnimated.glb', 'stairs.obj'];

const browserMissing = !existsSync(chromium.executablePath());
if (browserMissing && process.env.CI) throw new Error('Playwright Chromium is required in CI: npx playwright install chromium');

let out, browser;
const servers = [];

function serve(dir, csp) {
  const types = { '.html': 'text/html', '.js': 'text/javascript' };
  const server = http.createServer((req, res) => {
    const file = join(dir, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    const type = types[extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, ...(type === 'text/html' && csp ? { 'content-security-policy': csp } : {}) });
    createReadStream(file).pipe(res);
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

/** .gltf 的另一种合法写法：buffer 用百分号转义（非 base64），贴图 base64 里的 + / 写成 %2B %2F */
function percentVariant(json) {
  const gltf = JSON.parse(json);
  for (const buffer of gltf.buffers) {
    const bytes = Buffer.from(buffer.uri.split(',')[1], 'base64');
    buffer.uri = 'data:application/octet-stream,' + Array.from(bytes, (b) => '%' + b.toString(16).padStart(2, '0').toUpperCase()).join('');
  }
  for (const image of gltf.images ?? []) image.uri = image.uri.replace(/\+/g, '%2B').replace(/\//g, (m, offset) => (offset > image.uri.indexOf(',') ? '%2F' : m));
  return JSON.stringify(gltf);
}

async function render(origin, names) {
  const page = await browser.newPage();
  const requests = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(`${origin}/index.html`);
  await page.waitForFunction(() => 'run' in window, null, { timeout: 15000 });
  const results = await page.evaluate((list) => window.run(list), names);
  await page.close();
  return { results, requests };
}

before(async () => {
  if (browserMissing) return;
  out = mkdtempSync(join(tmpdir(), 'mivo-csp-'));
  await build({
    root: here,
    configFile: false,
    logLevel: 'error',
    build: { outDir: out, emptyOutDir: true, target: 'es2022', modulePreload: false, rollupOptions: { input: join(here, 'index.html') } },
  });
  cpSync(join(repo, 'test/fixtures/csp'), out, { recursive: true });
  cpSync(join(repo, 'packages/viewer/public/BoxAnimated.glb'), join(out, 'BoxAnimated.glb'));
  writeFileSync(join(out, 'cube-percent.gltf'), percentVariant(readFileSync(join(out, 'cube-datauri.gltf'), 'utf8')));
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  for (const server of servers) server.close();
  if (out) rmSync(out, { recursive: true, force: true });
});

test('strict CSP: models load from file bytes with embedded textures, no violations, no Meshopt', { skip: browserMissing && 'Playwright Chromium not installed' }, async () => {
  const origin = await serve(out, STRICT_CSP);
  const { results, requests } = await render(origin, [...TEXTURED, ...PLAIN]);
  for (const name of [...TEXTURED, ...PLAIN]) {
    const r = results[name];
    assert.equal(r.ok, true, `${name}: ${r.error}`);
    assert.deepEqual(r.violations, [], `${name} CSP violations`);
    assert.ok(r.opaque > 0.1, `${name} rendered nothing`);
  }
  // 三种写法的内嵌贴图都贴上了，且出图一致
  for (const name of TEXTURED) assert.ok(results[name].red > 0.001, `${name} texture missing`);
  for (const name of TEXTURED.slice(1)) assert.ok(Math.abs(results[name].red - results['cube.glb'].red) < 0.001, `${name} differs from cube.glb`);
  // 未压缩模型不加载 Meshopt 解码器（它一加载就初始化 WebAssembly）
  assert.equal(requests.filter((url) => /meshopt/i.test(url)).length, 0);
});

test('strict CSP: Meshopt-compressed GLB fails with a CSP error', { skip: browserMissing && 'Playwright Chromium not installed' }, async () => {
  const origin = await serve(out, STRICT_CSP);
  const { results } = await render(origin, ['meshopt.glb']);
  assert.equal(results['meshopt.glb'].ok, false);
  assert.match(results['meshopt.glb'].error, /WebAssembly|Content Security/i);
});

test('without CSP: Meshopt-compressed GLB renders like the uncompressed model', { skip: browserMissing && 'Playwright Chromium not installed' }, async () => {
  const origin = await serve(out, undefined);
  const { results, requests } = await render(origin, ['meshopt.glb', 'BoxAnimated.glb']);
  assert.equal(results['meshopt.glb'].ok, true, results['meshopt.glb'].error);
  assert.ok(Math.abs(results['meshopt.glb'].opaque - results['BoxAnimated.glb'].opaque) < 0.02);
  assert.ok(requests.some((url) => /meshopt/i.test(url)), 'Meshopt decoder should load for a compressed model');
});

test('strict CSP: skinned GLB with shared vertex data is skinned once and framed like three.js', { skip: browserMissing && 'Playwright Chromium not installed' }, async () => {
  const origin = await serve(out, STRICT_CSP);
  const page = await browser.newPage();
  await page.goto(`${origin}/index.html`);
  await page.waitForFunction(() => 'runSkinned' in window, null, { timeout: 15000 });
  const result = await page.evaluate(() => window.runSkinned(40));
  await page.close();
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.violations, []);
  assert.ok(result.opaque > 0.02, 'rendered nothing');
  // 骨骼姿势与原始姿势不同：取景仍要包住整个模型（四边都不贴边 = 没被裁），也不能缩得太小
  const { left, top, right, bottom, span } = result.extent;
  assert.ok(left > 0.02 && top > 0.02 && right < 0.98 && bottom < 0.98, `model touches the edge: ${JSON.stringify(result.extent)}`);
  assert.ok(span > 0.6, `model framed too small: ${JSON.stringify(result.extent)}`);
  // 40 个子网格共用一份顶点与骨架：按当前姿势逐顶点算范围只做一遍（未优化时 40 个 × 包围盒、包围球各一遍）
  assert.ok(result.skinned > 0 && result.skinned <= result.vertices, `skinned ${result.skinned} vertices, expected one pass of ${result.vertices}`);
});
