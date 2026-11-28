import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  parseProcessTable,
  detectAgent,
  argCwd,
  buildProcessRoots,
  childLabel,
  isCodexBackend,
  isClaudeDesktop,
  codexRowActivity,
  parseRolloutMeta,
  codexThreadsUnder,
  codexHome,
  userPromptOf,
  shortPrompt,
  firstUserPrompt,
  promptTitleOf,
  pickCodexRoot,
  parseLsofSessions,
  acceptDockState,
  dockDescriptorPath,
  dockOnline,
  dockSnapshot,
  dockTokenLength,
  dockTokenMatches,
  noteDockSeen,
  publishDockDescriptor,
  queueDockAction,
  readJsonBody,
  resetDockBridge,
  takeDockActions,
  dockTokenValue,
} from '../index.js';

/**
 * 在 Node 里模拟浏览器模块加载器：拿到 client.js 的 factory，喂一个假的
 * `require('react')`，再调用 apply(ctx) 看它注册了哪个座位。
 */
let clientModule = null;
let registrations = [];

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  Fragment: Symbol('Fragment'),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value ?? null }),
  useMemo: (fn) => fn(),
};

globalThis.window = {
  innerWidth: 1440,
  innerHeight: 900,
  localStorage: {
    store: new Map(),
    getItem(key) {
      return this.store.has(key) ? this.store.get(key) : null;
    },
    setItem(key, value) {
      this.store.set(key, String(value));
    },
  },
  addEventListener() {},
  removeEventListener() {},
  __ModuleLoader__: {
    load({ id, factory }) {
      const requireShim = (name) => {
        if (name === 'react') return fakeReact;
        throw new Error(`unexpected require(${name})`);
      };
      clientModule = factory(requireShim);
      clientModule.id = id;
    },
  },
};

const fakeSlots = {
  inject: (name, fn) => {
    registrations.push(`inject:${name}`);
    return fn();
  },
  register: (descriptor) => {
    registrations.push(`register:${descriptor.name}:${descriptor.key ?? descriptor.id}`);
    return () => {};
  },
};

const fakeCtx = {
  sessions: {
    list: { getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }) },
    subagentAddress: () => undefined,
  },
  workspaces: {
    list: {
      getSnapshot: () => ({
        items: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        state: 'idle',
        phase: 'ready',
        error: null,
      }),
    },
  },
  remote: { $on: () => () => {} },
  uiWorkspace: { openSession() {} },
  slots: fakeSlots,
  effect: (fn) => fn(),
};

await import('../client.js');

test('client bundle loads and exposes apply/inject', () => {
  assert.ok(clientModule, 'module should be registered on window.__ModuleLoader__');
  assert.equal(clientModule.id, 'dsh-plugin-agent-tree');
  assert.equal(typeof clientModule.apply, 'function');
  assert.deepEqual(clientModule.inject, ['sessions', 'slots', 'workspaces', 'remote', 'uiWorkspace', 'locale']);
});

test('apply mounts exactly one mini overlay (no main panel, no sidebar tab)', () => {
  registrations = [];
  clientModule.apply(fakeCtx);
  assert.deepEqual(registrations, ['inject:shell.overlay', 'register:shell.overlay:dsh-agent-tree.mini']);
});

const workspaceState = {
  items: [
    { workspaceId: 'w1', path: '/Users/x/proj-alpha', title: 'proj-alpha', sessionIds: ['c1', 'c2'] },
    { workspaceId: 'w2', path: '/Users/x/proj-beta', title: '', sessionIds: ['c3'] },
  ],
};

const sessionState = {
  ids: ['c1', 'c2', 's1', 's2', 'g1', 'c3', 's3', 'orphan', 's4', 'blank'],
  byId: {
    c1: { id: 'c1', displayTitle: '会话一', updatedAt: 500, running: false },
    c2: { id: 'c2', displayTitle: '会话二', updatedAt: 400, running: false },
    s1: { id: 's1', displayTitle: '子代理-1', parentId: 'c1', origin: 'subagent', updatedAt: 200, running: true },
    s2: { id: 's2', displayTitle: '子代理-2', parentId: 'c1', origin: 'subagent', updatedAt: 300, running: true },
    g1: { id: 'g1', displayTitle: '孙代理-1', parentId: 's1', origin: 'subagent', updatedAt: 250, running: true },
    c3: { id: 'c3', displayTitle: '会话三', updatedAt: 100, running: false },
    s3: { id: 's3', displayTitle: '已完成子代理', parentId: 'c3', origin: 'subagent', updatedAt: 90, running: false },
    orphan: { id: 'orphan', displayTitle: '无工作区会话', updatedAt: 600, running: false },
    s4: { id: 's4', displayTitle: '孤儿子代理', parentId: 'orphan', origin: 'subagent', updatedAt: 650, running: true },
    blank: { id: 'blank', blank: true, origin: 'subagent', running: true },
  },
};

test('selectActiveTree nests conversation → subagent → grandchild', () => {
  const { selectActiveTree } = clientModule.__test;
  const tree = selectActiveTree(sessionState, workspaceState, null);

  assert.equal(tree.groups.length, 2, 'w1 有活跃分支；w2 没有 → 只剩 w1 + 未分组');
  const [first, ungrouped] = tree.groups;
  assert.equal(first.label, 'proj-alpha', 'workspace 标题优先，没有则用目录名');
  assert.equal(ungrouped.label, '未分组');

  const conversation = first.items[0];
  assert.equal(conversation.kind, 'conversation');
  assert.equal(conversation.row.id, 'c1');
  assert.equal(conversation.active, false, 'c1 自己没在跑，是子代理在跑');
  assert.deepEqual(
    conversation.children.map((child) => child.row.id),
    ['s2', 's1'],
    '活跃优先 + updatedAt 倒序',
  );
  assert.deepEqual(
    conversation.children[1].children.map((child) => child.row.id),
    ['g1'],
    '孙代理挂在父 subagent 下面（真树，不是拍平）',
  );
  assert.equal(tree.running, 4, 's1/s2/g1/s4');
  assert.equal(tree.conversations, 2);
});

test('selectActiveTree shows a running top-level conversation without subagents', () => {
  const { selectActiveTree } = clientModule.__test;
  const state = {
    ids: ['busy'],
    byId: { busy: { id: 'busy', displayTitle: '正在跑的对话', updatedAt: 5, running: true } },
  };
  const tree = selectActiveTree(state, workspaceState, null);
  assert.equal(tree.running, 1, '顶层对话自己在跑也算活跃');
  const conversation = tree.groups[0].items[0];
  assert.equal(conversation.kind, 'conversation');
  assert.equal(conversation.active, true);
  assert.equal(conversation.children.length, 0);
});

test('selectActiveTree hangs an orphan subagent directly under the workspace', () => {
  const { selectActiveTree } = clientModule.__test;
  const state = {
    ids: ['c1', 'kid'],
    byId: {
      c1: { id: 'c1', displayTitle: '会话一', updatedAt: 10, running: false },
      kid: { id: 'kid', displayTitle: '孤儿子代理', parentId: 'gone', origin: 'subagent', updatedAt: 20, running: true },
    },
  };
  const tree = selectActiveTree(state, workspaceState, null);
  assert.equal(tree.running, 1);
  const items = tree.groups.flatMap((group) => group.items);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'subagent', '父会话不在目录里就直接挂 workspace 下');
  assert.equal(items[0].row.id, 'kid');
});

test('waitingKind reads pendingInteraction.kind from the live status map', () => {
  const { waitingKind } = clientModule.__test;
  const statuses = new Map([
    ['q', { running: false, pendingInteraction: { kind: 'question' } }],
    ['a', { running: true, pendingInteraction: { kind: 'approval' } }],
    ['p', { running: false, pendingInteraction: { kind: 'plan-review' } }],
    ['n', { running: true }],
  ]);
  assert.equal(waitingKind(statuses, 'q'), 'question');
  assert.equal(waitingKind(statuses, 'a'), 'approval');
  assert.equal(waitingKind(statuses, 'p'), 'plan-review');
  assert.equal(waitingKind(statuses, 'n'), undefined, '只是跑着、没等你，就不算待处理');
  assert.equal(waitingKind(statuses, 'missing'), undefined);
  assert.equal(waitingKind(null, 'q'), undefined);
});

test('selectActiveTree keeps a waiting session that is not running, and ranks it first', () => {
  const { selectActiveTree } = clientModule.__test;
  const state = {
    ids: ['q', 'busy'],
    byId: {
      q: { id: 'q', displayTitle: '等你回答', updatedAt: 10, running: false },
      busy: { id: 'busy', displayTitle: '在跑', updatedAt: 900, running: true },
    },
  };
  const statuses = new Map([['q', { running: false, pendingInteraction: { kind: 'question' } }]]);
  const tree = selectActiveTree(state, workspaceState, statuses);
  assert.equal(tree.waiting, 1);
  assert.equal(tree.running, 1);
  const items = tree.groups.flatMap((group) => group.items);
  const waitingNode = items.find((node) => node.row.id === 'q');
  assert.equal(waitingNode.waiting, 'question', '不在跑也要挂进树里，并带上待处理类型');
  const ranked = items.filter((node) => node.waiting || node.active);
  assert.equal(ranked[0].row.id, 'q', '等你拍板的排在最前面（比在跑的还前）');
});

