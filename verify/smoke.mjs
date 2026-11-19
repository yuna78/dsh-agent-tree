#!/usr/bin/env node
/**
 * dsh-plugin-agent-tree 冒烟测试。不联网、不开 DSH、不开浏览器：
 *
 *   1) npm 包契约（能装 / 能被市场识别 / 不会把测试和私有配置发出去）
 *   2) cordis.patch.yml 插入的模块名 = 包名
 *   3) 客户端半部该注册的座位、该读的数据源是否还在
 *   4) 宿主半部的路由 / 鉴权 / 超时护栏是否还在
 *   5) 公开文件里没有本机路径 / token / 私有端点
 *   6) 跑完整单测（node --test test/*.test.mjs）
 *
 * 运行：node verify/smoke.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const warnings = [];

const fail = (message) => failures.push(message);
const warn = (message) => warnings.push(message);
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

/** 公开文件里不该出现的东西：本机路径、凭证、私有端点。 */
const FORBIDDEN = [
  [/\/Users\/(?!x\/|example\/)[a-z0-9._-]+/i, '本机绝对路径'],
  [/ghp_[A-Za-z0-9]{20,}/, 'GitHub token'],
  [/sk-[A-Za-z0-9_-]{20,}/, 'API key'],
  [/WOCHENG_[A-Z0-9_]*KEY/, '私有 provider key 名'],
  [/wochengtv\.net/, '私有中转端点'],
  [/yuna\.sun@/, '个人邮箱'],
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------- 1. 包契约
const pkg = JSON.parse(read('package.json'));

if (!/^dsh-plugin-[a-z0-9-]+$/.test(pkg.name)) fail(`包名应为 dsh-plugin-<x>：${pkg.name}`);
if (pkg.private !== false) fail('private 必须是 false，否则 npm publish 会 EPRIVATE');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.version)) fail(`版本号不合法：${pkg.version}`);
if (!pkg.description || pkg.description.length < 20) fail('description 太短，市场看不清用途');
if (!pkg.dsh || !pkg.dsh.bundle || !pkg.dsh.bundle.patch) fail('缺 dsh.bundle.patch —— 市场会判「不可安装」');
if (!pkg.dsh || !pkg.dsh.client || pkg.dsh.client.platform !== 'web') fail('缺 dsh.client.platform=web');
if (!Array.isArray(pkg.files) || pkg.files.length === 0) fail('缺 files 白名单');
if (!pkg.repository || !/github\.com[/:]yuna78\/dsh-agent-tree/.test(pkg.repository.url)) {
  fail('repository 必须指向 GitHub 仓库（市场靠它判定 npm 归属）');
}
if (!pkg.homepage) fail('缺 homepage');
if (!pkg.bugs || !pkg.bugs.url) fail('缺 bugs.url');
if (!pkg.license) fail('缺 license');
if (!pkg.engines || !pkg.engines.dsh) fail('缺 engines.dsh 兼容范围');
if (!pkg.peerDependencies || !pkg.peerDependencies['@deepseek-ai/dsh']) {
  warn('没有 peerDependencies["@deepseek-ai/dsh"]，安装时不会校验宿主版本');
}
if (pkg.peerDependencies && pkg.peerDependencies['@deepseek-ai/dsh'] && !/-rc\./.test(pkg.peerDependencies['@deepseek-ai/dsh'])) {
  warn('peer 范围里没有预发布分支：DSH 还在 -rc 线时会被静默排除');
}

// ---- DSH 版本门：两条线各查各的，所以两处范围必须同步 ----
//   DSH 0.2.0-rc.2：evaluatePluginCompatibility 只读 peerDependencies，engines.dsh 被忽略；
//   DSH 0.2.1+：     反过来只读 engines.dsh，peer 不再参与。
// 只放宽一处 = 另一条线照样装不上，因此这里把「两处相等 + 覆盖 0.2.0-rc.2～0.2.x」钉死。
const DSH_RANGE = '>=0.2.0-rc.2 <0.3.0';
if (pkg.engines?.dsh !== DSH_RANGE) {
  fail(`engines.dsh 应为 ${DSH_RANGE}（现在是 ${pkg.engines?.dsh}）—— 0.2.1+ 只认这条`);
}
if (pkg.peerDependencies?.['@deepseek-ai/dsh'] !== DSH_RANGE) {
  fail(`peerDependencies["@deepseek-ai/dsh"] 应为 ${DSH_RANGE}（现在是 ${pkg.peerDependencies?.['@deepseek-ai/dsh']}）—— 0.2.0-rc.2 只认这条`);
}

/**
 * 最小 semver 子集：只判「>= 下界 < 上界」，预发布按 semver 逐段比较。
 * 不实现「预发布只匹配同 M.m.p」那条规则，因为 DSH 判定时显式开了 includePrerelease:true。
 */