test('nodeRank orders waiting > running > scheduled > idle', () => {
  const { nodeRank } = clientModule.__test;
  assert.equal(nodeRank({ waiting: 'approval', active: true }), 3);
  assert.equal(nodeRank({ active: true }), 2);
  assert.equal(nodeRank({ schedule: { count: 1, nextAt: 0 } }), 1);
  assert.equal(nodeRank({}), 0);
  assert.equal(nodeRank(null), 0);
});

test('scheduleRemote falls back to ctx.get("remote.schedule")', () => {
  const { scheduleRemote } = clientModule.__test;
  assert.equal(scheduleRemote(undefined), undefined);
  assert.equal(scheduleRemote({}), undefined);
  const direct = { catalog: () => Promise.resolve({ ok: true, value: [] }) };
  assert.equal(scheduleRemote({ remote: { schedule: direct } }), direct);
  const viaGet = { catalog: () => Promise.resolve({ ok: true, value: [] }) };
  assert.equal(
    scheduleRemote({ remote: {}, get: (name) => (name === 'remote.schedule' ? viaGet : undefined) }),
    viaGet,
    '命名空间服务还没挂成属性时用 ctx.get 兜底',
  );
  assert.equal(
    scheduleRemote({
      get: () => {
        throw new Error('no such service');
      },
    }),
    undefined,
    '服务不存在时安静返回 undefined',
  );
});

test('selectActiveTree prefers live status map over the snapshot flag', () => {
  const { selectActiveTree } = clientModule.__test;
  const idle = {
    ids: ['c', 's'],
    byId: {
      c: { id: 'c', updatedAt: 1, running: false },
      s: { id: 's', parentId: 'c', origin: 'subagent', running: false },
    },
  };
  assert.equal(selectActiveTree(idle, workspaceState, null).running, 0);
  const live = new Map([['s', { running: true }]]);
  assert.equal(selectActiveTree(idle, workspaceState, live).running, 1);
});

test('selectActiveTree tolerates missing workspace state', () => {
  const { selectActiveTree } = clientModule.__test;
  const tree = selectActiveTree(sessionState, null, null);
  assert.ok(tree.groups.every((group) => group.label === '未分组'));
});

test('selectActiveTree reports stats for diagnosis', () => {
  const { selectActiveTree } = clientModule.__test;
  const tree = selectActiveTree(sessionState, workspaceState, null);
  assert.deepEqual(tree.stats, { total: 9, subagents: 5, runningSnapshot: 4, runningLive: 4 });
});

test('duration / title helpers', () => {
  const { durationMs, formatDuration, shortTitle, baseName, workspaceLabel } = clientModule.__test;
  const pv = { subagentTiming: { settledMs: 5000, active: { since: 10000, through: 20000 } } };
  assert.equal(durationMs(pv, true, 15000), 10000, 'settled + 进行中一段');
  assert.equal(durationMs(pv, false, 15000), 15000, '已结束用 through');
  assert.equal(formatDuration(75000), '1m15s');
  assert.equal(formatDuration(400), '');
  assert.equal(shortTitle({ id: 'abc', displayTitle: '  ' }), 'abc');
  assert.equal(baseName('/Users/x/My Project'), 'My Project');
  assert.equal(workspaceLabel({ workspaceId: 'w', path: '/Users/x/Proj', title: '' }), 'Proj');
});

test('selectActiveTree lists idle sessions that carry a schedule', () => {
  const { selectActiveTree, toScheduleMap } = clientModule.__test;
  const sessions = {
    ids: ['c1'],
    byId: { c1: { id: 'c1', displayTitle: '定时跑 backlog 的会话', updatedAt: 10, running: false } },
  };
  const schedules = toScheduleMap([
    { id: 'a', status: 'active', sessionId: 'c1', scheduledAt: '2026-10-29T03:30:00.000Z' },
    { id: 'b', status: 'inactive', sessionId: 'c1', scheduledAt: '2026-10-29T01:00:00.000Z' },
  ]);
  assert.equal(schedules.size, 1);
  assert.equal(schedules.get('c1').count, 1, '只有 active 的算数');
  assert.equal(schedules.get('c1').nextAt, Date.parse('2026-10-29T03:30:00.000Z'));

  const tree = selectActiveTree(sessions, workspaceState, null, schedules);
  assert.equal(tree.running, 0);
  assert.equal(tree.scheduled, 1);
  const conversation = tree.groups[0].items[0];
  assert.equal(conversation.active, false);
  assert.ok(conversation.schedule, '节点带上定时信息');
  assert.equal(conversation.schedule.count, 1);
});