function parseSemver(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(text).trim());
  if (!match) throw new Error(`不是合法版本号：${text}`);
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] === undefined ? [] : match[4].split('.') };
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
  }
  // 没有预发布的大于有预发布的（0.2.1 > 0.2.1-rc.1）。
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index];
    const y = b.pre[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function satisfiesDshRange(version, range) {
  const match = /^>=\s*(\S+)\s+<\s*(\S+)$/.exec(String(range).trim());
  if (!match) return false;
  return compareSemver(version, match[1]) >= 0 && compareSemver(version, match[2]) < 0;
}

// 支持面：0.2.0 线 + 0.2.1 线（含它们的预发布）都要收，0.1.x 与 0.3.0 必须挡掉。
const DSH_RANGE_SAMPLES = [
  ['0.2.0-rc.1', false],
  ['0.2.0-rc.2', true],
  ['0.2.1-alpha.1', true],
  ['0.2.1-rc.2', true],
  ['0.2.1-rc.5', true],
  ['0.2.2-alpha.2', true],
  ['0.1.7-rc.2', false],
  ['0.3.0', false],
];
for (const [version, expected] of DSH_RANGE_SAMPLES) {
  const actual = satisfiesDshRange(version, DSH_RANGE);
  if (actual !== expected) fail(`版本范围 ${DSH_RANGE} 对 ${version} 判定错：期望 ${expected}，实际 ${actual}`);
}
if (!pkg.keywords || !pkg.keywords.includes('dsh') || !pkg.keywords.includes('dsh-plugin')) {
  fail('keywords 至少要有 dsh / dsh-plugin');
}
if (!pkg.scripts || !pkg.scripts.prepublishOnly) fail('缺 scripts.prepublishOnly，发布前不会自动跑门禁');

const bundlePatchPath = pkg.dsh?.bundle?.patch;
if (bundlePatchPath && !existsSync(join(ROOT, bundlePatchPath))) fail(`dsh.bundle.patch 指向的文件不存在：${bundlePatchPath}`);

for (const entry of pkg.files || []) {
  const target = join(ROOT, entry.replace(/\/$/, ''));
  if (!existsSync(target)) fail(`files 白名单里的 ${entry} 不存在`);
}

// ---------------------------------------------------------- 2. cordis.patch.yml
if (bundlePatchPath && existsSync(join(ROOT, bundlePatchPath))) {
  const patch = read(bundlePatchPath);
  if (!patch.includes(`name: '${pkg.name}'`) && !patch.includes(`name: "${pkg.name}"`)) {
    fail(`cordis.patch.yml 里的 name 必须是 ${pkg.name}（否则装完加载不到模块）`);
  }
  if (!/- insert:/.test(patch)) fail('cordis.patch.yml 缺 insert 段');
}

// ------------------------------------------------------------- 3. 客户端半部
const client = read('client.js');
const CLIENT_MARKERS = [
  ["__ModuleLoader__", '客户端模块加载器入口'],
  ["OVERLAY_ID = 'dsh-agent-tree.mini'", 'overlay 座位 id'],
  ["'shell.overlay'", 'shell.overlay 座位'],
  ['selectActiveTree', '建树函数'],
  ['projectionValues', '投影读取'],
  ['modelSelection', '模型标签数据源'],
  ['schedule.catalog', '定时任务数据源'],
  ["'remote.schedule'", '定时任务命名空间兜底'],
  ['proc.threads', 'codex 子对话渲染'],
  ['pendingInteraction', '待你处理（提问/审批/计划审阅）数据源'],
  ['api-session/status', '实时 running 事件'],
  ['/local/dsh-agent-tree/processes', '外部进程接口'],
  ['workspaces.list.getSnapshot', 'workspace 归属'],
  ['subagentAddress', '跳转地址'],
  ['buildInstances', '本机其它 dsh 实例渲染'],
  ['data.instances', '实例列表接口字段'],
  ['NPM_LATEST_URL', '检查更新接口'],
  ['PLACEMENT_KEY', '展示位置偏好'],
  ["'sidebar.footer.action'", '侧栏底部入口座位'],
  ['renderUpdatePanel', '检查更新面板'],
  ['PLUGIN_VERSION', '客户端版本号'],
  ["id: 'whale-girl'", '鲸鱼娘·小姑娘皮肤'],
  ["id: 'bamboo'", '竹林皮肤'],
  ["id: 'orchid'", '兰花皮肤'],
  ['SKIN_DECOR', '外框装饰素材表'],
  ['whaleGirl', '小姑娘装饰素材 key'],
  ['DOCK_STATE_ROUTE', '桌面浮窗发布路由'],
  ['__DSH_AGENT_TREE_DOCK__', '桌面壳标记（壳内不再发布）'],
  ['dockPayload', '浮窗快照裁剪'],
  ["'dsh-agent-tree-rows'", '行容器 class（桌面壳钉高度用）'],
];
for (const [marker, label] of CLIENT_MARKERS) {
  if (!client.includes(marker)) fail(`client.js 少了${label}（${marker}）`);
}
if (!client.includes('inherited')) fail('client.js 少了模型继承标记（inherited）');

// 检查更新靠 client.js 里的版本号：它必须和 package.json 一致，否则会误报 / 漏报。
const clientVersion = /const PLUGIN_VERSION = '([^']+)'/.exec(client);
if (!clientVersion) fail('client.js 里没有 PLUGIN_VERSION 常量');
else if (clientVersion[1] !== pkg.version) {
  fail(`client.js 的 PLUGIN_VERSION=${clientVersion[1]} 和 package.json 的 ${pkg.version} 不一致`);
}
if (!client.includes('https://registry.npmjs.org/dsh-plugin-agent-tree/latest')) {
  fail('client.js 少了 npm registry 的 latest 地址（检查更新用）');
}

// --------------------------------------------------- 3.5 语言资源（多语言）
// 插件市场/插件页读的是 locale/*.json 里的 meta；这里只查「文件在 + 导出对 + 字段全」，
// 具体中英字典是否对齐由单测覆盖。
const LOCALES = ['en', 'zh'];
if (!pkg.exports || !pkg.exports['./locale/*.json']) {
  fail('package.json 的 exports 缺 ./locale/*.json —— 插件页读不到标题/说明');
}
for (const locale of LOCALES) {
  const path = `locale/${locale}.json`;
  if (!existsSync(join(ROOT, path))) {
    fail(`缺语言资源：${path}`);
    continue;
  }
  if (!(pkg.files || []).includes(path)) fail(`package.json 的 files 没带 ${path}，npm 包里会没有它`);
  let meta = null;
  try {
    meta = JSON.parse(read(path)).meta;
  } catch (error) {
    fail(`${path} 不是合法 JSON：${error.message}`);
    continue;
  }
  if (!meta || typeof meta.title !== 'string' || meta.title.trim() === '') fail(`${path} 缺 meta.title`);
  if (!meta || typeof meta.description !== 'string' || meta.description.length < 20) {
    fail(`${path} 的 meta.description 太短，插件页看不清用途`);
  }
  if (meta && meta.detail !== undefined) {
    if (typeof meta.detail !== 'string' || !meta.detail.endsWith('.md')) fail(`${path} 的 meta.detail 必须以 .md 结尾`);
    else if (!existsSync(join(ROOT, meta.detail))) fail(`${path} 的 meta.detail 指向不存在的文件：${meta.detail}`);
  }
}
if (!client.includes("LOCALE_NS = 'dsh-agent-tree'")) fail('client.js 少了客户端 locale 命名空间（LOCALE_NS）');
if (!client.includes('ctx.get') || !client.includes('attachLocale')) {
  fail('client.js 没有接入 DSH 客户端 locale 服务（attachLocale）');
}