test('model chips: projection → compact label', () => {
  const { modelLabel } = clientModule.__test;
  assert.equal(modelLabel({ modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4.1-flash' }, lastUsed: null } }), 'v4.1-flash');
  assert.equal(modelLabel({ modelSelection: { next: null, lastUsed: { provider: 'deepseek', model: 'deepseek-chat' } } }), 'chat');
  assert.equal(modelLabel({ modelSelection: { lastUsed: { model: 'anthropic/claude-sonnet-4' } } }), 'claude-sonnet-4');
  assert.equal(modelLabel({}), '');
  assert.equal(modelLabel(undefined), '');
});

test('countdown / elapsed labels', () => {
  const { countdownLabel, formatElapsed } = clientModule.__test;
  const now = Date.parse('2026-10-29T00:00:00.000Z');
  assert.equal(countdownLabel(now + 8 * 60000, now), '8m');
  assert.equal(countdownLabel(now - 5000, now), 'now');
  assert.equal(countdownLabel(now + 3 * 3600000, now), '3h');
  assert.equal(countdownLabel(Infinity, now), '');
  assert.equal(formatElapsed(45), '45s');
  assert.equal(formatElapsed(720), '12m');
  assert.equal(formatElapsed(3900), '1h5m');
  assert.equal(formatElapsed(0), '');
});

test('host detectAgent ignores GUI helpers and picks real CLIs', () => {
  assert.equal(detectAgent('/usr/local/bin/node /usr/local/bin/claude --resume'), 'claude');
  assert.equal(detectAgent('/opt/homebrew/bin/codex exec "go"'), 'codex');
  assert.equal(
    detectAgent('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c x app-server'),
    'codex',
    'ChatGPT 桌面端的 Codex CLI backend 算 codex',
  );
  assert.equal(
    detectAgent('/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/1/Helpers/browser_crashpad_handler --monitor-self'),
    null,
    'Codex Framework 的助手进程不是 CLI',
  );
  assert.equal(detectAgent('/Applications/Notes.app/Contents/MacOS/Notes'), null);
  assert.equal(detectAgent('/usr/bin/ps -axo pid=,etime=,pcpu=,command='), null);
  assert.equal(argCwd('codex --cd /Users/x/my-repo exec'), '/Users/x/my-repo');
  assert.equal(argCwd('claude --cwd=/Users/x/p'), '/Users/x/p');
  assert.equal(argCwd('claude'), '');
});

test('host parseProcessTable keeps ppid and marks agents only by kind', () => {
  const table = [
    '  101  1  01:23  3.5 node /usr/local/bin/claude --resume',
    '  102  1  2-03:00:00  0.1 /opt/bin/codex exec "do it"',
    '  103  1  00:10  1.0 node /Users/x/dsh-agent-tree/index.js',
    '  104  1  00:05  0.0 /usr/bin/ps -axo pid=,ppid=,etime=,pcpu=,command=',
    '  105  1  00:30  9.9 /Applications/Notes.app/Contents/MacOS/Notes',
  ].join('\n');
  const rows = parseProcessTable(table);
  assert.equal(rows.length, 5, '全部进程行都保留（子进程要靠 ppid 挂树）');
  assert.equal(rows[0].ppid, 1);
  assert.equal(rows[0].kind, 'claude');
  assert.equal(rows[3].kind, null, 'ps 自己不算 agent');
  const roots = buildProcessRoots(rows);
  assert.equal(roots.length, 2, '只有 claude/codex 两个根');
  assert.equal(roots[0].kind, 'codex', '按已运行时长倒序');
  assert.equal(roots[0].elapsedSeconds, 2 * 86400 + 3 * 3600);
  assert.deepEqual(roots[1].children, []);
});

test('host buildProcessRoots nests helper children under the CLI', () => {
  const table = [
    '  200  40536  02-21:35:48  1.9 /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex app-server',
    '  201  200  41:10  0.0 /Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node ./server.mjs',
    '  202  200  41:10  0.0 /Users/x/.pencil/mcp/mcp-server-darwin-arm64 --agent codexCLI',
    '  203  201  10:00  0.0 /Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl',
    '  300  40536  00:30  5.0 /opt/homebrew/bin/claude --resume',
  ].join('\n');
  const roots = buildProcessRoots(parseProcessTable(table));
  assert.equal(roots.length, 2);
  const codex = roots.find((root) => root.kind === 'codex');
  assert.equal(codex.children.length, 3, 'helper 子进程挂到 codex 下面');
  assert.deepEqual(
    codex.children.map((child) => child.label).sort(),
    ['MCP', 'computer use', 'computer use'],
  );
  assert.ok(codex.children.some((child) => child.pid === 203), '孙进程（深度 3）也收进来');
  assert.deepEqual(roots.find((root) => root.kind === 'claude').children, []);
});

test('host marks desktop backends and the Claude desktop app, but not its helpers', () => {
  const appServer = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex app-server --listen stdio://';
  const appServerFlags = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c x app-server';
  const claudeApp = '/Applications/Claude.app/Contents/MacOS/Claude';
  const claudeHelper =
    '/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=utility --utility-sub-type=audio.mojom.AudioService';
  const codexRenderer =
    '/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/1/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --type=renderer';

  assert.equal(isCodexBackend(appServer), true, 'ChatGPT 桌面端的 codex app-server 是常驻后端');
  assert.equal(isCodexBackend(appServerFlags), true, '旗标夹在中间也是后端');
  assert.equal(isCodexBackend('/opt/homebrew/bin/codex exec "go"'), false, '真 CLI 不是后端');
  assert.equal(isClaudeDesktop(claudeApp), true, 'Claude 桌面版主进程');
  assert.equal(isClaudeDesktop(claudeHelper), false, 'Claude Helper 不是主进程');
  assert.equal(isClaudeDesktop(codexRenderer), false, 'Codex Framework 渲染进程不受影响');

  const rows = parseProcessTable(
    [
      `  900  1  07:46:21  0.0 ${appServer}`,
      `  901  1  04:28:59  0.0 ${claudeApp}`,
      `  902  901  04:28:59  0.0 ${claudeHelper}`,
      `  903  1  07:44:46  0.0 ${codexRenderer}`,
    ].join('\n'),
  );
  assert.equal(rows[0].backend, true);
  assert.equal(rows[0].kind, 'codex');
  assert.equal(rows[1].desktop, true, 'Claude 桌面版主进程带 desktop 标记');
  assert.equal(rows[1].kind, 'claude', '大写 Claude 也能进树');
  assert.equal(rows[2].kind, null, 'Helper 不是根');
  assert.equal(rows[3].kind, null, 'Codex 渲染进程不是根');

  const roots = buildProcessRoots(rows);
  assert.equal(roots.length, 2, 'app-server 和 Claude 主进程两个根');
  const claudeRoot = roots.find((root) => root.desktop === true);
  assert.equal(claudeRoot.pid, 901);
  assert.deepEqual(
    claudeRoot.children.map((child) => child.label),
    ['helper'],
    'Helper 作为子进程挂在 Claude 桌面版下',
  );
});

test('codexRowActivity hides idle desktop backends but keeps real CLIs dimmed', () => {
  const now = 1_000_000_000_000;
  const freshRoot = { mtime: now - 30 * 1000 };
  const staleRoot = { mtime: now - 20 * 60 * 1000 };
  const freshThread = { idleSeconds: 10 };

  assert.deepEqual(codexRowActivity(now, freshRoot, [], true), { active: true, idleSeconds: 30 }, '后端刚有活动：显示且亮');
  assert.equal(
    codexRowActivity(now, staleRoot, [], true),
    null,
    '后端 20 分钟没活动：整行不返回（活着 ≠ 有会话）',
  );
  assert.equal(codexRowActivity(now, undefined, [], true), null, '后端认领不到 rollout：不挂行');
  assert.deepEqual(
    codexRowActivity(now, staleRoot, [freshThread], true),
    { active: true, idleSeconds: 10 },
    '子线程还在动就算有活动',
  );
  assert.deepEqual(
    codexRowActivity(now, staleRoot, [], false),
    { active: false, idleSeconds: 1200 },
    '真 CLI 没有活动也显示（进程活着），只是圆点变灰',
  );
  assert.deepEqual(
    codexRowActivity(now, undefined, [], false),
    { active: false, idleSeconds: Infinity },
    'CLI 认领不到 rollout：显示但灰点',
  );
  assert.deepEqual(codexRowActivity(now, staleRoot, [{ idleSeconds: 60 }], false), {
    active: true,
    idleSeconds: 60,
  }, 'CLI 的子线程在动：亮');
});

test('host childLabel turns ps commands into readable labels', () => {
  assert.equal(childLabel('/x/Resources/cua_node/bin/node ./server.mjs'), 'computer use');
  assert.equal(childLabel('/x/cua_node/bin/node_repl'), 'computer use');
  assert.equal(childLabel('/x/codex-cli/bin/codex-code-mode-host'), 'code mode');
  assert.equal(childLabel('/x/.pencil/mcp/mcp-server-darwin-arm64 --app vscode'), 'MCP');
  assert.equal(childLabel('/Applications/ChatGPT.app/.../Codex (Renderer) --type=renderer'), 'renderer');
  assert.equal(childLabel('/usr/local/bin/rg foo'), 'rg');
});

test('client drops child-process rows: no groupProcessChildren anymore', () => {
  assert.equal(clientModule.__test.groupProcessChildren, undefined, '归组函数已移除，外部 agent 不再出子进程行');
  assert.equal(clientModule.__test.MiniInner !== undefined, true, 'MiniInner 仍可用');
});

// ------------------------------------------------------------ codex 子对话

const metaLine = (payload) => JSON.stringify({ timestamp: 't', ordinal: 0, type: 'session_meta', payload });

const rootPayload = { id: 'root-1', session_id: 'root-1', cwd: '/work/devline', originator: 'Codex Desktop', thread_source: 'thread' };
const subPayload = (id, parent, nick, path, depth = 1) => ({
  id,
  session_id: id,
  cwd: '/work/devline',
  thread_source: 'subagent',
  agent_nickname: nick,
  agent_path: path,
  source: { subagent: { thread_spawn: { parent_thread_id: parent, depth, agent_path: path, agent_nickname: nick } } },
});

test('parseRolloutMeta reads the session_meta header and leaves huge text alone', () => {
  const huge = metaLine({ ...rootPayload, base_instructions: { text: 'x'.repeat(5000) } });
  const meta = parseRolloutMeta(`${huge}\n${JSON.stringify({ type: 'event_msg' })}\n`);
  assert.equal(meta.id, 'root-1');
  assert.equal(meta.cwd, '/work/devline');
  assert.equal(meta.isSubagent, false);
  assert.equal(meta.parentId, '');
});

test('parseRolloutMeta marks subagent threads and their parent', () => {
  const meta = parseRolloutMeta(metaLine(subPayload('kid-1', 'root-1', 'Hubble', '/root/advance_review_logic')));
  assert.equal(meta.isSubagent, true);
  assert.equal(meta.parentId, 'root-1');
  assert.equal(meta.depth, 1);
  assert.equal(meta.nickname, 'Hubble');
  assert.equal(meta.agentPath, '/root/advance_review_logic');
});

test('parseRolloutMeta gives up quietly on non-JSON / non-meta headers', () => {
  assert.equal(parseRolloutMeta('not json at all\n'), null);
  assert.equal(parseRolloutMeta(JSON.stringify({ type: 'event_msg', payload: {} })), null);
  assert.equal(parseRolloutMeta(''), null);
  assert.equal(parseRolloutMeta(null), null);
});

const threadsFixture = () => {
  const now = Date.now();
  const mk = (meta, mtimeMs) => ({ ...meta, mtime: mtimeMs, path: `/tmp/${meta.id}.jsonl` });
  return {
    now,
    metas: [
      mk({ ...rootPayload }, now - 60000),
      mk(parseRolloutMeta(metaLine(subPayload('kid-1', 'root-1', 'Hubble', '/root/advance_review_logic'))), now - 13000),
      mk(parseRolloutMeta(metaLine(subPayload('kid-2', 'root-1', 'Carson', '/root/review_nextarchive_code'))), now - 900000),
      mk(parseRolloutMeta(metaLine(subPayload('grand-1', 'kid-1', 'Wegener', '/root/deep_work', 2))), now - 5000),
      mk(parseRolloutMeta(metaLine(subPayload('other', 'root-2', 'Nobody', '/root/other'))), now - 1000),
    ],
  };
};

test('codexThreadsUnder walks parent → child → grandchild of one root thread', () => {
  const { metas, now } = threadsFixture();
  const threads = codexThreadsUnder(metas, 'root-1', now);
  assert.equal(threads.length, 3, '两个直接子对话 + 一个孙对话，root-2 的不会串进来');
  assert.deepEqual(
    threads.map((thread) => thread.nickname),
    ['Hubble', 'Wegener', 'Carson'],
    '最近的排前面（Hubble 刚活动过，Carson 15 分钟前）',
  );
  assert.equal(threads[0].running, true, '2 分钟内活动过就算 running');
  assert.equal(threads[0].idleSeconds, 13);
  assert.equal(threads[1].depth, 2, '孙对话带深度，客户端按深度缩进');
  assert.equal(threads[2].running, false);
  assert.equal(codexThreadsUnder(metas, 'unknown', now).length, 0);
  assert.equal(codexThreadsUnder(null, 'root-1', now).length, 0);
});

test('codexThreadsUnder caps how much of a huge subagent fan-out it reports', () => {
  const now = Date.now();
  const metas = [parseRolloutMeta(metaLine(rootPayload))];
  for (let index = 0; index < 30; index += 1) {
    metas.push({
      ...parseRolloutMeta(metaLine(subPayload(`kid-${index}`, 'root-1', `Agent${index}`, `/root/a${index}`))),
      mtime: now - index * 1000,
    });
  }
  const threads = codexThreadsUnder(metas, 'root-1', now);
  assert.equal(threads.length, 8, '最多 8 个子对话');
  assert.equal(threads[0].nickname, 'Agent0', '按最近活动排序');
});

test('pickCodexRoot prefers the same cwd, then the newest root', () => {
  const now = Date.now();
  const metas = [
    { ...parseRolloutMeta(metaLine(rootPayload)), mtime: now - 5000 },
    { ...parseRolloutMeta(metaLine({ ...rootPayload, id: 'root-2', cwd: '/work/other' })), mtime: now - 1000 },
    { ...parseRolloutMeta(metaLine(subPayload('kid-1', 'root-1', 'Hubble', '/root/x'))), mtime: now },
  ];
  assert.equal(pickCodexRoot(metas, '/work/devline').id, 'root-1', '同 cwd 的优先');
  assert.equal(pickCodexRoot(metas, '/work/devline/sub').id, 'root-1', 'cwd 互为前缀也能对上（worktree 场景）');
  assert.equal(pickCodexRoot(metas, '/nope').id, 'root-2', '对不上 cwd 就用最新的主线程');
  assert.equal(pickCodexRoot([], '/x'), undefined);
  assert.equal(pickCodexRoot(metas.slice(2, 3), '/x'), undefined, '只有子对话时没有主线程');
});

test('pickCodexRoot prefers a desktop-originated thread when the process cwd is useless', () => {
  const now = Date.now();
  const metas = [
    { ...parseRolloutMeta(metaLine({ ...rootPayload, id: 'cli', originator: 'codex_exec' })), mtime: now - 500 },
    { ...parseRolloutMeta(metaLine({ ...rootPayload, id: 'desk', originator: 'Codex Desktop' })), mtime: now - 60000 },
  ];
  assert.equal(
    pickCodexRoot(metas, '/', { preferDesktop: true }).id,
    'desk',
    'ChatGPT.app 里的进程 cwd 是 /，靠 originator 认',
  );
  assert.equal(pickCodexRoot(metas, '/', { preferDesktop: false }).id, 'cli', '不开启就不特殊处理，回到最新');
});

test('codexHome respects CODEX_HOME', () => {
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = '/tmp/codex-home-test';
  assert.equal(codexHome(), '/tmp/codex-home-test');
  delete process.env.CODEX_HOME;
  assert.ok(codexHome().endsWith('/.codex'));
  if (before !== undefined) process.env.CODEX_HOME = before;
});

// ------------------------------------------------------- codex 会话标题 / 认领

test('userPromptOf picks the real user sentence, not codex context wrappers', () => {
  const wrap = {
    type: 'response_item',
    payload: { role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/x</cwd>' }] },
  };
  assert.equal(userPromptOf(wrap), '', '上下文包裹不算用户说的话');
  const agentsMd = { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /x' }] } };
  assert.equal(userPromptOf(agentsMd), '', 'AGENTS.md 注入也不算');
  const real = {
    type: 'response_item',
    payload: { role: 'user', content: [{ type: 'input_text', text: '请只阅读当前目录下的审阅包文件，输出 JSON' }] },
  };
  assert.equal(userPromptOf(real), '请只阅读当前目录下的审阅包文件，输出 JSON');
  assert.equal(userPromptOf({ type: 'event_msg', payload: { type: 'user_message', message: '查一下流水线' } }), '查一下流水线');
  assert.equal(userPromptOf(null), '');
  assert.equal(userPromptOf({ type: 'response_item', payload: { role: 'assistant', content: [] } }), '');
});

test('shortPrompt flattens whitespace and caps the label length', () => {
  assert.equal(shortPrompt('  多个\n空格\t和换行  '), '多个 空格 和换行');
  assert.equal(shortPrompt(''), '');
  const long = shortPrompt('一'.repeat(80), 10);
  assert.equal(long.length, 10);
  assert.ok(long.endsWith('…'));
});

test('firstUserPrompt + promptTitleOf read a real rollout file', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  const dir = await mkdtemp(joinPath(tmpdir(), 'agent-tree-title-'));
  const path = joinPath(dir, 'rollout-test.jsonl');
  const lines = [
    metaLine({ ...rootPayload, id: 'root-9' }),
    JSON.stringify({
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/x</cwd>' }] },
    }),
    JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '把 backlog 里能推进的任务推进一下' }] } }),
  ];
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
  assert.equal(await firstUserPrompt(path), '把 backlog 里能推进的任务推进一下');
  assert.equal(await promptTitleOf({ path, mtime: 1 }), '把 backlog 里能推进的任务推进一下');
  assert.equal(await promptTitleOf({ path: joinPath(dir, 'missing.jsonl'), mtime: 1 }), '');
  assert.equal(await firstUserPrompt(null), '');
});