// ------------------------------------------------------------- 4. 宿主半部
const host = read('index.js');
const HOST_MARKERS = [
  ['export const inject', 'inject 声明'],
  ['webServer', 'webServer 服务注入'],
  ['requestRejection', '鉴权护栏'],
  ['execFile', '进程探测'],
  ['parseProcessTable', '进程表解析'],
  ['detectAgent', 'CLI 识别'],
  ['CACHE_MS', '结果缓存'],
  ['PS_TIMEOUT_MS', '超时护栏'],
  ['parseRolloutMeta', 'codex rollout 解析'],
  ['codexThreadsUnder', 'codex 子对话树'],
  ['rollout-', 'codex 会话文件前缀'],
  ['dshInstances', '本机 dsh 实例发现'],
  ['-sTCP:LISTEN', '实例监听端口读取'],
  ['DOCK_STATE_PATH', '桌面浮窗状态路由'],
  ['DOCK_ACTION_PATH', '桌面浮窗动作路由'],
  ['dockTokenMatches', '桌面壳 token 校验'],
  ['publishDockDescriptor', '桌面壳握手文件'],
  ['queueDockAction', '浮窗点击动作排队'],
  ['x-agent-tree-dock-token', '桌面壳 token 请求头'],
];
for (const [marker, label] of HOST_MARKERS) {
  if (!host.includes(marker)) fail(`index.js 少了${label}（${marker}）`);
}
if (!/sendJson\(res, 200/.test(host)) fail('宿主路由没有 200 JSON 响应');
if (!/ctx\.effect\(/.test(host)) fail('宿主路由没有放进 ctx.effect，卸载时不会释放');
if (!/'GET'|\"GET\"/.test(host) || !/405/.test(host)) warn('宿主路由没看到只读方法限制（405）');

// --------------------------------------------------- 4.5 桌面浮窗（desktop/）
// 壳是「能跑出 DSH 窗口」的另一半：编译产物不进包，但源码和渲染页必须随包发布，
// 用户 npm run dock:build 就地编译。细节见 desktop/README.md。
const desktopFiles = [
  'desktop/build.sh',
  'desktop/dock.swift',
  'desktop/dock.html',
  'desktop/dock.css',
  'desktop/dock.js',
  'desktop/dock-bin.mjs',
  'desktop/README.md',
  'desktop/vendor/react.js',
  'desktop/vendor/react-dom.js',
  'desktop/vendor/README.md',
];
for (const file of desktopFiles) {
  if (!existsSync(join(ROOT, file))) fail(`桌面壳缺文件：${file}`);
  if (!pkg.files.includes(file)) fail(`package.json 的 files 没带 ${file}，npm 包里会没有桌面壳`);
}
const dockHtml = read('desktop/dock.html');
for (const marker of ['./client.js', '__DSH_AGENT_TREE_DOCK__', './dock.js', './vendor/react.js']) {
  if (!dockHtml.includes(marker)) fail(`desktop/dock.html 少了 ${marker}`);
}
const dockJs = read('desktop/dock.js');
for (const marker of ['MiniInner', '__dockState', 'messageHandlers', 'dsh-agent-tree-card']) {
  if (!dockJs.includes(marker)) fail(`desktop/dock.js 少了 ${marker}`);
}
const dockSwift = read('desktop/dock.swift');
for (const marker of ['/local/dsh-agent-tree/dock/state', 'x-agent-tree-dock-token', 'passRects', 'userContentController', 'agent-tree-dock-']) {
  if (!dockSwift.includes(marker)) fail(`desktop/dock.swift 少了 ${marker}`);
}
if (!read('.gitignore').includes('desktop/build/')) fail('.gitignore 少了 desktop/build/（编译产物不进 git）');

// ------------------------------------------------------------ 5. 隐私与卫生
const scanTargets = [
  'package.json',
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'LICENSE',
  'desktop/dock.swift',
  'desktop/dock.html',
  'desktop/dock.css',
  'desktop/dock.js',
  'desktop/dock-bin.mjs',
  'desktop/README.md',
  ...walk(join(ROOT, 'docs')).map((file) => relative(ROOT, file)),
  ...walk(join(ROOT, 'test')).map((file) => relative(ROOT, file)),
  ...walk(join(ROOT, 'scripts')).map((file) => relative(ROOT, file)),
  ...walk(join(ROOT, 'verify')).map((file) => relative(ROOT, file)),
  ...walk(join(ROOT, 'desktop/vendor')).map((file) => relative(ROOT, file)),
];
for (const file of scanTargets) {
  if (!existsSync(join(ROOT, file))) continue;
  if (statSync(join(ROOT, file)).size > 512 * 1024) continue;
  const text = read(file);
  for (const [pattern, label] of FORBIDDEN) {
    if (pattern.test(text)) fail(`${file} 命中${label}：${pattern}`);
  }
}

// ------------------------------------------------------------------ 6. 单测
const tests = spawnSync(process.execPath, ['--test', 'test/*.test.mjs'], {
  cwd: ROOT,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
});
const testOut = `${tests.stdout || ''}${tests.stderr || ''}`;
const passMatch = /# pass (\d+)/.exec(testOut) || /ℹ pass (\d+)/.exec(testOut);
const failMatch = /# fail (\d+)/.exec(testOut) || /ℹ fail (\d+)/.exec(testOut);
if (tests.status !== 0) {
  fail(`单测没通过（exit ${tests.status}）\n${testOut.split('\n').slice(-25).join('\n')}`);
}
const testLine = passMatch ? `单测 ${passMatch[1]} 通过 / ${failMatch ? failMatch[1] : '?'} 失败` : '单测（未取到计数）';

// -------------------------------------------------------------------- 汇总
console.log(`\nAgent Tree 冒烟自检 · ${relative(process.cwd(), ROOT) || '.'}`);
console.log('─'.repeat(64));
console.log(`包：${pkg.name}@${pkg.version} · ${testLine}`);
if (warnings.length > 0) {
  for (const message of warnings) console.log(`! WARN ${message}`);
}
if (failures.length > 0) {
  for (const message of failures) console.log(`✗ FAIL ${message}`);
  console.log('─'.repeat(64));
  console.log(`FAILED · ${failures.length} 项\n`);
  process.exit(1);
}
console.log('─'.repeat(64));
console.log(`PASS · 契约 / 座位 / 数据源 / 隐私 / 单测 全绿（warn ${warnings.length}）\n`);