test('pickCodexRoot can hand out distinct sessions to processes sharing one cwd', () => {
  const now = Date.now();
  const metas = [
    { ...parseRolloutMeta(metaLine({ ...rootPayload, id: 'a' })), mtime: now - 1000 },
    { ...parseRolloutMeta(metaLine({ ...rootPayload, id: 'b' })), mtime: now - 5000 },
    { ...parseRolloutMeta(metaLine({ ...rootPayload, id: 'c' })), mtime: now - 9000 },
  ];
  const claimed = new Set();
  const first = pickCodexRoot(metas, '/work/devline', { exclude: claimed });
  claimed.add(first.id);
  const second = pickCodexRoot(metas, '/work/devline', { exclude: claimed });
  claimed.add(second.id);
  const third = pickCodexRoot(metas, '/work/devline', { exclude: claimed });
  claimed.add(third.id);
  assert.deepEqual([first.id, second.id, third.id], ['a', 'b', 'c'], '同 cwd 的三个进程各认领一条会话，不会三行同名');
  assert.equal(pickCodexRoot(metas, '/work/devline', { exclude: claimed }), undefined, '认领完了就不硬塞');
});

test('scheduleMark keeps an alarm clock on loop sessions and shows the countdown', () => {
  const { scheduleMark } = clientModule.__test;
  const now = Date.UTC(2026, 9, 29, 5, 0, 0);
  const soon = scheduleMark({ count: 2, nextAt: now + 8 * 60000 }, now);
  assert.equal(soon.mark, '⏰');
  assert.equal(soon.label, '8m');
  assert.match(soon.title, /2 个定时任务/);
  assert.equal(scheduleMark({ count: 1, nextAt: now - 5000 }, now).label, 'now', '刚触发过也保留闹钟，只是显示 now');
  assert.equal(scheduleMark({ count: 1, nextAt: now - 5000 }, now).mark, '⏰');
  assert.equal(scheduleMark({ count: 1, nextAt: Number.POSITIVE_INFINITY }, now).label, '', '没有下次时间就不显示倒计时数字');
  assert.equal(scheduleMark(undefined, now), null);
  assert.equal(scheduleMark(null, now), null);
});

test('buildInstances 把其它 dsh 实例的端口和会话拼成可渲染节点', () => {
  const { buildInstances } = clientModule.__test;
  const now = Date.UTC(2026, 9, 29, 9, 30, 0);
  const sessions = {
    byId: {
      a1: { id: 'a1', displayTitle: '另一个端口跑着的会话', updatedAt: now - 3 * 60000 },
      a2: { id: 'a2', displayTitle: '空闲但挂着', updatedAt: now - 3600000 },
    },
  };
  const statuses = new Map([['a2', { running: false, pendingInteraction: { kind: 'approval' } }]]);
  sessions.byId.b1 = { id: 'b1', displayTitle: '子代理一', parentId: 'a1', updatedAt: now - 60000 };
  sessions.byId.b2 = { id: 'b2', displayTitle: '子代理二', parentId: 'a1', updatedAt: now - 120000 };
  sessions.byId.b3 = { id: 'b3', displayTitle: '别人的子代理', parentId: 'zzz', updatedAt: now };
  const views = buildInstances(
    [{ pid: 4242, ports: [3083, 3082], sessionIds: ['a1', 'a2', 'ghost'] }],
    sessions,
    statuses,
    now,
  );
  assert.equal(views.length, 1);
  const view = views[0];
  assert.equal(view.label, 'dsh :3083');
  assert.equal(view.url, 'http://127.0.0.1:3083/');
  assert.equal(view.count, 2, '认不出的 session id 不进 count');
  assert.equal(view.unknown, 1);
  assert.equal(view.waiting, true);
  assert.equal(view.rows[0].id, 'a1', '按最近更新排序');
  assert.equal(view.rows[0].updatedLabel, '3m');
  assert.equal(view.rows[0].subagents, 2, '数 parentId 指向该会话的子会话');
  assert.deepEqual(view.rows[0].children.map((child) => child.id), ['b1', 'b2']);
  assert.equal(view.rows[1].waiting, 'approval');
  assert.equal(view.subagents, 2, '实例总 subagent 数');
  assert.equal(view.rows[1].subagents, 0);

  assert.deepEqual(buildInstances([], sessions, statuses, now), []);
  assert.deepEqual(buildInstances(null, null, null, now), []);
  const noPort = buildInstances([{ pid: 9, ports: [], sessionIds: [] }], sessions, statuses, now);
  assert.deepEqual(noPort, [], '没有端口也没有会话的实例不占行');
});

test('buildInstances 只列别的端口里还在干活的会话（旧的整条不显示）', () => {
  const { buildInstances } = clientModule.__test;
  const now = Date.UTC(2026, 9, 29, 9, 30, 0);
  const sessions = {
    byId: {
      live: { id: 'live', displayTitle: '刚更新过', updatedAt: now - 40 * 1000 },
      stale: { id: 'stale', displayTitle: '几小时前', updatedAt: now - 6 * 3600 * 1000 },
      staleChild: { id: 'staleChild', displayTitle: '收工的子代理', parentId: 'live', updatedAt: now - 5 * 3600 * 1000 },
      liveChild: { id: 'liveChild', displayTitle: '在跑的子代理', parentId: 'live', updatedAt: now - 20 * 1000 },
    },
  };

  const views = buildInstances(
    [{ pid: 4242, ports: [3084], sessionIds: ['live', 'stale'] }],
    sessions,
    null,
    now,
  );
  assert.equal(views.length, 1);
  assert.equal(views[0].count, 1, '6 小时前的会话不显示');
  assert.deepEqual(views[0].rows.map((row) => row.id), ['live']);
  assert.equal(views[0].rows[0].subagents, 1, '子代理也只数还在跑的');
  assert.deepEqual(views[0].rows[0].children.map((child) => child.id), ['liveChild']);
  assert.equal(views[0].subagents, 1);

  const allStale = buildInstances(
    [{ pid: 4243, ports: [3085], sessionIds: ['stale'] }],
    sessions,
    null,
    now,
  );
  assert.deepEqual(allStale, [], '没有在干活的会话时整条实例节点收掉');
});

test('buildInstances 用实时状态优先于「最近活动」的猜测', () => {
  const { buildInstances } = clientModule.__test;
  const now = Date.UTC(2026, 9, 29, 9, 30, 0);
  const sessions = {
    byId: {
      running: { id: 'running', displayTitle: '状态里在跑但更新时间旧', updatedAt: now - 2 * 3600 * 1000 },
      idle: { id: 'idle', displayTitle: '刚更新但状态说空闲', updatedAt: now - 5 * 1000 },
      waiting: { id: 'waiting', displayTitle: '等你批准', updatedAt: now - 3 * 3600 * 1000 },
    },
  };
  const statuses = new Map([
    ['running', { running: true }],
    ['idle', { running: false }],
    ['waiting', { running: false, pendingInteraction: { kind: 'approval' } }],
  ]);
  const views = buildInstances(
    [{ pid: 4244, ports: [3086], sessionIds: ['running', 'idle', 'waiting'] }],
    sessions,
    statuses,
    now,
  );
  assert.equal(views.length, 1);
  assert.deepEqual(
    views[0].rows.map((row) => row.id).sort(),
    ['running', 'waiting'],
    '状态里在跑 / 等你拍板的都保留，状态说空闲的滤掉',
  );
  assert.equal(views[0].waiting, true);
});

test('皮肤：内置六套 + DIY 注册，非法 id / 变量被挡掉', () => {
  const { getSkins, sanitizeSkin, SKINS } = clientModule.__test;
  const ids = SKINS.map((skin) => skin.id);
  assert.deepEqual(ids, ['default', 'sakura', 'whale', 'whale-girl', 'bamboo', 'orchid']);
  assert.equal(new Set(ids).size, ids.length, 'id 唯一');

  assert.equal(sanitizeSkin(null), null);
  assert.equal(sanitizeSkin({ id: 'bad id' }), null);
  assert.equal(sanitizeSkin({ id: 'UPPER', light: {} }).id, 'upper', 'id 统一小写');

  const mine = sanitizeSkin({
    id: 'mine',
    name: '我的主题',
    desc: '手搓',
    icon: 'whale',
    light: {
      '--dat-surface': '#fff',
      '--dat-title': 'red; } body { display:none', // 试图闭合声明
      '--unknown-var': '#000',
    },
    dark: { '--dat-surface': '#111' },
  });
  assert.equal(mine.light['--dat-surface'], '#fff');
  assert.equal(mine.light['--dat-title'], undefined, '带 ;{} 的值直接丢掉');
  assert.equal(mine.light['--unknown-var'], undefined, '不认识变量不收');

  window.__DSH_AGENT_TREE_SKINS__ = [
    { id: 'mine', name: '我的主题' },
    { id: 'sakura', name: '假樱花' },
  ];
  const skins = getSkins();
  assert.equal(skins.filter((skin) => skin.id === 'sakura').length, 1, 'DIY 不能顶掉内置皮肤');
  assert.ok(skins.some((skin) => skin.id === 'mine'));
  window.__DSH_AGENT_TREE_SKINS__ = undefined;
  assert.ok(!getSkins().some((skin) => skin.id === 'mine'), '卸掉注册就没了');
});

test('皮肤：CSS 只给有变量的皮肤出规则，亮/暗各一组，未知 id 回落到默认', () => {
  const { skinCss, getSkins, resolveSkin, readSkinId, saveSkinId } = clientModule.__test;
  const skins = getSkins();
  const css = skinCss(skins);
  assert.ok(css.includes('.dsh-agent-tree-root[data-skin="sakura"]{'));
  assert.ok(css.includes('body[data-ds-dark-theme] .dsh-agent-tree-root[data-skin="sakura"]{'));
  assert.ok(!css.includes('data-skin="default"]{'), '默认皮肤没有变量，不该出规则');
  assert.ok(css.includes('--dat-surface:#fffafc'), '樱花的表面色进 CSS');

  assert.equal(resolveSkin(skins, 'whale').id, 'whale');
  assert.equal(resolveSkin(skins, 'nope').id, 'default', '未知 id 回落到第一套');

  saveSkinId('whale');
  assert.equal(readSkinId(), 'whale');
  saveSkinId('default');
  assert.equal(readSkinId(), 'default');
});

test('版本比较：数字按数值比，正式版大于预发布', () => {
  const { parseVersion, compareVersions, isNewerVersion } = clientModule.__test;
  assert.deepEqual(parseVersion('v0.1.3'), { core: [0, 1, 3], pre: '' });
  assert.deepEqual(parseVersion('0.2.0-rc.1+build.7'), { core: [0, 2, 0], pre: 'rc.1' });
  assert.equal(parseVersion('0.1'), null);
  assert.equal(parseVersion(null), null);
  assert.ok(compareVersions('0.1.10', '0.1.9') > 0, '按数值比，不是按字符串');
  assert.ok(compareVersions('0.2.0', '0.1.99') > 0);
  assert.equal(compareVersions('0.1.2', 'v0.1.2'), 0);
  assert.ok(compareVersions('0.2.0', '0.2.0-rc.1') > 0, '正式版 > 预发布');
  assert.ok(compareVersions('0.2.0-rc.2', '0.2.0-rc.10') < 0, 'rc.2 < rc.10');
  assert.equal(compareVersions('nope', '0.1.2'), 0, '坏版本按一样新处理，不误报有更新');
  assert.equal(isNewerVersion('0.1.3', '0.1.2'), true);
  assert.equal(isNewerVersion('0.1.2', '0.1.2'), false);
  assert.equal(isNewerVersion('0.1.1', '0.1.2'), false);
});

test('检查更新：缓存坏数据不炸，按钮提示跟着状态走', () => {
  const { readUpdateCache, saveUpdateCache, checkedAgoLabel, updateButtonTitle, PLUGIN_VERSION } =
    clientModule.__test;
  saveUpdateCache({ latest: '0.2.0', at: 1000 });
  assert.deepEqual(readUpdateCache(), { latest: '0.2.0', at: 1000 });
  window.localStorage.setItem('dsh-agent-tree:update', 'not json');
  assert.equal(readUpdateCache(), null);
  window.localStorage.setItem('dsh-agent-tree:update', JSON.stringify({ latest: 'oops' }));
  assert.equal(readUpdateCache(), null);

  assert.equal(checkedAgoLabel(0, Date.now()), '');
  assert.equal(checkedAgoLabel(1000, 2000), '刚刚');
  const base = 1_000_000;
  assert.equal(checkedAgoLabel(base, base + 3 * 60 * 1000), '3 分钟前');
  assert.equal(checkedAgoLabel(base, base + 2 * 3600 * 1000), '2 小时前');
  assert.equal(checkedAgoLabel(base, base + 3 * 24 * 3600 * 1000), '3 天前');

  assert.equal(updateButtonTitle({ phase: 'idle', latest: '' }, false), '检查更新');
  assert.equal(updateButtonTitle({ phase: 'checking', latest: '' }, false), '正在检查更新…');
  assert.ok(updateButtonTitle({ phase: 'outdated', latest: '0.2.0' }, true).includes('0.2.0'));
  assert.ok(updateButtonTitle({ phase: 'latest', latest: PLUGIN_VERSION }, false).includes('已是最新'));
  assert.ok(updateButtonTitle({ phase: 'error', latest: '' }, false).includes('失败'));
});

test('parseLsofSessions 抓的是带 session- 前缀的会话 id（和客户端会话表同一套 key）', () => {

  const text = [
    'p4242',
    'fcwd',
    'n/Users/x/.dsh/sessions/--proj--/session-0d929fec-57e1-490c-85e5-683af9b2fcb7/session.v4.jsonl.zstd',
    'n/Users/x/.dsh/sessions/--proj--/session-0d929fec-57e1-490c-85e5-683af9b2fcb7/session.lock',
    'n/Users/x/.dsh/sessions/--proj--/session-26a1e3d4-890d-4472-9cc8-523b1d485949/session.lock',
    'n/Users/x/.dsh/sessions/--proj--/not-a-session/file',
    'n/usr/lib/libSystem.B.dylib',
  ].join('\n');
  assert.deepEqual(parseLsofSessions(text), [
    'session-0d929fec-57e1-490c-85e5-683af9b2fcb7',
    'session-26a1e3d4-890d-4472-9cc8-523b1d485949',
  ]);
  assert.deepEqual(parseLsofSessions(''), []);
  assert.deepEqual(parseLsofSessions(null), []);
});

// ---------------------------------------------------------------- 桌面浮窗桥
//
// 原生壳没有浏览器 cookie，所以走「描述文件里的 token」；浏览器发布走 DSH 连接鉴权。
// 这里把三条接口背后的纯逻辑钉住：描述文件、快照校验、心跳、点击队列、body 上限。

test('dock descriptor：每个端口一个 0600 文件，只有 origin / port / token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-agent-tree-dock-'));
  try {
    const path = dockDescriptorPath(4321, dir);
    assert.equal(path, join(dir, 'agent-tree-dock-4321.json'));
    const written = await publishDockDescriptor({
      origin: 'http://127.0.0.1:4321',
      port: 4321,
      profile: 'web',
      pid: 4242,
      home: dir,
      token: 'a'.repeat(48),
    });
    assert.equal(written, path);
    assert.equal((await stat(path)).mode & 0o777, 0o600, 'token 文件不能给同机其它用户读');
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(
      { origin: parsed.origin, port: parsed.port, profile: parsed.profile, pid: parsed.pid, token: parsed.token },
      { origin: 'http://127.0.0.1:4321', port: 4321, profile: 'web', pid: 4242, token: 'a'.repeat(48) },
    );
    await assert.rejects(() => publishDockDescriptor({ origin: 'x', port: 0, home: dir }), /port/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dock state：只收 v1 + tree，unchanged 必须已有上一帧', () => {
  resetDockBridge();
  assert.equal(acceptDockState({ v: 1, tree: { groups: [] } }, 1000), true);
  assert.equal(acceptDockState({ v: 2, tree: {} }, 1000), false);
  assert.equal(acceptDockState({ v: 1, tree: [] }, 1000), false);
  assert.equal(acceptDockState({ v: 1 }, 1000), false);
  assert.equal(acceptDockState(null, 1000), false);
  assert.equal(acceptDockState({ v: 1, unchanged: true }, 5000), true, '心跳帧保留上一份快照');
  const snap = dockSnapshot(5000);
  assert.equal(snap.hasState, true);
  assert.equal(snap.stateAt, 5000);
  resetDockBridge();
  assert.equal(acceptDockState({ v: 1, unchanged: true }, 6000), false, '没有上一帧时不能假装有');
});

test('dock heartbeat：原生壳拉过之后 15 秒内算在线', () => {
  resetDockBridge();
  assert.equal(dockOnline(1000), false);
  noteDockSeen(1000);
  assert.equal(dockOnline(1000), true);
  assert.equal(dockOnline(1000 + 14_999), true);
  assert.equal(dockOnline(1000 + 15_000), false, '超过窗口就当壳关掉了');
  resetDockBridge();
});

test('dock actions：只收 open + 合法 id，取走即清空，最多攒 8 条', () => {
  resetDockBridge();
  assert.equal(queueDockAction({ action: 'open', id: 'session-a' }), true);
  assert.equal(queueDockAction({ action: 'open', id: '   ' }), false);
  assert.equal(queueDockAction({ action: 'open', id: 'x'.repeat(201) }), false);
  assert.equal(queueDockAction({ action: 'quit', id: 'session-a' }), false);
  assert.equal(queueDockAction(null), false);
  for (let index = 0; index < 12; index += 1) queueDockAction({ action: 'open', id: `session-${index}` });
  const drained = takeDockActions();
  assert.equal(drained.length, 8, '队列有上限，丢掉最旧的');
  assert.deepEqual(
    drained.map((item) => item.id),
    ['session-4', 'session-5', 'session-6', 'session-7', 'session-8', 'session-9', 'session-10', 'session-11'],
  );
  assert.equal(takeDockActions().length, 0, '取走即清空：一次点击只执行一次');
});

test('dock token：48 位随机串，长度不等直接拒，相等才放行', () => {
  assert.equal(dockTokenLength(), 48);
  assert.equal(dockTokenMatches('a'.repeat(48), 'a'.repeat(48)), true);
  assert.equal(dockTokenMatches('a'.repeat(48), 'b'.repeat(48)), false);
  assert.equal(dockTokenMatches('a'.repeat(47), 'a'.repeat(48)), false);
  assert.equal(dockTokenMatches(undefined, 'a'.repeat(48)), false);
  assert.equal(dockTokenMatches(['a'.repeat(48)], 'a'.repeat(48)), true, 'Node 会把重复 header 给成数组');
});

test('dock body：超过上限立刻 413 语义（E_TOO_LARGE），合法 JSON 正常解析', async () => {
  assert.deepEqual(await readJsonBody(Readable.from([Buffer.from('{"v":1}')]), 1024), { v: 1 });
  assert.deepEqual(await readJsonBody(Readable.from([]), 1024), {});
  await assert.rejects(
    () => readJsonBody(Readable.from([Buffer.alloc(2048, 97)]), 1024),
    (error) => error.code === 'E_TOO_LARGE',
  );
  await assert.rejects(() => readJsonBody(Readable.from([Buffer.from('{oops')]), 1024), SyntaxError);
});

test('dockPayload：只发布卡片会读的字段，会话/状态按需裁剪', () => {
  const { selectActiveTree, dockPayload } = clientModule.__test;
  const sessions = {
    ids: ['c1', 's1', 'i1', 'i2', 'unrelated'],
    byId: {
      c1: {
        id: 'c1',
        displayTitle: '会话一',
        updatedAt: 900,
        running: true,
        projectionValues: { modelSelection: { next: { model: 'deepseek-v4.1-pro' } }, messages: ['很长的对话内容'] },
      },
      s1: { id: 's1', displayTitle: '子代理', parentId: 'c1', origin: 'subagent', updatedAt: 800, running: true },
      // 下面两条是「本机其它实例」要用的会话（实例只给 id，标题要从会话表拿）
      i1: { id: 'i1', displayTitle: '别的端口会话', updatedAt: 700, running: true },
      i2: { id: 'i2', displayTitle: '别的端口子代理', parentId: 'i1', origin: 'subagent', updatedAt: 600, running: true },
      unrelated: { id: 'unrelated', displayTitle: '不该出现在快照里', updatedAt: 100, running: false },
    },
  };
  const workspaces = { items: [{ workspaceId: 'w1', title: 'proj', path: '/x/proj', sessionIds: ['c1', 's1'] }] };
  const statuses = new Map([
    ['c1', { running: true, pendingInteraction: { kind: 'approval', question: '要不要发布？' } }],
    ['s1', { running: true }],
    ['i1', { running: true }],
  ]);
  const tree = selectActiveTree(sessions, workspaces, statuses, null);
  const payload = dockPayload({
    tree,
    processes: [{ pid: 1, kind: 'codex', label: 'proj', elapsedSeconds: 12 }],
    instances: [{ pid: 9, ports: [3083], sessionIds: ['i1'] }],
    sessions,
    statuses,
    mode: 'live',
  });

  assert.equal(payload.v, 1);
  assert.equal(payload.mode, 'live');
  assert.deepEqual(payload.tree.groups[0].items[0].row.projectionValues.messages, undefined, '对话内容不发给桌面壳');
  assert.equal(payload.tree.groups[0].items[0].row.projectionValues.modelSelection.next.model, 'deepseek-v4.1-pro');
  assert.deepEqual(
    payload.sessions.ids.sort(),
    ['i1', 'i2'],
    '只带本机其它实例的会话（含直接子会话），页内树不用重复带',
  );
  assert.equal(payload.sessions.byId.unrelated, undefined);
  assert.deepEqual(
    payload.statuses.map(([id]) => id).sort(),
    ['c1', 'i1', 's1'].sort(),
    '不在树 / 实例里的状态不发',
  );
  const c1 = payload.statuses.find(([id]) => id === 'c1')[1];
  assert.deepEqual(c1.pendingInteraction, { kind: 'approval' }, '待办只留 kind，不留问题正文');
  assert.equal(payload.theme, 'light');
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload, '必须能 JSON 序列化（原生壳只吃 JSON）');
});

test('dockPayload：没有树时返回 null，桌面壳不发布自己', () => {
  const { dockPayload, dockPublisherDisabled } = clientModule.__test;
  assert.equal(dockPayload({ tree: null }), null);
  assert.equal(dockPublisherDisabled(), false, 'Node 默认没有 window.location，按页内处理');
  globalThis.window.__DSH_AGENT_TREE_DOCK__ = true;
  assert.equal(dockPublisherDisabled(), true, '桌面壳自己不要再发布');
  delete globalThis.window.__DSH_AGENT_TREE_DOCK__;
});

test('宿主 apply 注册的三条路由：鉴权 / 方法 / 壳握手全按约定', async () => {
  const { apply } = await import('../index.js');
  const routes = new Map();
  const disposers = [];
  const makeCtx = (rejection) => ({
    effect(fn) {
      disposers.push(fn() || (() => {}));
    },
    get(name) {
      if (name === 'connection' && rejection !== undefined) {
        return { requestRejection: () => rejection };
      }
      return undefined;
    },
    webServer: {
      // listen 之前 port 是 undefined（真 webServer 会抛）；让描述文件探测立刻放弃
      get port() {
        throw new Error('not listening');
      },
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
  });
  apply(makeCtx(undefined));
  assert.deepEqual(
    [...routes.keys()].sort(),
    [
      '/local/dsh-agent-tree/dock/action',
      '/local/dsh-agent-tree/dock/state',
      '/local/dsh-agent-tree/processes',
    ].sort(),
  );

  const resOf = () => {
    const res = {
      statusCode: 0,
      headers: {},
      body: '',
      setHeader(name, value) {
        res.headers[name] = value;
      },
      end(text) {
        res.body = text ?? '';
      },
    };
    return res;
  };
  const jsonOf = (res) => JSON.parse(res.body);
  const bodyReq = (body, headers = {}) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    req.headers = headers;
    return req;
  };

  // --- state GET：不带 token → 401；带 token → 200 + 最新快照
  let res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/state')({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 401);

  res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/state')(
    { method: 'GET', headers: { 'x-agent-tree-dock-token': dockTokenValue() } },
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(jsonOf(res).ok, true);
  assert.equal(jsonOf(res).state, null, '浏览器还没发布过 → state 为 null');

  // --- state POST：浏览器发布一帧，响应里带回 dock 在线与否 + 待执行动作
  resetDockBridge();
  const publish = { v: 1, tree: { running: 0, waiting: 0, scheduled: 0, stats: {}, groups: [] } };
  res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/state')(bodyReq(publish), res);
  assert.equal(res.statusCode, 200);
  assert.equal(jsonOf(res).ok, true);
  assert.deepEqual(jsonOf(res).actions, []);

  // --- action POST：壳点行 → 排队 → 下一次发布响应里取走
  res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/action')({ method: 'POST', headers: {} }, res);
  assert.equal(res.statusCode, 401, '壳动作也要 token');
  res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/action')(
    bodyReq({ action: 'open', id: 'session-x' }, { 'x-agent-tree-dock-token': dockTokenValue() }),
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(jsonOf(res).pending, 1);

  res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/state')(bodyReq(publish), res);
  assert.deepEqual(
    jsonOf(res).actions.map(({ action, id }) => ({ action, id })),
    [{ action: 'open', id: 'session-x' }],
    '动作随发布响应带回浏览器（带 at 时间戳）',
  );
  assert.deepEqual(takeDockActions(), [], '取走即清空');

  // --- 方法限制
  res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/state')({ method: 'DELETE', headers: {} }, res);
  assert.equal(res.statusCode, 405);

  // --- DSH 连接栅栏在场时：壳凭 token 豁免 401；不带 token 的请求照旧被拦
  const fenced = new Map();
  apply(makeCtx(401));
  res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/state')(
    { method: 'GET', headers: { 'x-agent-tree-dock-token': dockTokenValue() } },
    res,
  );
  assert.equal(res.statusCode, 200, '壳没有 cookie，带 token 就该过（DSH 栅栏的 401 被豁免）');
  res = resOf();
  await routes.get('/local/dsh-agent-tree/dock/state')({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 401, '没 cookie 也没 token → 栅栏 401');
  const fencedPublish = resOf();
  await routes.get('/local/dsh-agent-tree/dock/state')(bodyReq(publish), fencedPublish);
  assert.equal(fencedPublish.statusCode, 401, '浏览器发布必须带 DSH 凭证，token 不顶替 cookie');

  for (const dispose of disposers) dispose();
});

// ---------------------------------------------------------------- 多语言（i18n）

test('i18n：中英字典 key 一一对应，占位符一致，英文里没有残留中文', () => {
  const { I18N, LOCALE_NS } = clientModule.__test;
  assert.equal(LOCALE_NS, 'dsh-agent-tree', 'locale 命名空间跟着包名走');
  const zhKeys = Object.keys(I18N.zh).sort();
  const enKeys = Object.keys(I18N.en).sort();
  assert.deepEqual(zhKeys, enKeys, '中英字典的 key 必须完全对齐（缺一句就是英文里露中文）');
  const placeholders = (text) => (String(text).match(/\{(\w+)\}/g) || []).sort().join(',');
  for (const key of enKeys) {
    assert.equal(placeholders(I18N.zh[key]), placeholders(I18N.en[key]), `占位符不一致：${key}`);
  }
  const han = /[\u3400-\u9fff]/;
  for (const [key, value] of Object.entries(I18N.en)) {
    assert.equal(typeof value, 'string');
    assert.ok(value.length > 0, `英文文案不能为空：${key}`);
    assert.doesNotMatch(value, han, `英文文案里不能有中文：${key}`);
  }
  for (const [key, value] of Object.entries(I18N.zh)) {
    assert.ok(value.length > 0, `中文文案不能为空：${key}`);
  }
  // 产品名 / CLI 名不翻译；time.* / tree.* 是嵌在行里的小片段（"just now"、"subagent"），保持小写。
  for (const key of enKeys) {
    if (/^skin\.|^proc\.|^time\.|^tree\./.test(key) || I18N.en[key].startsWith('npm ')) continue;
    assert.match(I18N.en[key], /^[A-Z0-9+{]/, `英文文案首字母要大写：${key}`);
  }
});

test('i18n：没有 locale 服务时按窗口语言选字典，切到英文后所有文案跟着变', () => {
  const { detectLocaleId, t, tn, setActiveLocale, checkedAgoLabel, updateButtonTitle, workspaceLabel, getSkins, scheduleMark } =
    clientModule.__test;
  assert.equal(detectLocaleId(), 'zh', 'Node 单测的假 window 没有 navigator → 保持原来的中文');

  setActiveLocale('en');
  try {
    assert.equal(t('headline.waiting', { count: 2 }), '2 waiting');
    assert.equal(
      t('stats.line', { total: 8, subagents: 4, running: 6, mode: 'live' }),
      'Sessions 8 · Subagents 4 · Running 6 (live)',
    );
    assert.equal(checkedAgoLabel(1000, 2000), 'just now');
    assert.equal(checkedAgoLabel(1_000_000, 1_000_000 + 3 * 60 * 1000), '3 min ago');
    assert.equal(workspaceLabel(null), 'Ungrouped');
    assert.equal(tn('workspace.count', 1), '1 workspace', '英文单数不能写成 1 workspaces');
    assert.equal(tn('workspace.count', 3), '3 workspaces');
    assert.equal(tn('pill.scheduledTitle', 1), '1 scheduled task pending');
    assert.equal(
      tn('schedule.titleNext', 1, { time: '18:00' }),
      '1 scheduled task, next 18:00',
      '单数也要带上插值参数',
    );
    assert.equal(updateButtonTitle({ phase: 'idle', latest: '' }, false), 'Check for updates');
    assert.match(updateButtonTitle({ phase: 'latest', latest: '0.1.7' }, false), /^Up to date v0\.1\.7/);
    const title = scheduleMark({ count: 2, nextAt: Date.now() + 5 * 60 * 1000 }, Date.now()).title;
    assert.match(title, /^2 scheduled tasks, next /);
    const skins = getSkins();
    assert.equal(skins[0].name, 'Default');
    assert.equal(skins[0].desc, 'Follows the DSH theme');
    const han = /[\u3400-\u9fff]/;
    assert.doesNotMatch(
      skins.map((skin) => `${skin.name}${skin.desc}`).join(''),
      han,
      '内置皮肤名/说明也要有英文',
    );
  } finally {
    setActiveLocale('zh');
  }
  assert.equal(t('headline.waiting', { count: 2 }), '2 待处理');
  assert.equal(workspaceLabel(null), '未分组');
  assert.equal(checkedAgoLabel(1000, 2000), '刚刚');
});

test('i18n：英文卡片渲染出来标题、胶囊 aria、行文案都是英文', () => {
  const { MiniInner, setActiveLocale } = clientModule.__test;
  const collect = (node, out = []) => {
    if (node === null || node === undefined) return out;
    if (typeof node === 'string' || typeof node === 'number') {
      out.push(String(node));
      return out;
    }
    if (Array.isArray(node)) {
      for (const child of node) collect(child, out);
      return out;
    }
    if (typeof node === 'object') {
      const props = node.props || {};
      for (const [key, value] of Object.entries(props)) {
        if (key === 'title' || key === 'aria-label' || key === 'aria-description') collect(value, out);
      }
      collect(node.children, out);
    }
    return out;
  };
  const tree = {
    running: 2,
    waiting: 1,
    scheduled: 1,
    stats: { total: 5, subagents: 2, runningLive: 2 },
    groups: [{ id: 'w1', label: 'proj-alpha', items: [] }],
  };
  setActiveLocale('en');
  try {
    const card = MiniInner({
      tree,
      onOpen() {},
      mode: 'live',
      processes: [],
      instances: [],
      sessions: { ids: [], byId: {} },
      statuses: new Map(),
    });
    const text = collect(card).join('\n');
    assert.match(text, /1 waiting/);
    assert.match(text, /Hold to drag/);
    assert.match(text, /Switch skin/);
    assert.match(text, /Collapse to pill/);
    assert.match(text, /This DSH instance/);
    assert.doesNotMatch(text, /[\u3400-\u9fff]/);
  } finally {
    setActiveLocale('zh');
  }
});

test('i18n：有客户端 locale 服务时注册字典、跟随服务语言、卸载时摘掉', () => {
  const { t, setActiveLocale } = clientModule.__test;
  setActiveLocale('zh');
  const calls = [];
  const dicts = {};
  const listeners = new Set();
  const effects = [];
  let active = 'en';
  const service = {
    register(ns, entries) {
      calls.push(['register', ns, Object.keys(entries).sort()]);
      for (const [locale, dict] of Object.entries(entries)) dicts[locale] = dict;
      return () => calls.push(['unregister', ns]);
    },
    bind(ns) {
      calls.push(['bind', ns]);
      return (key, params) => {
        const text = (dicts[active] || {})[key] ?? key;
        if (!params) return text;
        return text.replace(/\{(\w+)\}/g, (match, name) =>
          Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
        );
      };
    },
    getLocale() {
      return { active, locales: [], revision: 0 };
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const ctx = {
    ...fakeCtx,
    get: (name) => (name === 'locale' ? service : undefined),
    effect: (fn) => {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
  };

  clientModule.apply(ctx);
  assert.deepEqual(
    calls.find(([kind]) => kind === 'register'),
    ['register', 'dsh-agent-tree', ['en', 'zh']],
    '把中英字典整包注册进 dsh-agent-tree 命名空间',
  );
  assert.deepEqual(calls.find(([kind]) => kind === 'bind'), ['bind', 'dsh-agent-tree']);
  assert.equal(t('headline.waiting', { count: 2 }), '2 waiting', '服务语言是英文时走服务字典');

  active = 'zh';
  for (const listener of listeners) listener();
  assert.equal(t('headline.waiting', { count: 2 }), '2 待处理', '服务切到中文后立即跟着变');

  for (const dispose of effects) if (typeof dispose === 'function') dispose();
  assert.equal(t('headline.waiting', { count: 2 }), '2 待处理', '卸载后回退到插件自己的字典');
  setActiveLocale('zh');
});

// ------------------------------------------------------------ 展示位置（dock / foot）

test('placement：默认浮动卡；切到 foot 注册主区页面 + 侧栏底部入口', () => {
  const {
    PLACEMENT_KEY,
    PLACEMENT_DOCK,
    PLACEMENT_FOOT,
    FOOT_ENTRY_ID,
    readPlacementMode,
    setPlacementMode,
    placementMode,
    setPageOpen,
    isPageOpen,
  } = clientModule.__test;
  assert.equal(FOOT_ENTRY_ID, 'agent-tree');

  setPlacementMode(PLACEMENT_DOCK);
  assert.equal(placementMode(), 'dock');
  assert.equal(readPlacementMode(), 'dock');
  assert.equal(isPageOpen(), false);
  registrations = [];
  clientModule.apply(fakeCtx);
  assert.deepEqual(registrations, ['inject:shell.overlay', 'register:shell.overlay:dsh-agent-tree.mini']);

  setPlacementMode(PLACEMENT_FOOT);
  assert.equal(placementMode(), 'foot');
  assert.equal(window.localStorage.getItem(PLACEMENT_KEY), 'foot', '选择要持久化');
  assert.equal(isPageOpen(), false, '切到 foot 不自动开页');
  registrations = [];
  clientModule.apply(fakeCtx);
  assert.deepEqual(registrations, [
    'inject:shell.overlay',
    'register:shell.overlay:dsh-agent-tree.mini',
    'inject:main',
    'register:main:agent-tree',
    'inject:sidebar.footer.action',
    'register:sidebar.footer.action:agent-tree',
  ]);

  setPageOpen(true);
  assert.equal(isPageOpen(), true);
  setPlacementMode(PLACEMENT_DOCK);
  assert.equal(isPageOpen(), false, '换回 dock 会关掉页面');
  assert.equal(readPlacementMode(), 'dock');
});

test('foot 入口：侧栏底部那行带计数徽标和完整 tooltip，点一下打开页面', () => {
  clientModule.apply(fakeCtx);
  const { AgentTreeFooterEntry, isPageOpen, setPageOpen, setPlacementMode, PLACEMENT_FOOT, PLACEMENT_DOCK } =
    clientModule.__test;
  setPlacementMode(PLACEMENT_FOOT);
  setPageOpen(false);
  const sessions = {
    ids: ['busy', 'waiting'],
    byId: {
      busy: { id: 'busy', displayTitle: 'busy', updatedAt: 10, running: true },
      waiting: { id: 'waiting', displayTitle: 'waiting', updatedAt: 5 },
    },
  };
  const statuses = new Map([
    ['busy', { running: true }],
    ['waiting', { running: false, pendingInteraction: { kind: 'question' } }],
  ]);
  const findAll = (node, out = []) => {
    if (node === null || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const child of node) findAll(child, out);
      return out;
    }
    out.push(node);
    for (const child of node.children || []) findAll(child, out);
    return out;
  };
  const props = {
    wide: true,
    useSessions: (select) => select(sessions),
    useSessionStatus: (select) => select(statuses),
  };
  try {
    const nodes = findAll(AgentTreeFooterEntry(props));
    const badge = nodes.find((node) => String(node.props.className || '').includes('dsh-agent-tree-foot-badge'));
    assert.ok(badge, 'foot 入口要带状态徽标');
    assert.ok(badge.props.className.includes('is-wait'), '有会话待答时显示琥珀色待处理');
    assert.deepEqual(badge.children, ['1']);
    assert.ok(
      nodes.some((node) => node.props.className === 'dsh-agent-tree-foot-label' && node.children[0] === 'Agent Tree'),
      '宽侧栏里显示 Agent Tree 文案',
    );
    const root = nodes.find((node) => node.props && typeof node.props.title === 'string' && node.props.title.startsWith('Agent Tree'));
    assert.match(root.props.title, /1 待处理/);
    assert.match(root.props.title, /1 在跑/);
    root.props.onClick();
    assert.equal(isPageOpen(), true, '点一下打开页面');
  } finally {
    setPlacementMode(PLACEMENT_DOCK);
  }
});

test('foot 页面：主区整页（region、全宽、无遮罩），关闭按钮回到对话', () => {
  const { MiniInner, setPlacementMode, PLACEMENT_FOOT, PLACEMENT_DOCK, isPageOpen } = clientModule.__test;
  const findAll = (node, out = []) => {
    if (node === null || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const child of node) findAll(child, out);
      return out;
    }
    out.push(node);
    for (const child of node.children || []) findAll(child, out);
    return out;
  };
  const tree = { running: 1, waiting: 0, scheduled: 0, stats: { total: 1, subagents: 0, runningLive: 1 }, groups: [] };
  setPlacementMode(PLACEMENT_FOOT);
  try {
    const nodes = findAll(
      MiniInner({
        tree,
        onOpen() {},
        mode: 'live',
        processes: [],
        instances: [],
        sessions: { ids: [], byId: {} },
        statuses: new Map(),
        variant: 'page',
      }),
    );
    const host = nodes.find((node) => String(node.props.className || '').includes('dsh-agent-tree-page-host'));
    assert.ok(host, '页面有宿主容器');
    assert.equal(host.props.style.width, '100%');
    assert.equal(host.props.style.height, '100%');
    const region = nodes.find((node) => node.props && node.props.role === 'region');
    assert.ok(region, '整页用 region 语义，不是 dialog');
    assert.equal(region.props['aria-modal'], undefined);
    assert.ok(String(region.props.className).includes('dsh-agent-tree-page'));
    assert.ok(
      !nodes.some((node) => String(node.props.className || '').includes('dsh-agent-tree-page-mask')),
      '不再是弹窗遮罩',
    );
    const title = nodes.find((node) => node.props && node.props.className === 'dsh-agent-tree-head-title');
    assert.equal(title.children[0], 'Agent Tree', '页面标题不是卡片的 Agent Tree Dock');
    const close = nodes.find(
      (node) => node.props && node.props.title === '关闭' && String(node.props.className).includes('dsh-agent-tree-minbtn'),
    );
    assert.ok(close, '页面头有关闭按钮');
    close.props.onClick({ stopPropagation() {} });
  } finally {
    setPlacementMode(PLACEMENT_DOCK);
  }
});

test('foot 页面：打开/关闭会选中主区的 agent-tree 面板 / 退回对话', () => {
  const { PLACEMENT_FOOT, PLACEMENT_DOCK, setPlacementMode, openPage, closePage } = clientModule.__test;
  const selected = [];
  const ctx = {
    ...fakeCtx,
    get: (name) => (name === 'layout' ? { selectPanel: (id) => selected.push(id) } : undefined),
  };
  setPlacementMode(PLACEMENT_FOOT);
  try {
    clientModule.apply(ctx);
    openPage();
    closePage();
    assert.deepEqual(selected, ['agent-tree', null], '打开选中页面，关闭退回对话');
  } finally {
    setPlacementMode(PLACEMENT_DOCK);
  }
});
