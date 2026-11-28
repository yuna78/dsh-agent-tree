/**
 * `dsh-plugin-agent-tree` — 客户端半部（v0.1.0）。
 *
 * 内容：一张常驻角落的迷你 agent 树。
 *   - 顶层是「本机 agent 列表」：`dsh`（本实例）与本机 `claude` / `codex` 进程同级；
 *   - `dsh` 下面 workspace → 对话 → subagent（可再下钻），git-graph 风格连接线；
 *   - 等你拍板的会话（待答/待批/待审）琥珀色置顶；定时任务的会话带 ⏱ 倒计时；
 *   - 每行右侧是该会话正在用的模型；
 *   - codex 那行下面挂它自己的 subagent 线程（读 rollout 头，见宿主半部），
 *     再下面是它拉起的 MCP / computer use 等工具进程。
 *
 * 只读：所有数据来自客户端已有的 session store / projection，加上宿主半部的
 * 只读小接口 `GET /local/dsh-agent-tree/processes`。
 *
 * 视觉约定：
 *   - 顶层对话：绿色圆点
 *   - 第 2 层 subagent：蓝色圆点
 *   - 第 3 层及更深：紫色圆点（已结束的用灰点）
 *
 * 数据来源（官方 0.2.0-rc.2 / 0.2.1-rc.2 客户端契约，两者逐项比对一致）：
 *   - `useSessions(s => s)` → { ids, byId }
 *   - `useSessionStatus(map => map)`，没有 global props 时自己订阅
 *     `ctx.remote.$on('api-session/status', (sessionId, running) => …)`
 *   - `ctx.workspaces.list.getSnapshot()` → items[].{ workspaceId, path, title, sessionIds }
 *   - `byId[id].projectionValues.{subagentTiming, modelSelection}` → 耗时 / 模型
 *   - `ctx.remote.schedule.catalog()` + `schedule/changed` → 定时任务
 *   - `GET /local/dsh-agent-tree/processes`（本插件宿主半部）→ 外部 agent 进程
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-agent-tree',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const OVERLAY_ID = 'dsh-agent-tree.mini';
    const POS_KEY = 'dsh-agent-tree:pos';
    const WIDTH = 288;
    const MAX_ROWS = 48;
    /** 拖动阈值：超过它才算拖动，否则算一次点击（胶囊靠它区分「拖」和「展开」）。 */
    const DRAG_THRESHOLD = 4;
    const POLL_MS = 1000;
    const STATUS_EVENT = 'api-session/status';
    const SCHEDULE_EVENT = 'schedule/changed';
    const SCHEDULE_POLL_MS = 15000;
    const PROCESS_POLL_MS = 5000;
    const PROCESS_ROUTE = '/local/dsh-agent-tree/processes';
    /** 桌面浮窗桥：把卡片数据发布给宿主，原生壳再拉走渲染（见 index.js）。 */
    const DOCK_STATE_ROUTE = '/local/dsh-agent-tree/dock/state';
    const DOCK_PUBLISH_MS = 1000;
    const DOCK_IDLE_PUBLISH_MS = 8000;
    /** 别的 dsh 实例没有本地的实时状态，用「最近 5 分钟有过活动」判断还在干活。 */
    const INSTANCE_ACTIVE_WINDOW_MS = 5 * 60 * 1000;

    /** 客户端半部的版本；必须和 package.json 的 version 一致（verify/smoke.mjs 会校验）。 */
    const PLUGIN_VERSION = '0.1.7';
    /** 检查更新：只在用户点按钮时请求一次 npm registry（公开、只读、带 CORS 的 GET）。 */
    const NPM_PACKAGE_NAME = 'dsh-plugin-agent-tree';
    const NPM_LATEST_URL = 'https://registry.npmjs.org/dsh-plugin-agent-tree/latest';
    const RELEASES_URL = 'https://github.com/yuna78/dsh-agent-tree/releases';
    const UPDATE_KEY = 'dsh-agent-tree:update';
    const UPDATE_TIMEOUT_MS = 8000;

    /**
     * 展示位置：
     *   - dock：角落里的浮动卡（默认，一直显示）
     *   - foot：收进左侧栏底部（侧栏脚上的一行，带状态；点一下展开浮动卡）
     * 旧版的 `panel` 值（主区面板）已经废弃，读到就按 foot 处理。
     */
    const PLACEMENT_KEY = 'dsh-agent-tree:placement';
    const PLACEMENT_DOCK = 'dock';
    const PLACEMENT_FOOT = 'foot';
    const FOOT_ENTRY_ID = 'agent-tree';

    function placementStorage() {
      try {
        if (typeof localStorage !== 'undefined') return localStorage;
      } catch (err) {
        /* file:// 下访问可能抛错 */
      }
      try {
        if (typeof window !== 'undefined' && window && window.localStorage) return window.localStorage;
      } catch (err) {
        /* 同上 */
      }
      return null;
    }

    function readPlacementMode() {
      try {
        const storage = placementStorage();
        if (storage !== null) {
          const saved = storage.getItem(PLACEMENT_KEY);
          if (saved === PLACEMENT_FOOT || saved === 'panel') return PLACEMENT_FOOT;
        }
      } catch (err) {
        /* 读不到就当默认浮动卡 */
      }
      return PLACEMENT_DOCK;
    }

    function savePlacementMode(value) {
      try {
        const storage = placementStorage();
        if (storage !== null) storage.setItem(PLACEMENT_KEY, value);
      } catch (err) {
        /* 存不下就只在本次会话生效 */
      }
    }

    let placementMode = readPlacementMode();
    /** foot 模式下页面（模态）是否打开；dock 模式没有页面。 */
    let pageOpen = false;
    const placementListeners = new Set();
    const pageListeners = new Set();

    function onPlacementChange(listener) {
      placementListeners.add(listener);
      return () => placementListeners.delete(listener);
    }

    function onPageChange(listener) {
      pageListeners.add(listener);
      return () => pageListeners.delete(listener);
    }

    function notifyPage() {
      for (const listener of [...pageListeners]) {
        try {
          listener();
        } catch (err) {
          console.warn('[dsh-agent-tree] page listener failed:', err);
        }
      }
    }

    function setPageOpen(open) {
      const next = open === true;
      if (next === pageOpen) return;
      pageOpen = next;
      notifyPage();
    }

    function setPlacementMode(value) {
      const next = value === PLACEMENT_FOOT ? PLACEMENT_FOOT : PLACEMENT_DOCK;
      if (next === placementMode) return;
      placementMode = next;
      savePlacementMode(next);
      // 换落点时页面总是先关掉；foot 下从侧栏那一行重新打开。
      if (pageOpen) {
        pageOpen = false;
        notifyPage();
      }
      for (const listener of [...placementListeners]) {
        try {
          listener();
        } catch (err) {
          console.warn('[dsh-agent-tree] placement listener failed:', err);
        }
      }
    }

    /** foot 页面所在的布局服务（客户端上下文在 apply 时才拿到）。 */
    function agentTreeLayout() {
      const ctx = clientCtx;
      if (!ctx) return null;
      try {
        return typeof ctx.get === 'function' ? ctx.get('layout') : ctx.layout;
      } catch (err) {
        return null;
      }
    }

    /** 打开 foot 页面：选中主区的 Agent Tree 面板。 */
    function openPage() {
      setPageOpen(true);
      const layout = agentTreeLayout();
      if (layout && typeof layout.selectPanel === 'function') {
        try {
          layout.selectPanel(FOOT_ENTRY_ID);
        } catch (err) {
          /* 面板还没注册时下一次点击会再试 */
        }
      }
    }

    /** 关闭 foot 页面：主区退回对话。 */
    function closePage() {
      setPageOpen(false);
      const layout = agentTreeLayout();
      if (layout && typeof layout.selectPanel === 'function') {
        try {
          layout.selectPanel(null);
        } catch (err) {
          /* 布局服务不可用：页面已经不在 React 里了 */
        }
      }
    }

    /** 顶部那枚按钮：dock ↔ foot。 */
    function switchPlacement() {
      const next = placementMode === PLACEMENT_FOOT ? PLACEMENT_DOCK : PLACEMENT_FOOT;
      if (next === PLACEMENT_DOCK) {
        closePage();
      } else {
        setPageOpen(false);
      }
      setPlacementMode(next);
    }

    function usePlacementMode() {
      const [value, setValue] = React.useState(placementMode);
      React.useEffect(() => onPlacementChange(() => setValue(placementMode)), []);
      return value;
    }

    function usePageOpen() {
      const [value, setValue] = React.useState(pageOpen);
      React.useEffect(() => onPageChange(() => setValue(pageOpen)), []);
      return value;
    }

    const DOT = {
      conversation: 'var(--dat-dot-1, var(--dsw-alias-state-success-primary, #138a63))',
      level2: 'var(--dat-dot-2, var(--dsw-alias-brand-primary, #4d6bfe))',
      deep: 'var(--dat-dot-deep, #8b5cf6)',
      idle: 'var(--dat-dot-idle, var(--dsw-alias-border-l3, #c9ccd1))',
    };
    const KIND_DOT = { claude: '#d97757', codex: '#10a37f' };

    // ---------------------------------------------------------------- 多语言
    //
    // 卡片里所有给人看的字都走 `t()`：
    //   - 页内卡片：跟随 DSH 客户端的 locale 服务（插件把自己的字典注册进去），
    //     用户在「设置 → 通用 → 语言」里切换时卡片跟着变；
    //   - 桌面浮窗 / Node 单测：没有 locale 服务，按浏览器语言猜，猜不到就保持原来的中文。
    // 英文是字典的 key 全集；中文缺 key 时回退英文，英文再缺就显示 key 本身。
    const LOCALE_NS = 'dsh-agent-tree';

    const I18N = {
      zh: {
        'wait.question.badge': '待答',
        'wait.question.title': '等你回答 agent 的问题',
        'wait.approval.badge': '待批',
        'wait.approval.title': '等你批准一次操作',
        'wait.plan.badge': '待审',
        'wait.plan.title': '等你审阅 agent 的计划',
        'skin.default.name': '默认',
        'skin.default.desc': '跟随 DSH 主题',
        'skin.sakura.name': '樱花',
        'skin.sakura.desc': '粉白 · 樱色点缀',
        'skin.whale.name': '鲸鱼娘',
        'skin.whale.desc': 'DeepSeek 蓝 · 海面渐变',
        'skin.whale-girl.name': '鲸鱼娘·小姑娘',
        'skin.whale-girl.desc': '天蓝 · 小鲸鱼尾巴',
        'skin.bamboo.name': '竹林',
        'skin.bamboo.desc': '水彩翠竹 · 叶影留白',
        'skin.orchid.name': '兰花',
        'skin.orchid.desc': '淡紫兰草 · 细叶清芬',
        'time.justNow': '刚刚',
        'time.minutesAgo': '{count} 分钟前',
        'time.hoursAgo': '{count} 小时前',
        'time.daysAgo': '{count} 天前',
        'update.check': '检查更新',
        'update.checking': '正在检查更新…',
        'update.available': '发现新版本 v{version}（点一下看升级命令）',
        'update.upToDate': '已是最新 v{version}（点一下重新检查）',
        'update.failed': '检查更新失败（点一下重试）',
        'update.http': 'npm registry 返回 HTTP {status}',
        'update.noVersion': '返回里没有可用的版本号',
        'update.timeout': '超时（8s），浏览器没等到 npm registry',
        'update.unknownError': '未知错误',
        'update.newVersion': '发现新版本 v{version}',
        'update.current': '当前 v{version}',
        'update.copy': '复制',
        'update.copied': '已复制',
        'update.copyHint': '复制后到终端运行，重启 dsh 并硬刷新页面生效。',
        'update.releaseNotes': '更新说明 ↗',
        'update.recheck': '重新检查',
        'update.upToDateBanner': '已是最新 · v{version}',
        'update.checkedAgo': '{ago}检查过 npm registry',
        'update.errorBanner': '检查更新失败',
        'update.retry': '重试',
        'update.errorHint': '浏览器拿不到 npm registry（离线或网络被拦）。',
        'update.idleTitle': '检查插件更新',
        'update.idleHint': '点一下向 npm registry 查一次最新版本（只读 GET，不带 cookie）。',
        'label.ungrouped': '未分组',
        'schedule.title': '{count} 个定时任务',
        'schedule.titleNext': '{count} 个定时任务，下次 {time}',
        'model.title': '模型：{model}',
        'model.inherited': '模型：{model}（继承自上级）',
        'workspace.count': '{count} 个 workspace',
        'instance.this': '这个 DSH 实例',
        'instance.otherCount': '另有 {count} 个会话不在本实例的会话表里',
        'instance.onlyActive': '只列在跑 / 等你的会话',
        'instance.count': '{count} 个会话',
        'instance.countOutside': '{count} 个会话（不在本实例）',
        'instance.countZero': '0 个会话',
        'tree.subagentCount': '{count} 个 subagent',
        'tree.subagentShort': '{count}子',
        'tree.unnamedSubagent': '子对话',
        'proc.desktop': '（桌面版）',
        'proc.claudeDesktop': 'Claude 桌面版',
        'proc.lastActive': '最后活动 {ago}前',
        'proc.working': '正在工作',
        'proc.ago': '{ago}前',
        'stats.line': '会话 {total} · 子代理 {subagents} · 运行中 {running}（{mode}）',
        'headline.waiting': '{count} 待处理',
        'headline.runningShort': '{count} 在跑',
        'headline.scheduledShort': '{count} 定时',
        'headline.runningAgents': '{count} 个 agent 在跑',
        'headline.idle': '空闲',
        'headline.idleNothing': '空闲 · 没有在跑的任务',
        'pill.expandAria': '{headline}，展开 Agent Tree Dock',
        'pill.expandTitle': '点击展开 · 按住拖动位置\n{stats}',
        'pill.waitingTitle': '{count} 个会话等你处理（提问 / 审批 / 计划审阅）',
        'pill.runningTitle': '{count} 个 agent 在跑',
        'pill.scheduledTitle': '{count} 个定时任务待触发',
        'head.dragTitle': '按住拖动位置\n{stats}',
        'skin.switch': '切换皮肤',
        'skin.panel': '皮肤',
        'update.checkAria': '检查更新',
        'minimize.title': '收起成胶囊（空闲时也会自动收起）',
        'minimize.aria': '收起成胶囊',
        'placement.toFoot': '收进侧栏底部',
        'placement.toDock': '一直浮在页面上',
        'page.close': '关闭',
        'rows.empty': '当前没有在跑什么。',
        'rows.more': '还有 {count} 行…',
        'rows.more.one': '还有 1 行…',
        'workspace.count.one': '1 个 workspace',
        'instance.count.one': '1 个会话',
        'instance.countOutside.one': '1 个会话（不在本实例）',
        'instance.otherCount.one': '另有 1 个会话不在本实例的会话表里',
        'tree.subagentCount.one': '1 个 subagent',
        'schedule.title.one': '1 个定时任务',
        'schedule.titleNext.one': '1 个定时任务，下次 {time}',
        'headline.runningAgents.one': '1 个 agent 在跑',
        'pill.waitingTitle.one': '1 个会话等你处理（提问 / 审批 / 计划审阅）',
        'pill.runningTitle.one': '1 个 agent 在跑',
        'pill.scheduledTitle.one': '1 个定时任务待触发',
      },
      en: {
        'wait.question.badge': 'Ask',
        'wait.question.title': 'Waiting for you to answer the agent',
        'wait.approval.badge': 'Approve',
        'wait.approval.title': 'Waiting for you to approve an action',
        'wait.plan.badge': 'Review',
        'wait.plan.title': "Waiting for you to review the agent's plan",
        'skin.default.name': 'Default',
        'skin.default.desc': 'Follows the DSH theme',
        'skin.sakura.name': 'Sakura',
        'skin.sakura.desc': 'Blush white · cherry accents',
        'skin.whale.name': 'Whale girl',
        'skin.whale.desc': 'DeepSeek blue · sea gradient',
        'skin.whale-girl.name': 'Little whale girl',
        'skin.whale-girl.desc': 'Sky blue · tiny whale tail',
        'skin.bamboo.name': 'Bamboo grove',
        'skin.bamboo.desc': 'Watercolor bamboo · leaf shadows',
        'skin.orchid.name': 'Orchid',
        'skin.orchid.desc': 'Pale lilac orchid · fine leaves',
        'time.justNow': 'just now',
        'time.minutesAgo': '{count} min ago',
        'time.hoursAgo': '{count} h ago',
        'time.daysAgo': '{count} d ago',
        'update.check': 'Check for updates',
        'update.checking': 'Checking for updates…',
        'update.available': 'Version v{version} available (click for the upgrade command)',
        'update.upToDate': 'Up to date v{version} (click to check again)',
        'update.failed': 'Update check failed (click to retry)',
        'update.http': 'npm registry returned HTTP {status}',
        'update.noVersion': 'The response carried no usable version',
        'update.timeout': 'Timed out after 8s: the browser never reached npm registry',
        'update.unknownError': 'Unknown error',
        'update.newVersion': 'Version v{version} available',
        'update.current': 'Current v{version}',
        'update.copy': 'Copy',
        'update.copied': 'Copied',
        'update.copyHint': 'Run it in a terminal, then restart dsh and hard-refresh the page.',
        'update.releaseNotes': 'Release notes ↗',
        'update.recheck': 'Check again',
        'update.upToDateBanner': 'Up to date · v{version}',
        'update.checkedAgo': 'npm registry checked {ago}',
        'update.errorBanner': 'Update check failed',
        'update.retry': 'Retry',
        'update.errorHint': 'The browser could not reach npm registry (offline or blocked).',
        'update.idleTitle': 'Check for plugin updates',
        'update.idleHint': 'Click to query npm registry once for the latest version (read-only GET, no cookies).',
        'label.ungrouped': 'Ungrouped',
        'schedule.title': '{count} scheduled tasks',
        'schedule.titleNext': '{count} scheduled tasks, next {time}',
        'model.title': 'Model: {model}',
        'model.inherited': 'Model: {model} (inherited)',
        'workspace.count': '{count} workspaces',
        'instance.this': 'This DSH instance',
        'instance.otherCount': '{count} more sessions are outside this instance session table',
        'instance.onlyActive': 'Lists only running / waiting sessions',
        'instance.count': '{count} sessions',
        'instance.countOutside': '{count} sessions (not in this instance)',
        'instance.countZero': '0 sessions',
        'tree.subagentCount': '{count} subagents',
        'tree.subagentShort': '{count} sub',
        'tree.unnamedSubagent': 'subagent',
        'proc.desktop': ' (desktop)',
        'proc.claudeDesktop': 'Claude desktop',
        'proc.lastActive': 'last active {ago} ago',
        'proc.working': 'working',
        'proc.ago': '{ago} ago',
        'stats.line': 'Sessions {total} · Subagents {subagents} · Running {running} ({mode})',
        'headline.waiting': '{count} waiting',
        'headline.runningShort': '{count} running',
        'headline.scheduledShort': '{count} scheduled',
        'headline.runningAgents': '{count} agents running',
        'headline.idle': 'Idle',
        'headline.idleNothing': 'Idle · nothing running',
        'pill.expandAria': '{headline}, expand Agent Tree Dock',
        'pill.expandTitle': 'Click to expand · hold to drag\n{stats}',
        'pill.waitingTitle': '{count} sessions need you (question / approval / plan review)',
        'pill.runningTitle': '{count} agents running',
        'pill.scheduledTitle': '{count} scheduled tasks pending',
        'head.dragTitle': 'Hold to drag\n{stats}',
        'skin.switch': 'Switch skin',
        'skin.panel': 'Skins',
        'update.checkAria': 'Check for updates',
        'minimize.title': 'Collapse to pill (auto-collapses when idle)',
        'minimize.aria': 'Collapse to pill',
        'placement.toFoot': 'Move to sidebar foot',
        'placement.toDock': 'Keep as floating card',
        'page.close': 'Close',
        'rows.empty': 'Nothing is running right now.',
        'rows.more': '+{count} more rows…',
        'rows.more.one': '+1 more row…',
        'workspace.count.one': '1 workspace',
        'instance.count.one': '1 session',
        'instance.countOutside.one': '1 session (not in this instance)',
        'instance.otherCount.one': '1 more session is outside this instance session table',
        'tree.subagentCount.one': '1 subagent',
        'schedule.title.one': '1 scheduled task',
        'schedule.titleNext.one': '1 scheduled task, next {time}',
        'headline.runningAgents.one': '1 agent running',
        'pill.waitingTitle.one': '1 session needs you (question / approval / plan review)',
        'pill.runningTitle.one': '1 agent running',
        'pill.scheduledTitle.one': '1 scheduled task pending',
      },
    };

    function localeIdOf(tag) {
      return typeof tag === 'string' && tag.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en';
    }

    /**
     * 没有 locale 服务时（桌面浮窗 / Node 单测）的猜测：窗口里的浏览器语言优先。
     * 没有 window.navigator（Node 单测的假 window，或者纯 Node 环境）就保持插件原来的中文。
     */
    function detectLocaleId() {
      if (typeof window !== 'undefined' && window && window.navigator) {
        const nav = window.navigator;
        const languages = Array.isArray(nav.languages) ? nav.languages : [];
        for (const tag of languages) {
          if (typeof tag === 'string' && tag !== '') return localeIdOf(tag);
        }
        if (typeof nav.language === 'string' && nav.language !== '') {
          return localeIdOf(nav.language);
        }
      }
      return 'zh';
    }

    let activeLocaleId = detectLocaleId();
    let translateImpl = null;
    const localeListeners = new Set();

    function onLocaleChange(listener) {
      localeListeners.add(listener);
      return () => localeListeners.delete(listener);
    }

    function notifyLocale() {
      for (const listener of [...localeListeners]) {
        try {
          listener();
        } catch (err) {
          console.warn('[dsh-agent-tree] locale listener failed:', err);
        }
      }
    }

    function fill(template, params) {
      if (!params) return template;
      return String(template).replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      );
    }

    /** 取一句文案：有 DSH locale 服务就走它的回退链，否则用插件自带的字典。 */
    function t(key, params) {
      if (translateImpl !== null) return translateImpl(key, params);
      const dict = I18N[activeLocaleId] || I18N.en;
      const text = dict[key] !== undefined ? dict[key] : I18N.en[key] !== undefined ? I18N.en[key] : key;
      return fill(text, params);
    }

    /** 取一句带数量的文案：count === 1 用 `key.one`（英文单复数），其余用 key。 */
    function tn(key, count, params) {
      const merged = params === undefined ? { count } : { count, ...params };
      return t(count === 1 ? `${key}.one` : key, merged);
    }

    /** 只给测试用：没有 locale 服务时切换语言。 */
    function setActiveLocale(id) {
      activeLocaleId = localeIdOf(id);
      notifyLocale();
    }

    /**
     * 把字典注册进 DSH 客户端的 locale 服务，并订阅语言切换。
     * 服务不存在（桌面浮窗 / Node 单测）时保持自己的字典，不报错。
     */
    function attachLocale(ctx) {
      let service = null;
      try {
        service = typeof ctx.get === 'function' ? ctx.get('locale') : ctx.locale;
      } catch (err) {
        service = null;
      }
      if (!service || typeof service.bind !== 'function') return;
      translateImpl = service.bind(LOCALE_NS);
      ctx.effect(() => {
        const disposers = [];
        if (typeof service.register === 'function') {
          try {
            disposers.push(service.register(LOCALE_NS, { zh: I18N.zh, en: I18N.en }));
          } catch (err) {
            console.warn('[dsh-agent-tree] locale registration failed:', err);
          }
        }
        const sync = () => {
          try {
            const snapshot = typeof service.getLocale === 'function' ? service.getLocale() : null;
            if (snapshot && typeof snapshot.active === 'string') activeLocaleId = localeIdOf(snapshot.active);
          } catch (err) {
            /* 读不到就沿用上一次的语言 */
          }
          notifyLocale();
        };
        if (typeof service.subscribe === 'function') {
          try {
            disposers.push(service.subscribe(sync));
          } catch (err) {
            console.warn('[dsh-agent-tree] locale subscription failed:', err);
          }
        }
        sync();
        return () => {
          translateImpl = null;
          for (const dispose of disposers) {
            try {
              dispose();
            } catch (err) {
              /* 卸载路径上不抛错 */
            }
          }
        };
      }, 'dsh-agent-tree: locale');
    }

    /** 语言切换后让卡片重渲染一次（MiniInner 里调用）。 */
    function useLocaleRevision() {
      const [, bump] = React.useState(0);
      React.useEffect(() => onLocaleChange(() => bump((value) => value + 1)), []);
    }

    /** 需要你拍板的状态：琥珀色，和「在跑」的绿/蓝明确区分。 */
    const WAIT = {
      question: {
        color: 'var(--dat-wait, #d97706)',
        badgeKey: 'wait.question.badge',
        titleKey: 'wait.question.title',
      },
      approval: {
        color: 'var(--dat-wait, #d97706)',
        badgeKey: 'wait.approval.badge',
        titleKey: 'wait.approval.title',
      },
      'plan-review': {
        color: 'var(--dat-wait, #d97706)',
        badgeKey: 'wait.plan.badge',
        titleKey: 'wait.plan.title',
      },
    };
    const WAIT_ORDER = { question: 0, approval: 1, 'plan-review': 2 };

    const GLYPH_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

    // ------------------------------------------------------------------ 皮肤（skin）

    const SKIN_KEY = 'dsh-agent-tree:skin';
    const SKIN_CSS_TAG = OVERLAY_ID + '/skins/v1';

    /** 一套皮肤能改的变量；没定义的自动回落到 DSH 主题令牌，所以默认皮肤是空对象。 */
    const SKIN_VARS = [
      '--dat-surface',
      '--dat-pill-bg',
      '--dat-head-bg',
      '--dat-banner',
      '--dat-border',
      '--dat-shadow',
      '--dat-radius',
      '--dat-title',
      '--dat-sub',
      '--dat-muted',
      '--dat-icon',
      '--dat-chip',
      '--dat-hover',
      '--dat-ok',
      '--dat-dot-1',
      '--dat-dot-2',
      '--dat-dot-deep',
      '--dat-dot-idle',
      '--dat-wait',
      '--dat-wait-soft',
      '--dat-wait-border',
    ];

    /**
     * 内置皮肤 = 一组 CSS 变量 + 一个图标 + 可选的 header banner。
     * 想自己加一套不用改源码：页面里给 window.__DSH_AGENT_TREE_SKINS__ 塞同样结构的对象即可
     * （见 docs/skins.md），id 唯一，选中状态存在 localStorage。
     */
    /**
     * 皮肤的「外框装饰」素材：真正的图片（透明底 SVG），渲染在卡片外面、窗口后面，
     * 所以看起来像从 dock 边缘长出来。内置皮肤引用 key；DIY 皮肤可以直接塞自己的 data URI。
     */
    const SKIN_DECOR = {
      sakura: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyMDAgMjAwIj4KICA8ZGVmcz4KICAgIDxnIGlkPSJibG9zc29tIj4KICAgICAgPGcgZmlsbD0iI2ZmZDZlNiIgc3Ryb2tlPSIjZjRhNmM0IiBzdHJva2Utd2lkdGg9IjIuMiIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+CiAgICAgICAgPHBhdGggZD0iTTAgMEMtOS03LTExLTE3LTUtMjNMMC0xOUw1LTIzQzExLTE3IDktNyAwIDBaIi8+CiAgICAgICAgPHBhdGggZD0iTTAgMEMtOS03LTExLTE3LTUtMjNMMC0xOUw1LTIzQzExLTE3IDktNyAwIDBaIiB0cmFuc2Zvcm09InJvdGF0ZSg3MikiLz4KICAgICAgICA8cGF0aCBkPSJNMCAwQy05LTctMTEtMTctNS0yM0wwLTE5TDUtMjNDMTEtMTcgOS03IDAgMFoiIHRyYW5zZm9ybT0icm90YXRlKDE0NCkiLz4KICAgICAgICA8cGF0aCBkPSJNMCAwQy05LTctMTEtMTctNS0yM0wwLTE5TDUtMjNDMTEtMTcgOS03IDAgMFoiIHRyYW5zZm9ybT0icm90YXRlKDIxNikiLz4KICAgICAgICA8cGF0aCBkPSJNMCAwQy05LTctMTEtMTctNS0yM0wwLTE5TDUtMjNDMTEtMTcgOS03IDAgMFoiIHRyYW5zZm9ybT0icm90YXRlKDI4OCkiLz4KICAgICAgPC9nPgogICAgICA8Y2lyY2xlIHI9IjMuNCIgZmlsbD0iI2Y3YTFjMyIvPgogICAgICA8ZyBmaWxsPSIjZTg2YTk5Ij4KICAgICAgICA8Y2lyY2xlIGN4PSIwIiBjeT0iLTYiIHI9IjEuMiIvPjxjaXJjbGUgY3g9IjUuNyIgY3k9Ii0xLjkiIHI9IjEuMiIvPgogICAgICAgIDxjaXJjbGUgY3g9IjMuNSIgY3k9IjQuOSIgcj0iMS4yIi8+PGNpcmNsZSBjeD0iLTMuNSIgY3k9IjQuOSIgcj0iMS4yIi8+CiAgICAgICAgPGNpcmNsZSBjeD0iLTUuNyIgY3k9Ii0xLjkiIHI9IjEuMiIvPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9kZWZzPgogIDxnIHN0cm9rZT0iIzhhNWE0OCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBmaWxsPSJub25lIj4KICAgIDxwYXRoIGQ9Ik04IDE5NkMzMCAxNjggNDggMTQ4IDY2IDEzMCIgc3Ryb2tlLXdpZHRoPSI3Ii8+CiAgICA8cGF0aCBkPSJNNjYgMTMwQzg0IDExNiAxMDAgOTYgMTA4IDc2IiBzdHJva2Utd2lkdGg9IjYiLz4KICAgIDxwYXRoIGQ9Ik04NCAxMTZDOTYgMTIwIDEwNiAxMzAgMTEwIDE0MCIgc3Ryb2tlLXdpZHRoPSI0Ii8+CiAgICA8cGF0aCBkPSJNNzQgMTIyQzY0IDExNCA1NiAxMDQgNTQgOTQiIHN0cm9rZS13aWR0aD0iNCIvPgogIDwvZz4KICA8ZyBmaWxsPSIjYTljZjkzIiBzdHJva2U9IiM4ZGJiNzgiIHN0cm9rZS13aWR0aD0iMS42Ij4KICAgIDxlbGxpcHNlIGN4PSI1NCIgY3k9IjkwIiByeD0iNyIgcnk9IjEyIiB0cmFuc2Zvcm09InJvdGF0ZSgtMjggNTQgOTApIi8+CiAgICA8ZWxsaXBzZSBjeD0iMTEwIiBjeT0iMTQyIiByeD0iNyIgcnk9IjEyIiB0cmFuc2Zvcm09InJvdGF0ZSgzNCAxMTAgMTQyKSIvPgogIDwvZz4KICA8dXNlIGhyZWY9IiNibG9zc29tIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxMDggNzIpIHJvdGF0ZSgtMTIpIHNjYWxlKDEuMTUpIi8+CiAgPHVzZSBocmVmPSIjYmxvc3NvbSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTUyIDQ2KSByb3RhdGUoMjQpIHNjYWxlKC44MikiLz4KICA8dXNlIGhyZWY9IiNibG9zc29tIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg2NiAxMzIpIHJvdGF0ZSg4KSBzY2FsZSgxLjApIi8+CiAgPHVzZSBocmVmPSIjYmxvc3NvbSIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoMTU0IDEwOCkgcm90YXRlKC0zMCkgc2NhbGUoLjYyKSIgb3BhY2l0eT0iLjkiLz4KICA8ZyBmaWxsPSIjZmZkNmU2IiBzdHJva2U9IiNmNGE2YzQiIHN0cm9rZS13aWR0aD0iMS44Ij4KICAgIDxwYXRoIGQ9Ik0zMCAxODJjOC00IDEzLTExIDEyLTE5IDYgOSA0IDE5LTQgMjUtNCAzLTkgMi0xMi0xIDEtMiAyLTQgNC01eiIvPgogIDwvZz4KICA8ZyBmaWxsPSIjZmZkNmU2Ij4KICAgIDxwYXRoIGQ9Ik0xNDIgMTMyYzQtMyA2LTggNS0xMiAzIDUgMiAxMS0yIDE0LTIgMi01IDEtNi0xIDEtMSAyLTEgMy0xeiIgb3BhY2l0eT0iLjg1Ii8+CiAgICA8cGF0aCBkPSJNOTYgNjBjMy0yIDUtNiA0LTkgMiA0IDEgOC0yIDEwLTIgMS0zIDEtNC0xIDEgMCAyIDAgMiAweiIgb3BhY2l0eT0iLjciLz4KICA8L2c+Cjwvc3ZnPgo=',
      whale: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyMDAgMjAwIj4KICA8ZyBmaWxsPSIjYThkYmZmIiBvcGFjaXR5PSIuOCI+CiAgICA8cGF0aCBkPSJNMTggMTcwYzktMTAgMjEtMTIgMzItNiA5IDUgMTMgMTQgMjQgMTUgMTIgMSAxOC04IDMxLTcgNiAuNSAxMCAyIDE0IDZsLTQgMTJIMTh6Ii8+CiAgICA8cGF0aCBkPSJNMTI2IDE1NmM2LTYgMTQtNyAyMS0zIDUgMyA3IDggMTMgOSAzIC41IDYgMCA4LTJsNyAxNWgtNDl6IiBvcGFjaXR5PSIuNiIvPgogIDwvZz4KICA8ZyBmaWxsPSIjZTlmNmZmIj4KICAgIDxjaXJjbGUgY3g9IjQwIiBjeT0iMTI2IiByPSIzLjgiLz48Y2lyY2xlIGN4PSIxNjgiIGN5PSIxMTIiIHI9IjMiLz4KICAgIDxjaXJjbGUgY3g9IjE1MCIgY3k9Ijc2IiByPSIyLjYiLz48Y2lyY2xlIGN4PSIyNiIgY3k9IjEwMiIgcj0iMi4yIi8+CiAgPC9nPgogIDxwYXRoIGQ9Ik0xNTggMTE2YzgtMTQgMjItMjQgMzYtMjcgMiAxMi02IDI0LTE4IDMwIDEyIDYgMjAgMTggMTggMzAtMTQtMy0yOC0xMy0zNi0yN3oiIGZpbGw9IiMzYzU5ZDgiLz4KICA8ZWxsaXBzZSBjeD0iOTQiIGN5PSIxMjIiIHJ4PSI1NiIgcnk9IjQyIiBmaWxsPSIjNGY2ZmU4Ii8+CiAgPHBhdGggZD0iTTM4IDEyMmMwIDIzIDI1IDQyIDU2IDQyIDIwIDAgMzgtNyA0OC0xOS0xMCA3LTI2IDEyLTQzIDEyLTIzIDAtNDMtOS01MS0yMnoiIGZpbGw9IiNjN2Q3ZmYiIG9wYWNpdHk9Ii42Ii8+CiAgPGcgZmlsbD0iIzFlM2E4YSI+CiAgICA8ZWxsaXBzZSBjeD0iNzAiIGN5PSIxMTAiIHJ4PSI0LjYiIHJ5PSI1LjIiLz4KICAgIDxjaXJjbGUgY3g9IjcxLjYiIGN5PSIxMDguMiIgcj0iMS41IiBmaWxsPSIjZmZmIi8+CiAgPC9nPgogIDxwYXRoIGQ9Ik00OCAxMjhjNC0zIDEwLTQgMTUtMiIgc3Ryb2tlPSIjYzlkOGZmIiBzdHJva2Utd2lkdGg9IjIuOCIgZmlsbD0ibm9uZSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+CiAgPGcgc3Ryb2tlPSIjN2ZjMmY1IiBzdHJva2Utd2lkdGg9IjQiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgZmlsbD0ibm9uZSI+CiAgICA8cGF0aCBkPSJNNTQgNzhjLTUtMTAtNC0yMSAzLTMwIi8+CiAgICA8cGF0aCBkPSJNNzIgNzRjLTMtOS0xLTE3IDQtMjQiLz4KICA8L2c+CiAgPGcgZmlsbD0iIzllZDRmZiI+CiAgICA8Y2lyY2xlIGN4PSI1MiIgY3k9IjM4IiByPSI0Ii8+PGNpcmNsZSBjeD0iNzAiIGN5PSI0MiIgcj0iMyIvPjxjaXJjbGUgY3g9Ijg4IiBjeT0iMzYiIHI9IjMuNCIvPgogIDwvZz4KPC9zdmc+Cg==',

      whaleGirl: 'data:image/webp;base64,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',
      bamboo: 'data:image/webp;base64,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',
      orchid: 'data:image/webp;base64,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',
    };

    const SKINS = [
      {
        id: 'default',
        nameKey: 'skin.default.name',
        descKey: 'skin.default.desc',
        icon: 'tree',
        light: {},
        dark: {},
      },
      {
        id: 'sakura',
        nameKey: 'skin.sakura.name',
        descKey: 'skin.sakura.desc',
        icon: 'sakura',
        light: {
          '--dat-surface': '#fffafc',
          '--dat-head-bg': 'linear-gradient(135deg,#ffe3ef 0%,#fff6fa 55%,#fffafc 100%)',
          '--dat-banner':
            'radial-gradient(circle at 16% -20%,rgba(244,114,182,.42),transparent 55%),radial-gradient(circle at 88% -10%,rgba(251,207,232,.75),transparent 60%)',
          '--dat-border': 'rgba(244,114,182,.38)',
          '--dat-shadow': '0 1px 2px rgba(157,23,77,.06),0 12px 30px rgba(236,72,153,.18)',
          '--dat-radius': '15px',
          '--dat-title': '#9d174d',
          '--dat-sub': '#a3567a',
          '--dat-muted': '#b98aa0',
          '--dat-icon': '#d6427f',
          '--dat-chip': 'rgba(244,114,182,.16)',
          '--dat-hover': 'rgba(244,114,182,.12)',
          '--dat-dot-2': '#db2777',
          '--dat-dot-deep': '#c026d3',
          '--dat-dot-idle': '#ecc3d3',
        },
        dark: {
          '--dat-surface': '#241a20',
          '--dat-head-bg': 'linear-gradient(135deg,#3a1f2e 0%,#2b1c23 100%)',
          '--dat-banner':
            'radial-gradient(circle at 16% -20%,rgba(244,114,182,.32),transparent 55%),radial-gradient(circle at 90% -10%,rgba(190,24,93,.42),transparent 60%)',
          '--dat-border': 'rgba(244,114,182,.34)',
          '--dat-shadow': '0 1px 2px rgba(0,0,0,.4),0 14px 34px rgba(0,0,0,.55)',
          '--dat-title': '#fbcfe8',
          '--dat-sub': '#d9a9bd',
          '--dat-muted': '#a97e90',
          '--dat-icon': '#f472b6',
          '--dat-chip': 'rgba(244,114,182,.2)',
          '--dat-hover': 'rgba(244,114,182,.16)',
          '--dat-dot-2': '#f472b6',
          '--dat-dot-deep': '#e879f9',
          '--dat-dot-idle': '#7b5666',
        },
        decor: [
          { key: 'sakura', x: -56, y: -66, w: 158, rot: -20, opacity: 0.95 },
          { key: 'sakura', x: 238, y: -24, w: 54, rot: 24, opacity: 0.9 },
          { key: 'sakura', x: -40, y: -36, w: 108, rot: 170, flip: true, anchor: 'bottom', opacity: 0.82 },
        ],
      },
      {
        id: 'whale',
        nameKey: 'skin.whale.name',
        descKey: 'skin.whale.desc',
        icon: 'whale',
        light: {
          '--dat-surface': '#f7fbff',
          '--dat-head-bg': 'linear-gradient(135deg,#dbeafe 0%,#eef6ff 62%,#f7fbff 100%)',
          '--dat-banner':
            'radial-gradient(circle at 84% -20%,rgba(65,118,230,.38),transparent 58%),radial-gradient(circle at 6% 130%,rgba(56,189,248,.45),transparent 62%)',
          '--dat-border': 'rgba(65,118,230,.32)',
          '--dat-shadow': '0 1px 2px rgba(30,64,175,.08),0 12px 32px rgba(65,118,230,.2)',
          '--dat-title': '#1e3a8a',
          '--dat-sub': '#3f5f92',
          '--dat-muted': '#6f8cb5',
          '--dat-icon': '#2563eb',
          '--dat-chip': 'rgba(65,118,230,.12)',
          '--dat-hover': 'rgba(65,118,230,.1)',
          '--dat-dot-2': '#2563eb',
          '--dat-dot-deep': '#7c3aed',
          '--dat-dot-idle': '#b9cbe6',
        },
        dark: {
          '--dat-surface': '#161d2b',
          '--dat-head-bg': 'linear-gradient(135deg,#1d3a75 0%,#121a28 100%)',
          '--dat-banner':
            'radial-gradient(circle at 84% -20%,rgba(65,118,230,.45),transparent 58%),radial-gradient(circle at 8% 130%,rgba(56,189,248,.3),transparent 62%)',
          '--dat-border': 'rgba(129,140,248,.36)',
          '--dat-shadow': '0 1px 2px rgba(0,0,0,.45),0 14px 36px rgba(0,0,0,.6)',
          '--dat-title': '#dbeafe',
          '--dat-sub': '#a8c2e8',
          '--dat-muted': '#7590b8',
          '--dat-icon': '#93c5fd',
          '--dat-chip': 'rgba(129,140,248,.2)',
          '--dat-hover': 'rgba(129,140,248,.16)',
          '--dat-dot-2': '#60a5fa',
          '--dat-dot-deep': '#a78bfa',
          '--dat-dot-idle': '#54658a',
        },
        decor: [
          { key: 'whale', x: 204, y: -66, w: 96, rot: 10, opacity: 0.95 },
          { key: 'whale', x: -58, y: -30, w: 104, rot: -12, flip: true, anchor: 'bottom', opacity: 0.82 },
        ],
      },
      {
        id: 'whale-girl',
        nameKey: 'skin.whale-girl.name',
        descKey: 'skin.whale-girl.desc',
        icon: 'whale-girl',
        light: {
          '--dat-surface': '#f8fcff',
          '--dat-head-bg': 'linear-gradient(135deg,#dcefff 0%,#f2faff 58%,#f8fcff 100%)',
          '--dat-banner':
            'radial-gradient(circle at 84% -18%,rgba(96,165,250,.40),transparent 58%),radial-gradient(circle at 4% 132%,rgba(244,114,182,.30),transparent 62%)',
          '--dat-border': 'rgba(96,165,250,.34)',
          '--dat-shadow': '0 1px 2px rgba(30,64,175,.08),0 12px 32px rgba(56,132,255,.20)',
          '--dat-radius': '16px',
          '--dat-title': '#1b4f8f',
          '--dat-sub': '#47678d',
          '--dat-muted': '#7a95b3',
          '--dat-icon': '#2f8fe6',
          '--dat-chip': 'rgba(96,165,250,.14)',
          '--dat-hover': 'rgba(96,165,250,.10)',
          '--dat-dot-2': '#2f8fe6',
          '--dat-dot-deep': '#e46ba8',
          '--dat-dot-idle': '#bfd3e8',
        },
        dark: {
          '--dat-surface': '#131b24',
          '--dat-head-bg': 'linear-gradient(135deg,#17304a 0%,#101822 100%)',
          '--dat-banner':
            'radial-gradient(circle at 84% -18%,rgba(125,193,255,.34),transparent 58%),radial-gradient(circle at 6% 132%,rgba(244,114,182,.22),transparent 62%)',
          '--dat-border': 'rgba(125,193,255,.32)',
          '--dat-shadow': '0 1px 2px rgba(0,0,0,.45),0 14px 36px rgba(0,0,0,.58)',
          '--dat-title': '#d6ecff',
          '--dat-sub': '#a9c8e4',
          '--dat-muted': '#7b96b0',
          '--dat-icon': '#7cc9f5',
          '--dat-chip': 'rgba(125,193,255,.18)',
          '--dat-hover': 'rgba(125,193,255,.14)',
          '--dat-dot-2': '#7cc9f5',
          '--dat-dot-deep': '#f0a0c0',
          '--dat-dot-idle': '#4c6478',
        },
        decor: [{ key: 'whaleGirl', x: 158, y: -126, w: 154, rot: 2, opacity: 1 }],
      },
      {
        id: 'bamboo',
        nameKey: 'skin.bamboo.name',
        descKey: 'skin.bamboo.desc',
        icon: 'bamboo',
        light: {
          '--dat-surface': '#f9fdf6',
          '--dat-head-bg': 'linear-gradient(135deg,#e6f5d8 0%,#f6fbf0 60%,#f9fdf6 100%)',
          '--dat-banner':
            'radial-gradient(circle at 12% -18%,rgba(120,190,90,.40),transparent 58%),radial-gradient(circle at 92% 132%,rgba(196,228,140,.48),transparent 62%)',
          '--dat-border': 'rgba(110,170,80,.34)',
          '--dat-shadow': '0 1px 2px rgba(40,90,30,.07),0 12px 30px rgba(90,150,60,.20)',
          '--dat-radius': '15px',
          '--dat-title': '#2c5a1e',
          '--dat-sub': '#4d6b41',
          '--dat-muted': '#84977c',
          '--dat-icon': '#5f9c3f',
          '--dat-chip': 'rgba(120,190,90,.15)',
          '--dat-hover': 'rgba(120,190,90,.11)',
          '--dat-dot-2': '#5f9c3f',
          '--dat-dot-deep': '#c98b2e',
          '--dat-dot-idle': '#c8dab8',
        },
        dark: {
          '--dat-surface': '#12170f',
          '--dat-head-bg': 'linear-gradient(135deg,#25401d 0%,#10150e 100%)',
          '--dat-banner':
            'radial-gradient(circle at 12% -18%,rgba(140,205,110,.32),transparent 58%),radial-gradient(circle at 92% 132%,rgba(196,228,140,.22),transparent 62%)',
          '--dat-border': 'rgba(150,215,120,.30)',
          '--dat-shadow': '0 1px 2px rgba(0,0,0,.45),0 14px 34px rgba(0,0,0,.58)',
          '--dat-title': '#dff3d2',
          '--dat-sub': '#b6d0a4',
          '--dat-muted': '#8fa384',
          '--dat-icon': '#94d46e',
          '--dat-chip': 'rgba(150,215,120,.16)',
          '--dat-hover': 'rgba(150,215,120,.13)',
          '--dat-dot-2': '#94d46e',
          '--dat-dot-deep': '#f0b95e',
          '--dat-dot-idle': '#4f6247',
        },
        decor: [
          { key: 'bamboo', x: -66, y: 54, w: 156, rot: -4, opacity: 0.96 },
          { key: 'bamboo', x: 204, y: -124, w: 132, rot: 7, opacity: 0.94 },
        ],
      },
      {
        id: 'orchid',
        nameKey: 'skin.orchid.name',
        descKey: 'skin.orchid.desc',
        icon: 'orchid',
        light: {
          '--dat-surface': '#fdfbfe',
          '--dat-head-bg': 'linear-gradient(135deg,#f0e7fb 0%,#fbf6ff 60%,#fdfbfe 100%)',
          '--dat-banner':
            'radial-gradient(circle at 86% -18%,rgba(168,120,225,.36),transparent 58%),radial-gradient(circle at 6% 132%,rgba(244,190,220,.42),transparent 62%)',
          '--dat-border': 'rgba(168,120,225,.32)',
          '--dat-shadow': '0 1px 2px rgba(90,40,140,.07),0 12px 30px rgba(130,90,200,.18)',
          '--dat-radius': '15px',
          '--dat-title': '#4a2a72',
          '--dat-sub': '#6b5288',
          '--dat-muted': '#9a8fac',
          '--dat-icon': '#8b5cf6',
          '--dat-chip': 'rgba(168,120,225,.15)',
          '--dat-hover': 'rgba(168,120,225,.11)',
          '--dat-dot-2': '#8b5cf6',
          '--dat-dot-deep': '#e2679f',
          '--dat-dot-idle': '#d9cfe8',
        },
        dark: {
          '--dat-surface': '#171220',
          '--dat-head-bg': 'linear-gradient(135deg,#33204d 0%,#130f1c 100%)',
          '--dat-banner':
            'radial-gradient(circle at 86% -18%,rgba(190,150,255,.34),transparent 58%),radial-gradient(circle at 6% 132%,rgba(244,190,220,.24),transparent 62%)',
          '--dat-border': 'rgba(190,150,255,.30)',
          '--dat-shadow': '0 1px 2px rgba(0,0,0,.45),0 14px 34px rgba(0,0,0,.58)',
          '--dat-title': '#e9dcff',
          '--dat-sub': '#c3b0dd',
          '--dat-muted': '#9483ab',
          '--dat-icon': '#b18cff',
          '--dat-chip': 'rgba(190,150,255,.18)',
          '--dat-hover': 'rgba(190,150,255,.14)',
          '--dat-dot-2': '#b18cff',
          '--dat-dot-deep': '#f083b8',
          '--dat-dot-idle': '#574969',
        },
        decor: [
          { key: 'orchid', x: 208, y: -122, w: 130, rot: -6, opacity: 0.96 },
          { key: 'orchid', x: -58, y: 296, w: 150, rot: 6, opacity: 0.94 },
        ],
      },
    ];

    /** 只收自己认识的变量，值里不许出现能提前闭合声明的字符（DIY 皮肤是本地代码，仍然收一道）。 */
    function sanitizeSkinVars(raw) {
      const out = {};
      if (raw === null || typeof raw !== 'object') return out;
      for (const key of SKIN_VARS) {
        const value = raw[key];
        if (typeof value !== 'string') continue;
        const trimmed = value.trim();
        if (trimmed === '' || trimmed.length > 400) continue;
        if (/[;{}<>\\]/.test(trimmed)) continue;
        out[key] = trimmed;
      }
      return out;
    }

    function sanitizeSkin(raw) {
      if (raw === null || typeof raw !== 'object') return null;
      const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
      if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) return null;
      const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim().slice(0, 24) : id;
      const desc = typeof raw.desc === 'string' ? raw.desc.trim().slice(0, 40) : '';
      const icon = typeof raw.icon === 'string' && raw.icon.trim() !== '' ? raw.icon.trim() : 'tree';
      const iconSvg =
        typeof raw.iconSvg === 'string' && raw.iconSvg.trim().indexOf('<svg') === 0
          ? raw.iconSvg.trim().slice(0, 4000)
          : '';
      return {
        id,
        name,
        desc,
        icon,
        iconSvg,
        decor: sanitizeDecor(raw.decor),
        light: sanitizeSkinVars(raw.light),
        dark: sanitizeSkinVars(raw.dark),
      };
    }

    /**
     * 外框装饰：最多 4 张图，图可以是内置素材 key，也可以是自己的 data URI（PNG/WebP/SVG）。
     * 坐标是相对卡片左上角的像素，负值就是「冒出框外」。
     */
    function sanitizeDecor(raw) {
      if (!Array.isArray(raw)) return [];
      const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
      const number = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
      const out = [];
      for (const item of raw.slice(0, 4)) {
        if (item === null || typeof item !== 'object') continue;
        let src = '';
        if (typeof item.key === 'string' && Object.prototype.hasOwnProperty.call(SKIN_DECOR, item.key)) {
          src = SKIN_DECOR[item.key];
        } else if (
          typeof item.src === 'string' &&
          /^data:image\/(svg\+xml|png|webp|gif)[;,]/i.test(item.src.trim()) &&
          item.src.length <= 400000
        ) {
          src = item.src.trim();
        }
        if (src === '') continue;
        out.push({
          src,
          x: clamp(number(item.x, 0), -180, 340),
          y: clamp(number(item.y, 0), -180, 520),
          w: clamp(number(item.w, 100), 20, 280),
          rot: clamp(number(item.rot, 0), -60, 60),
          opacity: clamp(number(item.opacity, 1), 0.15, 1),
          flip: item.flip === true,
          anchor: item.anchor === 'bottom' ? 'bottom' : 'top',
        });
      }
      return out;
    }

    /** 内置皮肤 + 页面里通过 window.__DSH_AGENT_TREE_SKINS__ 注册的 DIY 皮肤。 */
    function getSkins() {
      const out = [];
      const seen = new Set();
      const push = (raw) => {
        const skin = sanitizeSkin(raw);
        if (skin === null || seen.has(skin.id)) return;
        seen.add(skin.id);
        // 内置皮肤的名字/说明走字典；DIY 皮肤用注册方自己给的 name/desc。
        if (raw && typeof raw.nameKey === 'string') skin.name = t(raw.nameKey);
        if (raw && typeof raw.descKey === 'string') skin.desc = t(raw.descKey);
        out.push(skin);
      };
      for (const raw of SKINS) push(raw);
      const extra =
        typeof window !== 'undefined' && Array.isArray(window.__DSH_AGENT_TREE_SKINS__)
          ? window.__DSH_AGENT_TREE_SKINS__
          : [];
      for (const raw of extra) push(raw);
      return out;
    }

    function skinCss(skins) {
      const blocks = [];
      for (const skin of skins) {
        const selector = '.dsh-agent-tree-root[data-skin=' + JSON.stringify(skin.id) + ']';
        const light = SKIN_VARS.filter((key) => skin.light[key] !== undefined)
          .map((key) => `${key}:${skin.light[key]}`)
          .join(';');
        if (light !== '') blocks.push(selector + '{' + light + '}');
        const dark = SKIN_VARS.filter((key) => skin.dark[key] !== undefined)
          .map((key) => `${key}:${skin.dark[key]}`)
          .join(';');
        if (dark !== '') blocks.push('body[data-ds-dark-theme] ' + selector + '{' + dark + '}');
      }
      return blocks.join('\n');
    }

    function ensureSkinStyles() {
      if (typeof document === 'undefined') return;
      const skins = getSkins();
      const css = skinCss(skins);
      const signature = skins.map((skin) => skin.id).join(',') + '|' + css.length;
      const tagId = JSON.stringify(SKIN_CSS_TAG);
      const stale = document.querySelector('style[data-plugin-css=' + tagId + ']');
      if (stale !== null && stale.getAttribute('data-skin-signature') === signature) return;
      if (stale !== null) stale.remove();
      const tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-plugin-agent-tree';
      tag.dataset.pluginCss = SKIN_CSS_TAG;
      tag.setAttribute('data-skin-signature', signature);
      tag.textContent = css;
      document.head.appendChild(tag);
    }

    function readSkinId() {
      try {
        const raw = window.localStorage.getItem(SKIN_KEY);
        if (typeof raw === 'string' && raw !== '') return raw;
      } catch (err) {
        /* localStorage 不可用：用默认皮肤 */
      }
      return 'default';
    }

    function saveSkinId(id) {
      try {
        window.localStorage.setItem(SKIN_KEY, id);
      } catch (err) {
        /* 忽略 */
      }
    }

    function resolveSkin(skins, id) {
      for (const skin of skins) {
        if (skin.id === id) return skin;
      }
      return skins[0];
    }

    // ------------------------------------------------------------ 检查更新

    /** `1.2.3` / `1.2.3-rc.1` → { core:[1,2,3], pre:'rc.1' }；不合法返回 null。 */
    function parseVersion(value) {
      if (typeof value !== 'string') return null;
      const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(value);
      if (!match) return null;
      return {
        core: [Number(match[1]), Number(match[2]), Number(match[3])],
        pre: match[4] || '',
      };
    }

    /** 预发布标识按 semver 比：数字段比大小，字母段按字典序（数字段 < 字母段）。 */
    function comparePrerelease(left, right) {
      if (left === right) return 0;
      if (left === '') return 1; // 正式版 > 预发布
      if (right === '') return -1;
      const a = left.split('.');
      const b = right.split('.');
      const length = Math.max(a.length, b.length);
      for (let index = 0; index < length; index += 1) {
        const x = a[index];
        const y = b[index];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        const xNum = /^\d+$/.test(x);
        const yNum = /^\d+$/.test(y);
        if (xNum && yNum) {
          if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
        } else if (xNum) {
          return -1;
        } else if (yNum) {
          return 1;
        } else if (x !== y) {
          return x < y ? -1 : 1;
        }
      }
      return 0;
    }

    /** 比较两个版本号；拿不到合法版本时按「一样新」处理，不误报有更新。 */
    function compareVersions(left, right) {
      const a = parseVersion(left);
      const b = parseVersion(right);
      if (!a || !b) return 0;
      for (let index = 0; index < 3; index += 1) {
        if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
      }
      return comparePrerelease(a.pre, b.pre);
    }

    function isNewerVersion(candidate, current) {
      return compareVersions(candidate, current) > 0;
    }

    /** 上次检查结果（只缓存最新版本号和时间，用来在按钮上留个「有新版本」的小点）。 */
    function readUpdateCache() {
      try {
        const raw = window.localStorage.getItem(UPDATE_KEY);
        if (typeof raw !== 'string' || raw === '') return null;
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object') return null;
        if (!parseVersion(parsed.latest)) return null;
        return { latest: parsed.latest, at: Number(parsed.at) || 0 };
      } catch (err) {
        /* localStorage 不可用或内容坏了：当成没查过 */
        return null;
      }
    }

    function saveUpdateCache(entry) {
      try {
        window.localStorage.setItem(UPDATE_KEY, JSON.stringify({ latest: entry.latest, at: entry.at }));
      } catch (err) {
        /* 忽略 */
      }
    }

    /** 「刚刚 / 3 分钟前 / 2 小时前」——检查时间的口语表达。 */
    function checkedAgoLabel(at, now) {
      if (!Number.isFinite(at) || at <= 0) return '';
      const diff = Math.max(0, now - at);
      if (diff < 60 * 1000) return t('time.justNow');
      const minutes = Math.floor(diff / 60000);
      if (minutes < 60) return t('time.minutesAgo', { count: minutes });
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return t('time.hoursAgo', { count: hours });
      return t('time.daysAgo', { count: Math.floor(hours / 24) });
    }

    /** 按钮的 tooltip：检查中 / 有新版 / 已最新 / 失败，各说各的。 */
    function updateButtonTitle(state, available) {
      if (!state || state.phase === 'checking') return t('update.checking');
      if (available) return t('update.available', { version: state.latest });
      if (state.phase === 'latest') return t('update.upToDate', { version: PLUGIN_VERSION });
      if (state.phase === 'error') return t('update.failed');
      return t('update.check');
    }

    // ------------------------------------------------------------------ 纯函数

    function hasSchedule(node) {
      return node && node.schedule !== undefined && node.schedule !== null;
    }

    function sortNodes(nodes) {
      nodes.sort(
        (a, b) =>
          nodeRank(b) - nodeRank(a) ||
          (WAIT_ORDER[b.waiting] ?? 9) - (WAIT_ORDER[a.waiting] ?? 9) ||
          (b.row.updatedAt || 0) - (a.row.updatedAt || 0),
      );
      for (const node of nodes) sortNodes(node.children);
      return nodes;
    }

    function isRunning(row, statuses) {
      const live = statuses && typeof statuses.get === 'function' ? statuses.get(row.id) : undefined;
      if (live && typeof live.running === 'boolean') return live.running;
      return row.running === true;
    }

    /** 会话最近有没有活动（别的实例的会话只能靠这个判断是否还在干活）。 */
    function recentlyActive(row, now, windowMs = INSTANCE_ACTIVE_WINDOW_MS) {
      const updatedAt = Number(row && row.updatedAt) || 0;
      return updatedAt > 0 && now - updatedAt <= windowMs;
    }

    /**
     * 别的实例里这一行要不要显示：有本地实时状态就听状态，没有就只看最近活动——
     * 旧会话（几小时前）会被滤掉，卡上只留在跑的 / 等你的。
     */
    function instanceRowLive(row, statuses, now) {
      if (!row) return false;
      const live = statuses && typeof statuses.get === 'function' ? statuses.get(row.id) : undefined;
      if (live && typeof live.running === 'boolean') {
        return live.running === true || waitingKind(statuses, row.id) !== undefined;
      }
      return recentlyActive(row, now);
    }

    /** 这个会话有没有在等你做判断：`question` / `approval` / `plan-review`。 */
    function waitingKind(statuses, sessionId) {
      const live = statuses && typeof statuses.get === 'function' ? statuses.get(sessionId) : undefined;
      const kind = live && live.pendingInteraction && live.pendingInteraction.kind;
      return WAIT[kind] ? kind : undefined;
    }

    /** 节点的排序权重：等你拍板 > 在跑 > 有定时任务 > 其它。 */
    function nodeRank(node) {
      if (node && node.waiting) return 3;
      if (node && node.active) return 2;
      if (hasSchedule(node)) return 1;
      return 0;
    }

    function baseName(path) {
      if (typeof path !== 'string' || path.length === 0) return '';
      const parts = path.split('/').filter(Boolean);
      return parts.length === 0 ? path : parts[parts.length - 1];
    }

    function workspaceLabel(ws) {
      if (!ws) return t('label.ungrouped');
      const title = typeof ws.title === 'string' ? ws.title.trim() : '';
      return title.length > 0 ? title : baseName(ws.path) || String(ws.workspaceId);
    }

    function shortTitle(row) {
      const title = (row.displayTitle || '').trim();
      return title.length > 0 ? title : row.id;
    }

    // ------------------------------------------------ 桌面浮窗：快照裁剪与发布
    //
    // 原生壳拿到的必须是「渲染一次卡片所需的全部数据」，但会话表本身很大
    // （每条会话带整份投影），所以这里只留卡片真正会读的字段：
    //   - tree：直接决定行与缩进；
    //   - sessions：只给「本机其它实例」那段用（buildInstances 读 title/parentId/updatedAt）；
    //   - statuses：只剩 running / pendingInteraction.kind。
    // 不传对话内容、不传文件路径之外的隐私字段。

    /** 卡片会读到的 DSH 主题变量：桌面壳照抄，颜色和页内完全一致。 */
    const DOCK_THEME_TOKENS = [
      '--dsw-alias-label-primary',
      '--dsw-alias-label-secondary',
      '--dsw-alias-label-tertiary',
      '--dsw-alias-bg-layer-1',
      '--dsw-alias-bg-layer-2',
      '--dsw-alias-interactive-bg-hover',
      '--dsw-alias-border-l1',
      '--dsw-alias-border-l2',
      '--dsw-alias-border-l3',
      '--dsw-alias-brand-primary',
      '--dsw-alias-state-success-primary',
      '--dsw-elevation-panel',
      '--dsw-font-family',
    ];

    /** 从页面的 body 上抄主题 token；拿不到就不给，桌面壳用自己的后备配色。 */
    function dockThemeTokens(doc = typeof document !== 'undefined' ? document : undefined) {
      const out = {};
      if (!doc || !doc.body || typeof getComputedStyle !== 'function') return out;
      const style = getComputedStyle(doc.body);
      for (const name of DOCK_THEME_TOKENS) {
        const value = style.getPropertyValue(name).trim();
        if (value !== '') out[name] = value;
      }
      return out;
    }

    /** 一行的渲染快照：只留卡片会读的字段（标题 / 父子 / 时间 / 模型 / 耗时 / 待办）。 */
    function dockRowSnapshot(row) {
      if (row === null || typeof row !== 'object') return undefined;
      // 只写有值的字段：JSON 里没有 undefined，桌面壳拿到的体积也更小。
      const out = { id: row.id };
      if (typeof row.displayTitle === 'string') out.displayTitle = row.displayTitle;
      if (typeof row.parentId === 'string') out.parentId = row.parentId;
      if (typeof row.origin === 'string') out.origin = row.origin;
      if (Number.isFinite(row.updatedAt)) out.updatedAt = row.updatedAt;
      if (typeof row.running === 'boolean') out.running = row.running;
      if (row.blank === true) out.blank = true;
      const projection = row.projectionValues;
      if (projection !== null && typeof projection === 'object') {
        const pruned = {};
        if (projection.modelSelection) pruned.modelSelection = projection.modelSelection;
        if (projection.subagentTiming) pruned.subagentTiming = projection.subagentTiming;
        if (projection.pendingInteraction) pruned.pendingInteraction = projection.pendingInteraction;
        if (Object.keys(pruned).length > 0) out.projectionValues = pruned;
      }
      return out;
    }

    function dockNodeSnapshot(node) {
      if (node === null || typeof node !== 'object') return node;
      const out = {
        kind: node.kind,
        row: dockRowSnapshot(node.row),
        active: node.active === true,
        children: (Array.isArray(node.children) ? node.children : []).map(dockNodeSnapshot),
      };
      if (node.waiting !== undefined) out.waiting = node.waiting;
      if (node.schedule) out.schedule = { count: node.schedule.count, nextAt: node.schedule.nextAt };
      return out;
    }

    /** 树里出现过的会话 id（含所有层的 row）。 */
    function dockTreeIds(tree, out = new Set()) {
      for (const group of (tree && Array.isArray(tree.groups) ? tree.groups : [])) {
        const walk = (nodes) => {
          for (const node of Array.isArray(nodes) ? nodes : []) {
            if (node && node.row && typeof node.row.id === 'string') out.add(node.row.id);
            if (node) walk(node.children);
          }
        };
        walk(group.items);
      }
      return out;
    }

    /**
     * 发布给宿主 / 原生壳的一帧。纯函数（除了读 document 上的主题），单测直接喂假数据。
     * 返回 null 表示「这帧没有可发布的东西」（比如还没拿到会话表）。
     */
    function dockPayload({ tree, processes, instances, sessions, statuses, mode, now = Date.now() }) {
      if (!tree || typeof tree !== 'object') return null;
      const all = (sessions && sessions.byId) || {};
      // 本机其它实例要用的会话：实例自己挂的 + 它们的直接子会话（buildInstances 只下钻一层）。
      const kept = new Set();
      for (const instance of Array.isArray(instances) ? instances : []) {
        for (const id of Array.isArray(instance && instance.sessionIds) ? instance.sessionIds : []) {
          if (all[id]) kept.add(id);
        }
      }
      for (const id of Object.keys(all)) {
        const parentId = all[id] && all[id].parentId;
        if (typeof parentId === 'string' && kept.has(parentId)) kept.add(id);
      }
      const byId = {};
      const ids = [];
      for (const id of kept) {
        const row = dockRowSnapshot(all[id]);
        if (row === undefined) continue;
        byId[id] = row;
        ids.push(id);
      }

      const statusEntries = [];
      const wanted = dockTreeIds(tree);
      for (const id of ids) wanted.add(id);
      const entries = statuses instanceof Map ? statuses.entries() : Object.entries(statuses || {});
      for (const [id, status] of entries) {
        if (!wanted.has(id) || status === null || typeof status !== 'object') continue;
        const entry = { running: status.running === true };
        if (status.pendingInteraction && typeof status.pendingInteraction === 'object') {
          entry.pendingInteraction = { kind: status.pendingInteraction.kind };
        }
        statusEntries.push([id, entry]);
      }

      return {
        v: 1,
        at: now,
        theme:
          typeof document !== 'undefined' && document.body && document.body.hasAttribute('data-ds-dark-theme')
            ? 'dark'
            : 'light',
        tokens: dockThemeTokens(),
        mode: mode === 'live' ? 'live' : 'poll',
        tree: {
          running: Number(tree.running) || 0,
          waiting: Number(tree.waiting) || 0,
          scheduled: Number(tree.scheduled) || 0,
          stats: tree.stats || { total: 0, subagents: 0, runningLive: 0 },
          groups: (Array.isArray(tree.groups) ? tree.groups : []).map((group) => ({
            id: String(group.id),
            label: group.label,
            items: (Array.isArray(group.items) ? group.items : []).map(dockNodeSnapshot),
          })),
        },
        processes: Array.isArray(processes) ? processes : [],
        instances: Array.isArray(instances) ? instances : [],
        sessions: { ids, byId },
        statuses: statusEntries,
      };
    }

    /** 桌面壳里不发布（它自己就是壳）；file:// 预览也不发。 */
    function dockPublisherDisabled() {
      if (typeof window === 'undefined') return true;
      if (window.__DSH_AGENT_TREE_DOCK__ === true) return true;
      try {
        return window.location !== undefined && window.location.protocol === 'file:';
      } catch (err) {
        return true;
      }
    }

    function durationMs(projectionValues, running, now) {
      const timing = projectionValues && projectionValues.subagentTiming;
      if (!timing) return 0;
      const settled = timing.settledMs || 0;
      if (!timing.active) return settled;
      const through = running ? now : timing.active.through || now;
      return settled + Math.max(0, through - (timing.active.since || through));
    }

    function formatDuration(ms) {
      if (!ms || ms < 1000) return '';
      const total = Math.floor(ms / 1000);
      if (total < 60) return `${total}s`;
      const minutes = Math.floor(total / 60);
      if (minutes < 60) return `${minutes}m${total % 60}s`;
      return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
    }

    /** `subagentTiming` 的兄弟投影：模型选择 → 卡片里那个小标签。 */
    function modelLabel(projectionValues) {
      const selection = projectionValues && projectionValues.modelSelection;
      if (!selection) return '';
      const chosen = selection.next || selection.lastUsed;
      if (!chosen || typeof chosen.model !== 'string') return '';
      let label = chosen.model;
      if (label.includes('/')) label = label.slice(label.lastIndexOf('/') + 1);
      label = label.replace(/^deepseek[-_]/, '').replace(/^anthropic[-_]/, '');
      if (label.length > 16) label = `${label.slice(0, 15)}…`;
      return label;
    }

    /** 定时任务：宿主返回的 catalog 条目 → `sessionId -> { count, nextAt }`。 */
    function toScheduleMap(entries) {
      const map = new Map();
      if (!Array.isArray(entries)) return map;
      for (const entry of entries) {
        if (!entry || entry.status !== 'active' || entry.sessionId === undefined) continue;
        const current = map.get(entry.sessionId) || { count: 0, nextAt: Number.POSITIVE_INFINITY };
        const at = Date.parse(entry.scheduledAt);
        map.set(entry.sessionId, {
          count: current.count + 1,
          nextAt: Number.isFinite(at) ? Math.min(current.nextAt, at) : current.nextAt,
        });
      }
      return map;
    }

    /**
     * 定时任务的行内标记：`mark` 放在标题前面当小闹钟，`label` 放在右侧当倒计时。
     * 倒计时已经到期（`now`）时 label 仍然给 `now`，mark 不消失——一眼就知道这行是循环任务。
     */
    function scheduleMark(scheduled, now) {
      if (scheduled === undefined || scheduled === null) return null;
      const label = countdownLabel(scheduled.nextAt, now);
      return {
        mark: '\u23f0',
        label,
        title: Number.isFinite(scheduled.nextAt)
          ? tn('schedule.titleNext', scheduled.count, {
              time: new Date(scheduled.nextAt).toLocaleString(),
            })
          : tn('schedule.title', scheduled.count),
      };
    }

    /** 距离下次触发还有多久，比如 `8m` / `2h` / `3d`。 */
    function countdownLabel(nextAt, now) {
      if (!Number.isFinite(nextAt)) return '';
      const diff = nextAt - now;
      if (diff <= 0) return 'now';
      const minutes = Math.round(diff / 60000);
      if (minutes < 1) return '<1m';
      if (minutes < 60) return `${minutes}m`;
      const hours = Math.round(minutes / 60);
      if (hours < 24) return `${hours}h`;
      return `${Math.round(hours / 24)}d`;
    }

    /** 外部进程已经跑了多久：秒 → `12m` / `1h3m`。 */
    function formatElapsed(seconds) {
      if (!seconds || seconds < 0) return '';
      if (seconds < 60) return `${Math.round(seconds)}s`;
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return `${minutes}m`;
      const hours = Math.floor(minutes / 60);
      return `${hours}h${minutes % 60}m`;
    }

    /**
     * 本机其它 dsh 实例：宿主半部用 `ps`+`lsof` 找到它们的端口和正在用的会话，
     * 这里把会话 id 对回本地会话表（共用同一个 `~/.dsh/sessions`，所以标题能拿到）。
     */
    function buildInstances(instances, sessions, statuses, now) {
      const list = Array.isArray(instances) ? instances : [];
      const byId = sessions && sessions.byId ? sessions.byId : {};
      const childIndex = childSessionsIndex(sessions);
      const out = [];
      for (const instance of list) {
        if (instance === null || typeof instance !== 'object') continue;
        const ports = Array.isArray(instance.ports) ? instance.ports.filter((port) => Number.isFinite(port)) : [];
        const ids = Array.isArray(instance.sessionIds) ? instance.sessionIds : [];
        const rows = [];
        let subagents = 0;
        for (const id of ids) {
          const row = byId[id];
          if (row === undefined) continue;
          // 别的端口里已经不工作的会话不显示，只留在跑的 / 等你的。
          if (!instanceRowLive(row, statuses, now)) continue;
          const children = (childIndex.get(id) || []).filter((childId) => {
            const child = byId[childId];
            return child !== undefined && instanceRowLive(child, statuses, now);
          });
          subagents += children.length;
          rows.push({
            id,
            title: shortTitle(row),
            waiting: waitingKind(statuses, id),
            updatedAt: Number(row.updatedAt) || 0,
            updatedLabel: formatElapsed(Math.max(0, Math.round((now - (Number(row.updatedAt) || now)) / 1000))),
            subagents: children.length,
            children: children.slice(0, 6).map((childId) => ({
              id: childId,
              title: shortTitle(byId[childId]),
              updatedAt: Number(byId[childId].updatedAt) || 0,
              updatedLabel: formatElapsed(
                Math.max(0, Math.round((now - (Number(byId[childId].updatedAt) || now)) / 1000)),
              ),
            })),
          });
        }
        rows.sort((left, right) => right.updatedAt - left.updatedAt);
        // 没有在干活的会话就连实例节点一起收掉，卡上只留活着的分支。
        if (rows.length === 0) continue;
        out.push({
          key: `inst:${instance.pid}`,
          pid: instance.pid,
          port: ports.length > 0 ? ports[0] : undefined,
          label: ports.length > 0 ? `dsh :${ports[0]}` : `dsh pid ${instance.pid}`,
          url: ports.length > 0 ? `http://127.0.0.1:${ports[0]}/` : '',
          waiting: rows.some((row) => row.waiting !== undefined),
          count: rows.length,
          subagents,
          unknown: ids.filter((id) => byId[id] === undefined).length,
          rows: rows.slice(0, 6),
        });
        if (out.length >= 4) break;
      }
      return out;
    }

    /** `sessions.byId` → `parentId -> [子会话 id]`，拿它数每个会话下挂了多少 subagent。 */
    function childSessionsIndex(sessions) {
      const index = new Map();
      const byId = sessions && sessions.byId ? sessions.byId : {};
      for (const id of Object.keys(byId)) {
        const row = byId[id];
        const parentId = row && row.parentId;
        if (typeof parentId !== 'string' || parentId === '') continue;
        const bucket = index.get(parentId);
        if (bucket === undefined) index.set(parentId, [id]);
        else bucket.push(id);
      }
      for (const bucket of index.values()) bucket.sort();
      return index;
    }

    /**
     * 建真树：workspace → 对话 → subagent（可递归）。
     * 只保留通往「活跃 / 有定时任务」节点的分支，所以卡永远小。
     *
     * node = { kind: 'conversation' | 'subagent', row, active, children, schedule? }
     * group = { id, label, items: node[] }
     */
    function selectActiveTree(sessionState, workspaceState, statuses, schedules) {
      const byId = (sessionState && sessionState.byId) || {};
      const ids =
        Array.isArray(sessionState && sessionState.ids) && sessionState.ids.length > 0
          ? sessionState.ids
          : Object.keys(byId);
      const rows = ids.map((id) => byId[id]).filter((row) => row !== undefined && !row.blank);

      const stats = { total: rows.length, subagents: 0, runningSnapshot: 0, runningLive: 0 };
      for (const row of rows) {
        if (row.origin === 'subagent') stats.subagents += 1;
        if (row.running === true) stats.runningSnapshot += 1;
        if (isRunning(row, statuses)) stats.runningLive += 1;
      }

      const workspaces = (workspaceState && workspaceState.items) || [];
      const workspaceOf = new Map();
      const workspaceById = new Map();
      for (const ws of workspaces) {
        if (!ws || ws.workspaceId === undefined) continue;
        workspaceById.set(ws.workspaceId, ws);
        for (const sessionId of ws.sessionIds || []) {
          if (!workspaceOf.has(sessionId)) workspaceOf.set(sessionId, ws.workspaceId);
        }
      }

      // 祖先链：根 → 自己（父不在 byId 就停在能到的最上层）
      const chainOf = (row) => {
        const chain = [];
        const seen = new Set();
        let current = row;
        while (current && !seen.has(current.id)) {
          seen.add(current.id);
          chain.unshift(current);
          const parentId = current.parentId;
          const parent = parentId && byId[parentId];
          current = parent && parent !== current ? parent : undefined;
        }
        return chain;
      };

      const groups = new Map();
      const ensureGroup = (workspaceId) => {
        let group = groups.get(workspaceId);
        if (!group) {
          group = {
            id: String(workspaceId),
            label: workspaceLabel(workspaceById.get(workspaceId)),
            items: [],
          };
          groups.set(workspaceId, group);
        }
        return group;
      };

      const conversationNodes = new Map(); // `${groupId}|${rowId}` -> node
      const subagentNodes = new Map(); // rowId -> node

      const ensureConversation = (group, row) => {
        const key = `${group.id}|${row.id}`;
        let node = conversationNodes.get(key);
        if (!node) {
          node = { kind: 'conversation', row, active: isRunning(row, statuses), children: [] };
          conversationNodes.set(key, node);
          group.items.push(node);
        }
        return node;
      };

      const ensureSubagent = (parent, group, row) => {
        let node = subagentNodes.get(row.id);
        if (!node) {
          node = { kind: 'subagent', row, active: isRunning(row, statuses), children: [] };
          subagentNodes.set(row.id, node);
          if (parent) parent.children.push(node);
          else group.items.push(node);
        }
        return node;
      };

      /** 把一条会话挂进树：顶层是对话就建对话节点，顶层是 subagent 就直挂 workspace。 */
      const attach = (row) => {
        const chain = chainOf(row);
        const top = chain[0];
        const workspaceId = workspaceOf.has(top.id)
          ? workspaceOf.get(top.id)
          : workspaceOf.has(row.id)
            ? workspaceOf.get(row.id)
            : '__ungrouped__';
        const group = ensureGroup(workspaceId);
        if (top.origin === 'subagent') {
          let parent = null;
          for (const link of chain) parent = ensureSubagent(parent, group, link);
          return subagentNodes.get(row.id) || parent;
        }
        const conversation = ensureConversation(group, top);
        let parent = conversation;
        for (const link of chain.slice(1)) parent = ensureSubagent(parent, group, link);
        return subagentNodes.get(row.id) || conversation;
      };

      const activeRows = rows.filter((row) => isRunning(row, statuses));
      for (const row of activeRows) attach(row);

      // 需要你判断的会话：可能已经不在跑（等输入），但必须出现在最上面
      const waitingNodes = new Set();
      for (const row of rows) {
        const kind = waitingKind(statuses, row.id);
        if (kind === undefined) continue;
        const node = attach(row);
        if (!node) continue;
        node.waiting = kind;
        waitingNodes.add(node);
      }

      // 定时任务（间歇式工作的会话）：不在跑也要列出来，标上倒计时
      const scheduleEntries = schedules instanceof Map ? schedules : new Map();
      const scheduledNodes = new Set();
      for (const [sessionId, info] of scheduleEntries) {
        const row = byId[sessionId];
        if (!row || row.blank) continue;
        const node = attach(row);
        if (!node) continue;
        node.schedule = info;
        scheduledNodes.add(node);
      }

      for (const group of groups.values()) sortNodes(group.items);

      const ordered = [];
      for (const ws of workspaces) {
        const group = groups.get(ws.workspaceId);
        if (group) ordered.push(group);
      }
      const ungrouped = groups.get('__ungrouped__');
      if (ungrouped) ordered.push(ungrouped);

      return {
        groups: ordered,
        running: activeRows.length,
        waiting: waitingNodes.size,
        scheduled: scheduledNodes.size,
        conversations: conversationNodes.size,
        stats,
      };
    }

    function readSavedPos() {
      try {
        const raw = window.localStorage.getItem(POS_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number') return parsed;
      } catch (err) {
        /* localStorage 不可用或内容坏了：用默认位置 */
      }
      return null;
    }

    function savePos(pos) {
      try {
        window.localStorage.setItem(POS_KEY, JSON.stringify(pos));
      } catch (err) {
        /* 忽略 */
      }
    }

    function ensureStyles() {
      if (typeof document === 'undefined') return;
      const tagId = OVERLAY_ID + '/styles/v3';
      // 热更新时把旧样式换掉，而不是直接 return，否则会用到上一版 CSS。
      const stale = document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']');
      if (stale) stale.remove();
      const tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-plugin-agent-tree';
      tag.dataset.pluginCss = tagId;
      tag.textContent = [
        /* ---------------- 动效 ---------------- */
        '@keyframes dshAgentTreePulse{0%,100%{opacity:.3}50%{opacity:1}}',
        '@keyframes dshAgentTreeBubbleIn{from{opacity:0;transform:translateY(3px) scale(.94)}to{opacity:1;transform:translateY(0) scale(1)}}',
        '@keyframes dshAgentTreeCardIn{from{opacity:0;transform:scale(.975)}to{opacity:1;transform:scale(1)}}',
        '@keyframes dshAgentTreeSpin{to{transform:rotate(360deg)}}',
        '.dsh-agent-tree-dot-run{animation:dshAgentTreePulse 1.2s ease-in-out infinite}',
        '.dsh-agent-tree-mini-row:hover{background:var(--dat-hover,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1)))}',
        /* ---------------- 展开态的卡片 ---------------- */
        '.dsh-agent-tree-card{position:relative;display:flex;flex-direction:column;border-radius:var(--dat-radius,14px);border:1px solid var(--dat-border,var(--dsw-alias-border-l2,rgba(127,127,127,.28)));background:var(--dat-surface,var(--dsw-alias-bg-layer-1,#fff));box-shadow:var(--dat-shadow,var(--dsw-elevation-panel,0 8px 28px rgba(0,0,0,.16)));color:var(--dat-text,var(--dsw-alias-label-primary,#111));overflow:hidden;font-family:var(--dsw-font-family,system-ui,-apple-system,"PingFang SC",sans-serif);animation:dshAgentTreeCardIn .16s ease-out}',
        /* 皮肤外框装饰：绝对定位在卡片外层，卡片盖在上面，所以只露出框外的部分 */
        '.dsh-agent-tree-decor-layer{position:absolute;inset:0;pointer-events:none;z-index:0}',
        '.dsh-agent-tree-decor{position:absolute;display:block;pointer-events:none;user-select:none;-webkit-user-drag:none;z-index:0}',
        /* 标题层：图标 + 插件名 + 状态副行，像 plugin dock 的窗口头 */
        '.dsh-agent-tree-head{display:flex;align-items:center;gap:8px;padding:7px 8px 6px 10px;cursor:grab;touch-action:none;border-bottom:1px solid var(--dat-border,var(--dsw-alias-border-l1,rgba(127,127,127,.16)));background-color:var(--dat-head-bg,transparent);background-image:var(--dat-banner,none);background-size:100% 100%;background-repeat:no-repeat}',
        '.dsh-agent-tree-head:active{cursor:grabbing}',
        '.dsh-agent-tree-head-icon{flex:none;display:flex;align-items:center;justify-content:center;width:18px;height:18px;color:var(--dat-icon,var(--dsw-alias-label-secondary,#61666b))}',
        '.dsh-agent-tree-head-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}',
        '.dsh-agent-tree-head-title{font-size:12px;font-weight:600;letter-spacing:.2px;color:var(--dat-title,var(--dsw-alias-label-primary,#0f1115));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dsh-agent-tree-head-sub{display:flex;align-items:center;gap:5px;min-width:0;font-size:9.5px;letter-spacing:.1px;color:var(--dat-muted,var(--dsw-alias-label-tertiary,#adb2b8));white-space:nowrap;overflow:hidden}',
        '.dsh-agent-tree-head-subtext{min-width:0;overflow:hidden;text-overflow:ellipsis}',
        /* 最小化按钮：无底色 ghost 图标，hover 才出现浅灰底 */
        '.dsh-agent-tree-minbtn{position:relative;flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin-left:1px;padding:0;border:0;border-radius:6px;background:none;color:var(--dat-muted,var(--dsw-alias-label-tertiary,#adb2b8));cursor:pointer;transition:background .14s ease,color .14s ease}',
        '.dsh-agent-tree-head>.dsh-agent-tree-minbtn{margin-left:-6px}'.replace('margin-left:-6px','margin-left:-6px'),
        '.dsh-agent-tree-head>.dsh-agent-tree-minbtn:first-of-type{margin-left:-2px}',
        '.dsh-agent-tree-minbtn:hover{background:var(--dat-hover,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12)));color:var(--dat-sub,var(--dsw-alias-label-secondary,#61666b))}',
        '.dsh-agent-tree-minbtn:active{background:var(--dat-hover,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16)))}',
        '.dsh-agent-tree-minbtn:focus-visible,.dsh-agent-tree-pill:focus-visible{outline:2px solid rgba(65,118,230,.9);outline-offset:2px}',
        /* 检查更新：转圈 + 有新版本时右上角一个小点 */
        '.dsh-agent-tree-minbtn.is-busy svg{animation:dshAgentTreeSpin .85s linear infinite}',
        '.dsh-agent-tree-updot{position:absolute;top:4px;right:4px;width:5px;height:5px;border-radius:999px;background:var(--dat-dot-2,var(--dsw-alias-brand-primary,#4d6bfe));box-shadow:0 0 0 1.5px var(--dat-surface,var(--dsw-alias-bg-layer-1,#fff))}',
        /* ---------------- 收起态：圆头圆脑的胶囊 ---------------- */
        '.dsh-agent-tree-pill{display:flex;align-items:center;gap:6px;height:34px;max-width:340px;padding:0 8px 0 9px;border-radius:999px;border:1px solid var(--dat-border,var(--dsw-alias-border-l2,rgba(127,127,127,.28)));background:var(--dat-pill-bg,var(--dat-surface,var(--dsw-alias-bg-layer-1,#fff)));box-shadow:var(--dat-shadow,var(--dsw-elevation-panel,0 4px 16px rgba(0,0,0,.14)));color:var(--dat-text,var(--dsw-alias-label-primary,#111));font-family:var(--dsw-font-family,system-ui,-apple-system,"PingFang SC",sans-serif);font-size:11.5px;line-height:1;font-weight:600;letter-spacing:.2px;cursor:grab;touch-action:none;user-select:none;transition:box-shadow .16s ease,transform .16s ease,background .16s ease;animation:dshAgentTreeBubbleIn .18s cubic-bezier(.22,.8,.34,1)}',
        '.dsh-agent-tree-pill:hover{transform:translateY(-1px);background:var(--dat-hover,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1)));box-shadow:0 2px 4px rgba(0,0,0,.05),0 10px 26px rgba(0,0,0,.18)}',
        '.dsh-agent-tree-pill:active{cursor:grabbing;transform:translateY(0);box-shadow:var(--dsw-elevation-panel,0 4px 16px rgba(0,0,0,.14))}',
        '.dsh-agent-tree-pill-glyph{flex:none;display:flex;align-items:center;color:var(--dat-icon,var(--dsw-alias-label-secondary,#61666b))}',
        '.dsh-agent-tree-pill-name{flex:0 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:11.5px;color:var(--dat-title,var(--dsw-alias-label-primary,#111))}',
        '.dsh-agent-tree-pill-chip{display:inline-flex;align-items:center;gap:3px;flex:none;height:19px;padding:0 6px 0 5px;border-radius:999px;background:var(--dat-chip,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1)));color:var(--dat-sub,var(--dsw-alias-label-secondary,#61666b));font-size:10px;font-weight:600;font-variant-numeric:tabular-nums;line-height:1}',
        '.dsh-agent-tree-pill-chip svg{flex:none;display:block}',
        '.dsh-agent-tree-pill-agents{color:var(--dat-ok,var(--dsw-alias-state-success-primary,#138a63))}',
        '.dsh-agent-tree-pill-wait{color:var(--dat-wait-strong,var(--dat-wait,#b45309));background:var(--dat-wait-soft,rgba(217,119,6,.14))}',
        '.dsh-agent-tree-pill-chevron{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:999px;color:var(--dat-muted,var(--dsw-alias-label-tertiary,#adb2b8));opacity:.65;transition:opacity .14s ease,transform .14s ease,background .14s ease}',
        '.dsh-agent-tree-pill:hover .dsh-agent-tree-pill-chevron{opacity:1;background:var(--dat-chip,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1)));transform:translateY(-1px)}',
        /* 换肤面板：在标题层下面展开，不脱离文档流，卡片 overflow:hidden 也不会裁掉 */
        '.dsh-agent-tree-skinpanel{display:flex;flex-direction:column;gap:2px;padding:4px 6px 6px;border-bottom:1px solid var(--dat-border,var(--dsw-alias-border-l1,rgba(127,127,127,.16)));animation:dshAgentTreeBubbleIn .14s ease-out}',
        '.dsh-agent-tree-skinitem{display:flex;align-items:center;gap:7px;padding:4px 6px;border:0;border-radius:7px;background:none;cursor:pointer;text-align:left;font-family:inherit;font-size:10.5px;line-height:1.2;color:var(--dat-sub,var(--dsw-alias-label-secondary,#61666b))}',
        '.dsh-agent-tree-skinitem:hover{background:var(--dat-hover,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1)));color:var(--dat-title,var(--dsw-alias-label-primary,#0f1115))}',
        '.dsh-agent-tree-skinitem.is-active{font-weight:600;color:var(--dat-title,var(--dsw-alias-label-primary,#0f1115))}',
        '.dsh-agent-tree-skinswatch{flex:none;width:14px;height:14px;border-radius:999px;border:1px solid var(--dat-border,var(--dsw-alias-border-l2,rgba(127,127,127,.28)))}',
        '.dsh-agent-tree-skindesc{margin-left:auto;padding-left:10px;font-size:9px;font-weight:400;color:var(--dat-muted,var(--dsw-alias-label-tertiary,#adb2b8))}',
        '.dsh-agent-tree-skincheck{flex:none;display:inline-flex;color:var(--dat-icon,var(--dsw-alias-label-secondary,#61666b))}',
        '.dsh-agent-tree-skinicon{display:inline-flex;align-items:center;justify-content:center;width:100%;height:100%}',
        '.dsh-agent-tree-skinicon svg{width:100%;height:100%;display:block}',
        /* 检查更新面板：同样是标题层下面的 in-flow 一行，卡片 overflow:hidden 也不会裁掉 */
        '.dsh-agent-tree-updatepanel{display:flex;flex-direction:column;gap:6px;padding:8px 10px 9px;border-bottom:1px solid var(--dat-border,var(--dsw-alias-border-l1,rgba(127,127,127,.16)));animation:dshAgentTreeBubbleIn .14s ease-out}',
        '.dsh-agent-tree-uprow{display:flex;align-items:center;gap:6px;min-width:0}',
        '.dsh-agent-tree-uptitle{font-size:10.5px;font-weight:600;color:var(--dat-title,var(--dsw-alias-label-primary,#0f1115));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dsh-agent-tree-upnote{font-size:9px;line-height:1.5;color:var(--dat-muted,var(--dsw-alias-label-tertiary,#adb2b8))}',
        '.dsh-agent-tree-uprow .dsh-agent-tree-upnote{margin-left:auto;padding-left:8px;white-space:nowrap}',
        '.dsh-agent-tree-upspin{flex:none;display:inline-flex;color:var(--dat-icon,var(--dsw-alias-label-secondary,#61666b));animation:dshAgentTreeSpin .85s linear infinite}',
        '.dsh-agent-tree-upok{flex:none;display:inline-flex;color:var(--dat-ok,var(--dsw-alias-state-success-primary,#138a63))}',
        '.dsh-agent-tree-upcmd{display:flex;align-items:center;gap:6px;min-width:0;padding:4px 5px 4px 7px;border-radius:7px;background:var(--dat-chip,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1)))}',
        '.dsh-agent-tree-upcmd code{flex:1;min-width:0;overflow-x:auto;scrollbar-width:none;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:9px;line-height:1.5;color:var(--dat-text,var(--dsw-alias-label-primary,#0f1115));white-space:nowrap}',
        '.dsh-agent-tree-upcopy{flex:none;border:0;border-radius:5px;padding:2px 6px;background:var(--dat-surface,var(--dsw-alias-bg-layer-1,#fff));color:var(--dat-sub,var(--dsw-alias-label-secondary,#61666b));font-family:inherit;font-size:9px;font-weight:600;line-height:1.4;cursor:pointer}',
        '.dsh-agent-tree-upcopy:hover{color:var(--dat-title,var(--dsw-alias-label-primary,#0f1115));background:var(--dat-hover,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12)))}',
        '.dsh-agent-tree-upactions{display:flex;align-items:center;justify-content:space-between;gap:8px}',
        '.dsh-agent-tree-uplink{font-size:9px;font-weight:600;text-decoration:none;color:var(--dat-dot-2,var(--dsw-alias-brand-primary,#4d6bfe))}',
        '.dsh-agent-tree-uplink:hover{text-decoration:underline}',
        /* ---------------- foot 模式：主区里的一整页（像 Settings 页） ---------------- */
        '.dsh-agent-tree-page-host{background:var(--dsw-alias-bg-base,transparent)}',
        '.dsh-agent-tree-page{flex:1 1 auto;width:100%;height:100%;min-height:0;border:0;border-radius:0;background:transparent;box-shadow:none;animation:none;overflow:hidden}',
        '.dsh-agent-tree-page .dsh-agent-tree-head{cursor:default;padding:10px 12px 9px 14px}',
        '.dsh-agent-tree-page .dsh-agent-tree-rows{flex:1 1 auto;min-height:0;max-height:none}',
        '.dsh-agent-tree-page .dsh-agent-tree-mini-row{padding-left:16px}',
        /* ---------------- 侧栏底部入口（foot 模式） ----------------
           有「设置」触发行时，行/按钮/文字的类名从它现抄（和 tether 一样），
           下面这套只在抄不到参照行时兜底。 */
        '.dsh-agent-tree-foot-row{flex:none;display:flex;align-items:center;width:100%;min-width:0}',
        '.dsh-agent-tree-foot{position:relative;box-sizing:border-box;flex:1 1 auto;display:flex;align-items:center;gap:8px;min-width:0;height:36px;margin:0;padding:6px;border:0;border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;line-height:22px;text-align:left;cursor:pointer}',
        '.dsh-agent-tree-foot:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
        '.dsh-agent-tree-foot-icon{flex:none;display:inline-flex;align-items:center;justify-content:center}',
        '.dsh-agent-tree-foot-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dsh-agent-tree-foot-badge{flex:none;margin-left:auto;min-width:14px;height:14px;padding:0 3px;border-radius:999px;font-size:8px;font-weight:700;line-height:14px;text-align:center;font-variant-numeric:tabular-nums;color:#fff}',
        '.dsh-agent-tree-foot-badge.is-wait{background:var(--dat-wait,#d97706)}',
        '.dsh-agent-tree-foot-badge.is-run{background:var(--dat-ok,var(--dsw-alias-state-success-primary,#138a63))}',
        '.dsh-agent-tree-foot-badge.is-sched{background:var(--dat-muted,var(--dsw-alias-label-tertiary,#adb2b8));color:var(--dsw-alias-label-primary,#0f1115)}',
        '[data-sidebar-collapsed] .dsh-agent-tree-foot{flex:none;width:36px;height:36px;padding:0;gap:2px;justify-content:center}',
        '[data-sidebar-collapsed] .dsh-agent-tree-foot-label{display:none}',
        '[data-sidebar-collapsed] [data-dsh-agent-tree="foot-row"] button{position:relative;overflow:visible}',
        '[data-sidebar-collapsed] .dsh-agent-tree-foot-badge{position:absolute;top:1px;right:1px;margin:0;min-width:12px;height:12px;padding:0 3px;font-size:8px;line-height:12px}',
        '@media (prefers-reduced-motion:reduce){.dsh-agent-tree-pill,.dsh-agent-tree-card,.dsh-agent-tree-dot-run,.dsh-agent-tree-skinpanel,.dsh-agent-tree-updatepanel{animation:none!important;transition:none!important}.dsh-agent-tree-minbtn.is-busy svg,.dsh-agent-tree-upspin{animation:none!important}}',
      ].join('');
      document.head.appendChild(tag);
    }

    let clientCtx = null;

    // ---------------------------------------------------------------- 组件

    function useNow() {
      const [now, setNow] = React.useState(() => Date.now());
      React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), POLL_MS);
        return () => clearInterval(timer);
      }, []);
      return now;
    }

    function Dot({ color, active }) {
      return h('span', {
        className: active ? 'dsh-agent-tree-dot-run' : undefined,
        style: {
          width: 6,
          height: 6,
          borderRadius: 999,
          flex: 'none',
          display: 'inline-block',
          background: active ? color : DOT.idle,
        },
      });
    }

    /** 收起成胶囊的「最小化」小横杠。矢量画，比字符清晰。 */
    function MinusIcon({ size = 11 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 12 12',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M3.4 6h5.2',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
        }),
      );
    }

    /** 关闭（页面头）：一条 ×。 */
    function CloseIcon({ size = 11 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 12 12', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', {
          d: 'M3.1 3.1l5.8 5.8M8.9 3.1L3.1 8.9',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
      );
    }

    /** 「收进侧栏」：一条左边栏 + 一块内容。 */
    function SidebarIcon({ size = 11 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 12 12', 'aria-hidden': 'true', style: { display: 'block' } },
        h('rect', {
          x: 1.6,
          y: 1.8,
          width: 8.8,
          height: 8.4,
          rx: 1.6,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
        }),
        h('path', { d: 'M4.6 1.8v8.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
      );
    }

    /** 「浮在页面上」：两层错开的矩形。 */
    function FloatIcon({ size = 11 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 12 12', 'aria-hidden': 'true', style: { display: 'block' } },
        h('rect', {
          x: 1.4,
          y: 3.2,
          width: 6.4,
          height: 5.6,
          rx: 1.2,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          opacity: 0.55,
        }),
        h('rect', {
          x: 4.2,
          y: 1.8,
          width: 6.4,
          height: 5.6,
          rx: 1.2,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
        }),
      );
    }

    /** 品牌小图标：插件 icon 的单色版——左边一个根节点，右边挂三个子节点。 */
    function TreeIcon({ size = 15 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('circle', { cx: 2.9, cy: 8, r: 1.35, stroke: 'currentColor', strokeWidth: 1.15 }),
        h('path', {
          d: 'M4.35 8h1.5M5.85 3.7v8.6M5.85 3.7h1.9M5.85 8h1.9M5.85 12.3h1.9',
          stroke: 'currentColor',
          strokeWidth: 1.15,
          strokeLinecap: 'round',
        }),
        h('circle', { cx: 9.45, cy: 3.7, r: 1.3, stroke: 'currentColor', strokeWidth: 1.15 }),
        h('circle', { cx: 9.45, cy: 8, r: 1.3, stroke: 'currentColor', strokeWidth: 1.15 }),
        h('circle', { cx: 9.45, cy: 12.3, r: 1.3, stroke: 'currentColor', strokeWidth: 1.15 }),
      );
    }

    /** 胶囊里的「agent 数」单色机器人。 */
    function RobotIcon({ size = 12 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 12 12',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('rect', { x: 1.9, y: 4.1, width: 8.2, height: 5.7, rx: 1.8, stroke: 'currentColor', strokeWidth: 1.15 }),
        h('path', { d: 'M6 4.1V2.3', stroke: 'currentColor', strokeWidth: 1.15, strokeLinecap: 'round' }),
        h('circle', { cx: 6, cy: 1.7, r: 0.62, fill: 'currentColor' }),
        h('circle', { cx: 4.3, cy: 6.6, r: 0.75, fill: 'currentColor' }),
        h('circle', { cx: 7.7, cy: 6.6, r: 0.75, fill: 'currentColor' }),
      );
    }

    /** 胶囊里的「定时数」单色闹钟。 */
    function ClockIcon({ size = 12 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 12 12',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('circle', { cx: 6, cy: 6.2, r: 4.1, stroke: 'currentColor', strokeWidth: 1.15 }),
        h('path', {
          d: 'M6 3.8v2.6l1.7 1.05',
          stroke: 'currentColor',
          strokeWidth: 1.15,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    /** 樱花皮肤的花瓣图标（5 瓣带缺口，线稿）。 */
    function SakuraIcon({ size = 15 }) {
      const petal = h('path', {
        d: 'M8 7.7C6.35 7.15 5.7 5.6 6.15 4.35 6.4 3.65 6.95 3.2 7.35 2.7L8 3.3l.65-.6c.4.5.95.95 1.2 1.65.45 1.25-.2 2.8-1.85 3.35Z',
        stroke: 'currentColor',
        strokeWidth: 0.95,
        strokeLinejoin: 'round',
      });
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        [0, 72, 144, 216, 288].map((deg, index) =>
          h('g', { key: `p${index}`, transform: `rotate(${deg} 8 8)` }, petal),
        ),
        h('circle', { cx: 8, cy: 8, r: 0.95, fill: 'currentColor' }),
      );
    }

    /** 鲸鱼娘皮肤的鲸鱼图标（单色线稿：圆头 + 尾鳍 + 喷水）。 */
    function WhaleIcon({ size = 15 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M2.5 9.9c0-2 1.95-3.6 4.4-3.6 2 0 3.55.9 4.2 2.25l2.55-1.45c.24-.14.55.03.55.3v4.1c0 .27-.31.44-.55.3L11.1 10.35C10.45 11.7 8.9 12.6 6.9 12.6c-2.45 0-4.4-1.6-4.4-3.6Z',
          stroke: 'currentColor',
          strokeWidth: 0.95,
          strokeLinejoin: 'round',
        }),
        h('circle', { cx: 5.2, cy: 9.5, r: 0.55, fill: 'currentColor' }),
        h('path', {
          d: 'M5.8 5.2c-.5-.5-.7-1.2-.5-1.9',
          stroke: 'currentColor',
          strokeWidth: 0.8,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M7.2 4.8c-.35-.45-.45-1-.3-1.55',
          stroke: 'currentColor',
          strokeWidth: 0.8,
          strokeLinecap: 'round',
        }),
      );
    }

    /** 鲸鱼娘·小姑娘：头发轮廓 + 两只眼睛 + 侧边小鲸鱼尾巴。 */
    function WhaleGirlIcon({ size = 15 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 15 15', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', {
          d: 'M3.1 8.2C3.1 5 5.3 2.8 7.5 2.8s4.4 2.2 4.4 5.4c0 1.9-.8 3.3-2 4H5.1c-1.2-.7-2-2.1-2-4Z',
          stroke: 'currentColor',
          strokeWidth: 1.15,
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M6.2 7.1c-.9-.6-1.8-1.6-2-2.6.9.3 1.8.9 2.4 1.7M8.8 7.1c.9-.6 1.8-1.6 2-2.6-.9.3-1.8.9-2.4 1.7',
          stroke: 'currentColor',
          strokeWidth: 0.85,
          strokeLinecap: 'round',
          opacity: 0.75,
        }),
        h('circle', { cx: 6.1, cy: 8.5, r: 0.72, fill: 'currentColor' }),
        h('circle', { cx: 8.9, cy: 8.5, r: 0.72, fill: 'currentColor' }),
        h('path', {
          d: 'M11.9 4.6c.9-.9 2-1.1 2.7-.5-.6.4-.8 1-.5 1.6-.9.2-1.7-.2-2.2-1.1Z',
          fill: 'currentColor',
          opacity: 0.9,
        }),
      );
    }

    /** 竹林：两根竹竿 + 几笔竹叶。 */
    function BambooIcon({ size = 15 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 15 15', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M5.4 13.4V2.6M9.6 13.4V4.6', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round' }),
        h('path', { d: 'M4 6.6h2.8M4 9.9h2.8M8.2 8.2h2.8M8.2 11.2h2.8', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', opacity: 0.55 }),
        h('path', {
          d: 'M5.4 5.2c-1.7-.2-2.9-1.1-3.4-2.6 1.7 0 3 .7 3.9 2M9.6 7c1.7-.3 2.8-1.3 3.2-2.8-1.7.1-3 .9-3.8 2.2',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    /** 兰花：五瓣小花 + 两片细长兰叶。 */
    function OrchidIcon({ size = 15 }) {
      const petals = [0, 72, 144, 216, 288].map((deg) =>
        h('ellipse', {
          key: deg,
          cx: 7.6,
          cy: 4.5,
          rx: 1.5,
          ry: 2.5,
          fill: 'currentColor',
          transform: `rotate(${deg} 7.6 7.6)`,
        }),
      );
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 15 15', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' } },
        ...petals,
        h('circle', { cx: 7.6, cy: 7.6, r: 1.15, fill: 'currentColor', opacity: 0.45 }),
        h('path', {
          d: 'M7.6 9.2c-2.4.1-4.2 1.2-5.2 3.1 2.2.5 4-.1 5.2-1.5M7.9 9.4c2.3.4 3.9 1.7 4.6 3.7-2.1.2-3.8-.6-4.7-2',
          stroke: 'currentColor',
          strokeWidth: 1,
          strokeLinecap: 'round',
          fill: 'none',
          opacity: 0.8,
        }),
      );
    }

    /** 换肤按钮的「T 恤」图标：皮肤 = 换衣服，比画笔更直白。 */
    function PaletteIcon({ size = 11 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 12 12',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M4.2 2.5 6 1.6c.35.55.85.55 1.2 0l1.8.9 1.5 1.55-.95.85-.65-.5v5.7c0 .4-.3.7-.7.7H5.1c-.4 0-.7-.3-.7-.7V4.35l-.65.5-.95-.85 1.4-1.5Z',
          stroke: 'currentColor',
          strokeWidth: 1.05,
          strokeLinejoin: 'round',
          strokeLinecap: 'round',
        }),
      );
    }

    /** 检查更新的转圈图标：两段圆弧 + 箭头，检查中整颗 icon 会转。 */
    function RefreshIcon({ size = 11 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 12 12',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M1.5 6a4.5 4.5 0 0 1 4.5-4.5c1.3 0 2.5.55 3.37 1.37L10.5 4',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M10.5 1.5v2.5H8',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M10.5 6a4.5 4.5 0 0 1-4.5 4.5c-1.3 0-2.5-.55-3.37-1.37L1.5 8',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M1.5 10.5V8H4',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    function CheckIcon({ size = 12 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 12 12',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M2.6 6.3 4.9 8.6 9.4 3.6',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    /** 按皮肤画 icon：树 / 樱花 / 鲸鱼，或者 DIY 时直接给的 <svg> 字符串。 */
    function SkinGlyph({ skin, size = 15 }) {
      const icon = skin && skin.icon ? skin.icon : 'tree';
      if (skin && typeof skin.iconSvg === 'string' && skin.iconSvg !== '') {
        return h('span', {
          className: 'dsh-agent-tree-skinicon',
          style: { width: size, height: size },
          dangerouslySetInnerHTML: { __html: skin.iconSvg },
        });
      }
      if (icon === 'sakura') return h(SakuraIcon, { size });
      if (icon === 'whale') return h(WhaleIcon, { size });
      if (icon === 'whale-girl') return h(WhaleGirlIcon, { size });
      if (icon === 'bamboo') return h(BambooIcon, { size });
      if (icon === 'orchid') return h(OrchidIcon, { size });
      if (icon === 'robot') return h(RobotIcon, { size });
      if (icon === 'clock') return h(ClockIcon, { size });
      return h(TreeIcon, { size });
    }

    /** 换肤面板里的小色块：一半是皮肤的 icon 色，一半是它的表面色。 */
    function skinSwatch(skin) {
      const icon = (skin && skin.light && skin.light['--dat-icon']) || '';
      const dot = (skin && skin.light && (skin.light['--dat-dot-2'] || skin.light['--dat-dot-deep'])) || '';
      const surface = (skin && skin.light && skin.light['--dat-surface']) || '';
      const primary = icon || dot || 'var(--dsw-alias-label-tertiary, #adb2b8)';
      const back = surface || 'var(--dsw-alias-bg-layer-1, #fff)';
      return `linear-gradient(135deg, ${primary} 0%, ${primary} 46%, ${back} 54%, ${back} 100%)`;
    }

    /** 胶囊右侧的「点开」小箭头。 */
    function ChevronIcon({ direction = 'up', size = 12 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 12 12',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: direction === 'up' ? 'M2.6 7.4 6 4l3.4 3.4' : 'M2.6 4.6 6 8l3.4-3.4',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    function clampSpan(text, style) {
      return h(
        'span',
        {
          style: {
            minWidth: 0,
            flex: 1,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            ...style,
          },
        },
        text,
      );
    }

    function glyph(text) {
      return h(
        'span',
        {
          style: {
            flex: 'none',
            fontFamily: GLYPH_FONT,
            fontSize: 9.5,
            lineHeight: '12px',
            color: 'var(--dsw-alias-border-l3, #b9bcc2)',
            whiteSpace: 'pre',
            letterSpacing: 0,
          },
        },
        text,
      );
    }

    /** 每行左侧的模型小标签。 */
    function ModelChip({ text, inherited }) {
      if (!text) return null;
      return h(
        'span',
        {
          title: inherited ? t('model.inherited', { model: text }) : t('model.title', { model: text }),
          style: {
            flex: 'none',
            maxWidth: 68,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontFamily: GLYPH_FONT,
            fontSize: 8,
            lineHeight: '12px',
            padding: '0 3px',
            borderRadius: 3,
            color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
            background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))',
          },
        },
        text,
      );
    }

    /** 「等你拍板」的小徽标：琥珀色 `待答` / `待批` / `待审`。 */
    /** 定时 / 循环任务的小闹钟。 */
    function AlarmMark({ title }) {
      return h(
        'span',
        {
          title,
          style: {
            flex: 'none',
            fontSize: 9,
            lineHeight: 1,
            opacity: 0.75,
            color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
          },
        },
        '\u23f0',
      );
    }

    function WaitBadge({ kind }) {
      const info = WAIT[kind];
      if (!info) return null;
      return h(
        'span',
        {
          title: t(info.titleKey),
          style: {
            flex: 'none',
            fontSize: 8.5,
            fontWeight: 600,
            lineHeight: 1,
            padding: '1px 3px',
            borderRadius: 3,
            color: info.color,
            border: '1px solid var(--dat-wait-border, rgba(217,119,6,.33))',
            background: 'var(--dat-wait-soft, rgba(217,119,6,.14))',
          },
        },
        t(info.badgeKey),
      );
    }

    function MiniInner({ tree, onOpen, mode, processes, instances, sessions, statuses, variant = 'dock' }) {
      useLocaleRevision();
      const isPage = variant === 'page';
      const [manualCollapsed, setManualCollapsed] = React.useState(null);
      const collapsed = isPage
        ? false
        : manualCollapsed === null
          ? tree.running === 0 && tree.scheduled === 0 && tree.waiting === 0
          : manualCollapsed;

      React.useEffect(() => {
        if (!isPage) return undefined;
        const onKeyDown = (event) => {
          if (event.key === 'Escape' || event.key === 'Esc') {
            event.preventDefault();
            closePage();
          }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [isPage]);
      const [collapsedNodes, setCollapsedNodes] = React.useState({});
      const [skinId, setSkinId] = React.useState(() => readSkinId());
      const [skinMenuOpen, setSkinMenuOpen] = React.useState(false);
      const [updateCheck, setUpdateCheck] = React.useState(() => {
        const cache = readUpdateCache();
        return {
          phase: 'idle',
          latest: cache ? cache.latest : '',
          checkedAt: cache ? cache.at : 0,
          error: '',
        };
      });
      const [updatePanelOpen, setUpdatePanelOpen] = React.useState(false);
      const [updateCopied, setUpdateCopied] = React.useState(false);
      const updateAbortRef = React.useRef(null);
      const updateRequestRef = React.useRef(0);
      const skins = getSkins();
      const skin = resolveSkin(skins, skinId);
      const skinSignature = skins.map((item) => item.id).join(',');
      const now = useNow();

      // ---- 桌面浮窗：把当前这一帧发布给宿主，原生壳拉走后用同一套 MiniInner 渲染 ----
      // 只有页内卡发布；桌面壳自己也挂 MiniInner，但由 dockPublisherDisabled() 挡住。
      // 原生壳最近 15 秒来拉过，宿主就在响应里回 dock:true，这里才提高到 1 秒一帧。
      const dockFrameRef = React.useRef(null);
      dockFrameRef.current = { tree, processes, instances, sessions, statuses, mode };
      const dockOpenRef = React.useRef(onOpen);
      dockOpenRef.current = onOpen;

      React.useEffect(() => {
        if (dockPublisherDisabled()) return undefined;
        let alive = true;
        let timer = null;
        let lastBody = '';
        const schedule = (ms) => {
          if (!alive) return;
          timer = window.setTimeout(tick, ms);
        };
        const runAction = (action) => {
          if (!action || action.action !== 'open' || typeof action.id !== 'string') return;
          try {
            dockOpenRef.current(action.id);
          } catch (err) {
            console.warn('[dsh-agent-tree] dock open failed:', err);
          }
        };
        const tick = async () => {
          timer = null;
          if (!alive) return;
          let payload;
          try {
            payload = dockPayload(dockFrameRef.current);
          } catch (err) {
            payload = null;
          }
          if (payload === null) return schedule(DOCK_IDLE_PUBLISH_MS);
          let text;
          try {
            text = JSON.stringify(payload);
          } catch (err) {
            return schedule(DOCK_IDLE_PUBLISH_MS);
          }
          const changed = text !== lastBody;
          const body = changed ? text : JSON.stringify({ v: 1, unchanged: true, at: payload.at });
          let next = DOCK_IDLE_PUBLISH_MS;
          try {
            const response = await fetch(DOCK_STATE_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body,
              cache: 'no-store',
            });
            if (response.ok) {
              const data = await response.json();
              const online = data !== null && typeof data === 'object' && data.dock === true;
              if (changed) lastBody = text;
              if (Array.isArray(data.actions)) for (const action of data.actions) runAction(action);
              next = online ? DOCK_PUBLISH_MS : DOCK_IDLE_PUBLISH_MS;
            }
          } catch (err) {
            /* DSH 宿主暂时不可达：退到低频，页面本身不受影响 */
          }
          schedule(next);
        };
        schedule(DOCK_PUBLISH_MS);
        return () => {
          alive = false;
          if (timer !== null) window.clearTimeout(timer);
        };
      }, []);

      React.useEffect(() => {
        ensureSkinStyles();
      }, [skinSignature]);

      React.useEffect(() => {
        if (!skinMenuOpen && !updatePanelOpen) return undefined;
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return;
          setSkinMenuOpen(false);
          setUpdatePanelOpen(false);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [skinMenuOpen, updatePanelOpen]);

      React.useEffect(
        () => () => {
          if (updateAbortRef.current) updateAbortRef.current.abort();
        },
        [],
      );

      const pickSkin = (id) => {
        setSkinId(id);
        saveSkinId(id);
        setSkinMenuOpen(false);
      };

      const updateAvailable =
        updateCheck.latest !== '' && isNewerVersion(updateCheck.latest, PLUGIN_VERSION);
      const upgradeCommand = `dsh plugin --profile web add ${NPM_PACKAGE_NAME}@latest`;

      /** 点一下才联网：向 npm registry 要一次 latest（只读 GET，不带 cookie）。 */
      const runUpdateCheck = () => {
        setUpdatePanelOpen(true);
        setSkinMenuOpen(false);
        setUpdateCheck((state) => ({ ...state, phase: 'checking', error: '' }));
        if (updateAbortRef.current) updateAbortRef.current.abort();
        updateRequestRef.current += 1;
        const requestId = updateRequestRef.current;
        const current = () => updateRequestRef.current === requestId;
        let controller = null;
        try {
          if (typeof AbortController === 'function') controller = new AbortController();
        } catch (err) {
          controller = null;
        }
        updateAbortRef.current = controller;
        const timer = window.setTimeout(() => {
          if (controller) controller.abort();
        }, UPDATE_TIMEOUT_MS);
        const finish = (next) => {
          window.clearTimeout(timer);
          if (!current()) return;
          updateAbortRef.current = null;
          setUpdateCheck(next);
        };
        const options = { cache: 'no-store' };
        if (controller) options.signal = controller.signal;
        fetch(NPM_LATEST_URL, options)
          .then((response) => {
            if (!response.ok) throw new Error(t('update.http', { status: response.status }));
            return response.json();
          })
          .then((payload) => {
            const latest = payload && typeof payload.version === 'string' ? payload.version : '';
            if (!parseVersion(latest)) throw new Error(t('update.noVersion'));
            const at = Date.now();
            saveUpdateCache({ latest, at });
            finish({
              phase: isNewerVersion(latest, PLUGIN_VERSION) ? 'outdated' : 'latest',
              latest,
              checkedAt: at,
              error: '',
            });
          })
          .catch((err) => {
            const timedOut = err && err.name === 'AbortError';
            const message = timedOut
              ? t('update.timeout')
              : String((err && err.message) || err || t('update.unknownError'));
            finish({
              phase: 'error',
              latest: updateCheck.latest,
              checkedAt: updateCheck.checkedAt,
              error: message.slice(0, 120),
            });
          });
      };

      const copyUpgradeCommand = () => {
        const done = () => {
          setUpdateCopied(true);
          window.setTimeout(() => setUpdateCopied(false), 1600);
        };
        const fallback = () => {
          try {
            const area = document.createElement('textarea');
            area.value = upgradeCommand;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(area);
            if (ok) done();
          } catch (err) {
            /* 复制失败也不影响面板，用户还能手动选 */
          }
        };
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(upgradeCommand).then(done, fallback);
            return;
          }
        } catch (err) {
          /* 落到 fallback */
        }
        fallback();
      };

      const renderUpdatePanel = () => {
        const phase = updateCheck.phase;
        const rows = [];
        if (phase === 'checking') {
          rows.push(
            h(
              'div',
              { key: 'head', className: 'dsh-agent-tree-uprow' },
              h('span', { className: 'dsh-agent-tree-upspin' }, h(RefreshIcon, { size: 11 })),
              h('span', { className: 'dsh-agent-tree-uptitle' }, t('update.checking')),
              h('span', { className: 'dsh-agent-tree-upnote' }, 'npm registry'),
            ),
          );
        } else if (phase === 'outdated') {
          rows.push(
            h(
              'div',
              { key: 'head', className: 'dsh-agent-tree-uprow' },
              h('span', { className: 'dsh-agent-tree-uptitle' }, t('update.newVersion', { version: updateCheck.latest })),
              h('span', { className: 'dsh-agent-tree-upnote' }, t('update.current', { version: PLUGIN_VERSION })),
            ),
            h(
              'div',
              { key: 'cmd', className: 'dsh-agent-tree-upcmd' },
              h('code', null, upgradeCommand),
              h(
                'button',
                { type: 'button', className: 'dsh-agent-tree-upcopy', onClick: copyUpgradeCommand },
                updateCopied ? t('update.copied') : t('update.copy'),
              ),
            ),
            h(
              'div',
              { key: 'note', className: 'dsh-agent-tree-upnote' },
              t('update.copyHint'),
            ),
            h(
              'div',
              { key: 'actions', className: 'dsh-agent-tree-upactions' },
              h(
                'a',
                {
                  className: 'dsh-agent-tree-uplink',
                  href: RELEASES_URL,
                  target: '_blank',
                  rel: 'noreferrer noopener',
                },
                t('update.releaseNotes'),
              ),
              h(
                'button',
                { type: 'button', className: 'dsh-agent-tree-upcopy', onClick: runUpdateCheck },
                t('update.recheck'),
              ),
            ),
          );
        } else if (phase === 'latest') {
          const ago = checkedAgoLabel(updateCheck.checkedAt, now);
          rows.push(
            h(
              'div',
              { key: 'head', className: 'dsh-agent-tree-uprow' },
              h('span', { className: 'dsh-agent-tree-upok' }, h(CheckIcon, { size: 11 })),
              h('span', { className: 'dsh-agent-tree-uptitle' }, t('update.upToDateBanner', { version: PLUGIN_VERSION })),
            ),
            h(
              'div',
              { key: 'note', className: 'dsh-agent-tree-upnote' },
              t('update.checkedAgo', { ago: ago === '' ? t('time.justNow') : ago }),
            ),
          );
        } else if (phase === 'error') {
          rows.push(
            h(
              'div',
              { key: 'head', className: 'dsh-agent-tree-uprow' },
              h('span', { className: 'dsh-agent-tree-uptitle' }, t('update.errorBanner')),
              h(
                'button',
                { type: 'button', className: 'dsh-agent-tree-upcopy', onClick: runUpdateCheck },
                t('update.retry'),
              ),
            ),
            h(
              'div',
              { key: 'note', className: 'dsh-agent-tree-upnote' },
              updateCheck.error || t('update.errorHint'),
            ),
          );
        } else {
          rows.push(
            h(
              'div',
              { key: 'head', className: 'dsh-agent-tree-uprow' },
              h('span', { className: 'dsh-agent-tree-uptitle' }, t('update.idleTitle')),
              h('span', { className: 'dsh-agent-tree-upnote' }, t('update.current', { version: PLUGIN_VERSION })),
            ),
            h(
              'div',
              { key: 'note', className: 'dsh-agent-tree-upnote' },
              t('update.idleHint'),
            ),
          );
        }
        return h(
          'div',
          { className: 'dsh-agent-tree-updatepanel', role: 'status', 'aria-live': 'polite' },
          rows,
        );
      };
      const [pos, setPos] = React.useState(() => {
        const saved = readSavedPos();
        if (saved !== null) return saved;
        const width = typeof window !== 'undefined' ? window.innerWidth : 1280;
        const height = typeof window !== 'undefined' ? window.innerHeight : 800;
        return { x: Math.max(8, width - WIDTH - 20), y: Math.max(8, height - 300) };
      });

      const rootRef = React.useRef(null);
      /** 记录这次按下有没有变成拖动：有拖动就不把 pointerup 之后的 click 当成「展开」。 */
      const movedRef = React.useRef(false);

      const beginDrag = (event) => {
        if (event.button !== undefined && event.button !== 0) return;
        movedRef.current = false;
        const startX = event.clientX;
        const startY = event.clientY;
        const baseX = pos.x;
        const baseY = pos.y;
        const onMove = (moveEvent) => {
          const dx = moveEvent.clientX - startX;
          const dy = moveEvent.clientY - startY;
          if (!movedRef.current && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return;
          movedRef.current = true;
          const width = rootRef.current ? rootRef.current.offsetWidth : WIDTH;
          const maxX = Math.max(0, window.innerWidth - width - 4);
          const maxY = Math.max(0, window.innerHeight - 36);
          setPos({
            x: Math.min(maxX, Math.max(0, baseX + dx)),
            y: Math.min(maxY, Math.max(0, baseY + dy)),
          });
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          if (!movedRef.current) return;
          setPos((current) => {
            savePos(current);
            return current;
          });
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      };

      const toggle = (key) => setCollapsedNodes((prev) => ({ ...prev, [key]: !prev[key] }));

      /** 递归画树：git log --graph 风格的 ├─ └─ │ 连接线。 */
      const renderNodes = (nodes, prefix, depth, out, inheritedModel) => {
        nodes.forEach((node, index) => {
          const isLast = index === nodes.length - 1;
          const connector = `${prefix}${isLast ? '└─' : '├─'}`;
          const childPrefix = `${prefix}${isLast ? '   ' : '│  '}`;
          const key = `${node.kind}:${node.row.id}`;
          const hasChildren = node.children.length > 0;
          const expanded = !collapsedNodes[key];
          const own = modelLabel(node.row.projectionValues);
          const model = own || inheritedModel || '';
          const schedule = scheduleMark(node.schedule, now);
          const alarm = schedule ? h(AlarmMark, { title: schedule.title }) : null;
          const clock = schedule
            ? h(
                'span',
                {
                  title: schedule.title,
                  style: { flex: 'none', fontSize: 8.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' },
                },
                schedule.label,
              )
            : null;

          if (node.kind === 'conversation') {
            out.push(
              h(
                'div',
                {
                  key,
                  className: 'dsh-agent-tree-mini-row',
                  onClick: () => onOpen(node.row.id),
                  title: `${shortTitle(node.row)}\n${node.row.id}`,
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '3px 8px 3px 12px',
                    cursor: 'pointer',
                    minWidth: 0,
                  },
                },
                glyph(connector),
                h(
                  'span',
                  {
                    onClick: (event) => {
                      if (!hasChildren) return;
                      event.stopPropagation();
                      toggle(key);
                    },
                    style: {
                      width: 8,
                      flex: 'none',
                      fontSize: 8.5,
                      color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
                      textAlign: 'center',
                      cursor: hasChildren ? 'pointer' : 'default',
                    },
                  },
                  hasChildren ? (expanded ? '▾' : '▸') : '',
                ),
                node.waiting
                  ? h(Dot, { color: WAIT[node.waiting].color, active: true })
                  : node.active
                    ? h(Dot, { color: DOT.conversation, active: true })
                    : null,
                alarm,
                clampSpan(shortTitle(node.row), {
                  fontSize: 10.5,
                  fontWeight: node.waiting || node.active ? 600 : 500,
                  color: node.waiting ? WAIT[node.waiting].color : 'var(--dat-text, var(--dsw-alias-label-primary))',
                }),
                node.waiting ? h(WaitBadge, { kind: node.waiting }) : clock,
                h(ModelChip, { text: model, inherited: own === '' && model !== '' }),
              ),
            );
            if (expanded) renderNodes(node.children, childPrefix, depth + 1, out, model);
            return;
          }

          const color = depth <= 2 ? DOT.level2 : DOT.deep;
          out.push(
            h(
              'div',
              {
                key,
                className: 'dsh-agent-tree-mini-row',
                onClick: () => onOpen(node.row.id),
                title: `${shortTitle(node.row)}\n${node.row.id}`,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2px 8px 2px 12px',
                  cursor: 'pointer',
                  minWidth: 0,
                },
              },
              glyph(connector),
              h(Dot, { color: node.waiting ? WAIT[node.waiting].color : color, active: node.active || Boolean(node.waiting) }),
              alarm,
              clampSpan(shortTitle(node.row), {
                fontSize: 10.5,
                color: node.waiting
                  ? WAIT[node.waiting].color
                  : node.active
                    ? 'var(--dat-text, var(--dsw-alias-label-primary))'
                    : 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
              }),
              node.waiting ? h(WaitBadge, { kind: node.waiting }) : clock,
              h(ModelChip, { text: model, inherited: own === '' && model !== '' }),
              h(
                'span',
                { style: { flex: 'none', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
                formatDuration(durationMs(node.row.projectionValues, node.active, now)),
              ),
            ),
          );
          if (expanded && hasChildren) renderNodes(node.children, childPrefix, depth + 1, out, model);
        });
      };

      const rows = [];
      const processList = Array.isArray(processes) ? processes : [];

      // 顶层：本机上的 agent——dsh 自己 + 每个外部 claude/codex，彼此同级。
      const rootKey = 'root';
      const rootOpen = !collapsedNodes[rootKey];
      const caret = (open) =>
        h(
          'span',
          {
            style: {
              width: 8,
              flex: 'none',
              fontSize: 8.5,
              color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
              textAlign: 'center',
            },
          },
          open ? '▾' : '▸',
        );

      rows.push(
        h(
          'div',
          {
            key: rootKey,
            className: 'dsh-agent-tree-mini-row',
            onClick: () => toggle(rootKey),
            title: t('instance.this'),
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              padding: '4px 8px 2px 10px',
              cursor: 'pointer',
              minWidth: 0,
            },
          },
          caret(rootOpen),
          h(Dot, {
            color: tree.waiting > 0 ? WAIT.question.color : DOT.conversation,
            active: tree.running > 0 || tree.waiting > 0,
          }),
          clampSpan('dsh', { flex: 'none', fontSize: 11, fontWeight: 600, color: 'var(--dat-text, var(--dsw-alias-label-primary))' }),
          h('span', { style: { flex: 1 } }),
          h(
            'span',
            { style: { flex: 'none', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
            tn('workspace.count', tree.groups.length),
          ),
        ),
      );

      if (rootOpen) tree.groups.forEach((group, groupIndex) => {
        const isLastGroup = groupIndex === tree.groups.length - 1;
        const groupConnector = isLastGroup ? '└─' : '├─';
        const groupPrefix = isLastGroup ? '   ' : '│  ';
        const groupKey = `g:${group.id}`;
        const groupOpen = !collapsedNodes[groupKey];
        rows.push(
          h(
            'div',
            {
              key: groupKey,
              className: 'dsh-agent-tree-mini-row',
              onClick: () => toggle(groupKey),
              title: group.label,
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 8px 2px 12px',
                cursor: 'pointer',
                minWidth: 0,
              },
            },
            glyph(groupConnector),
            h(
              'span',
              {
                onClick: (event) => {
                  event.stopPropagation();
                  toggle(groupKey);
                },
                style: {
                  width: 8,
                  flex: 'none',
                  fontSize: 8.5,
                  color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
                  textAlign: 'center',
                },
              },
              groupOpen ? '▾' : '▸',
            ),
            clampSpan(group.label, { fontSize: 11, fontWeight: 600, color: 'var(--dat-text, var(--dsw-alias-label-primary))' }),
            h(
              'span',
              { style: { flex: 'none', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
              String(group.items.length),
            ),
          ),
        );
        if (groupOpen) renderNodes(group.items, groupPrefix, 1, rows, '');
      });

      // 本机其它 dsh 实例：端口 + 它们在用的会话（宿主半部用 ps/lsof 发现，不需要跨端口鉴权）。
      const instanceViews = buildInstances(instances, sessions, statuses, now);
      instanceViews.forEach((instance) => {
        const instKey = instance.key;
        const instOpen = !collapsedNodes[instKey];
        const openInstance = () => {
          if (instance.url === '') return;
          if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(instance.url, '_blank', 'noopener');
        };
        rows.push(
          h(
            'div',
            {
              key: instKey,
              className: 'dsh-agent-tree-mini-row',
              onClick: () => {
                toggle(instKey);
                openInstance();
              },
              title: [
                instance.label,
                instance.port === undefined ? '' : instance.url,
                instance.unknown > 0 ? tn('instance.otherCount', instance.unknown) : '',
                t('instance.onlyActive'),
              ]
                .filter((line) => line !== '')
                .join('\n'),
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 8px 2px 10px',
                cursor: 'pointer',
                minWidth: 0,
              },
            },
            instance.rows.length === 0 ? h('span', { style: { width: 8, flex: 'none' } }) : caret(instOpen),
            h(Dot, {
              color: instance.waiting ? WAIT.question.color : DOT.conversation,
              active: instance.rows.length > 0 || instance.waiting,
            }),
            clampSpan(instance.label, {
              flex: 'none',
              fontSize: 11,
              fontWeight: 600,
              color: 'var(--dat-text, var(--dsw-alias-label-primary))',
            }),
            h('span', { style: { flex: 1 } }),
            h(
              'span',
              { style: { flex: 'none', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
              instance.count > 0
                ? tn('instance.count', instance.count) +
                  (instance.subagents > 0 ? ` · ${tn('tree.subagentCount', instance.subagents)}` : '')
                : instance.unknown > 0
                  ? tn('instance.countOutside', instance.unknown)
                  : t('instance.countZero'),
            ),
          ),
        );
        if (!instOpen) return;
        instance.rows.forEach((row, rowIndex) => {
          const isLast = rowIndex === instance.rows.length - 1;
          const rowKey = `${instKey}:${row.id}`;
          const rowOpen = !collapsedNodes[rowKey];
          rows.push(
            h(
              'div',
              {
                key: rowKey,
                className: 'dsh-agent-tree-mini-row',
                onClick: openInstance,
                title: `${row.title}\n${instance.label}\n${row.id}${
                  row.subagents > 0 ? `\n${tn('tree.subagentCount', row.subagents)}` : ''
                }`,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2px 8px 2px 12px',
                  cursor: 'pointer',
                  minWidth: 0,
                },
              },
              glyph(isLast ? '└─' : '├─'),
              row.subagents > 0
                ? h(
                    'span',
                    {
                      onClick: (event) => {
                        event.stopPropagation();
                        toggle(rowKey);
                      },
                      style: {
                        width: 8,
                        flex: 'none',
                        fontSize: 8.5,
                        color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
                        textAlign: 'center',
                        cursor: 'pointer',
                      },
                    },
                    rowOpen ? '▾' : '▸',
                  )
                : h('span', { style: { width: 8, flex: 'none' } }),
              h(Dot, {
                color: row.waiting ? WAIT[row.waiting].color : DOT.level2,
                active: row.waiting !== undefined,
              }),
              clampSpan(row.title, {
                fontSize: 10.5,
                color: row.waiting ? WAIT[row.waiting].color : 'var(--dat-sub, var(--dsw-alias-label-secondary))',
              }),
              row.waiting ? h(WaitBadge, { kind: row.waiting }) : null,
              row.subagents > 0
                ? h(
                    'span',
                    { style: { flex: 'none', fontSize: 9, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
                    t('tree.subagentShort', { count: row.subagents }),
                  )
                : null,
              h(
                'span',
                { style: { flex: 'none', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
                row.updatedLabel,
              ),
            ),
          );
          if (!rowOpen || row.subagents === 0) return;
          row.children.forEach((child, childIndex2) => {
            const childLast = childIndex2 === row.children.length - 1;
            rows.push(
              h(
                'div',
                {
                  key: `${rowKey}:${child.id}`,
                  className: 'dsh-agent-tree-mini-row',
                  onClick: openInstance,
                  title: `${child.title}\n${instance.label}\n${child.id}`,
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 8px 2px 22px',
                    cursor: 'pointer',
                    minWidth: 0,
                  },
                },
                glyph(childLast ? '└─' : '├─'),
                h(Dot, { color: DOT.deep, active: false }),
                clampSpan(child.title, { fontSize: 10, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' }),
                h(
                  'span',
                  { style: { flex: 'none', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
                  child.updatedLabel,
                ),
              ),
            );
          });
        });
      });

      // 外部 claude / codex：和 dsh 同级的顶层节点（不缩进）。
      // 子进程归组行（computer use / MCP / code mode…）按需求去掉；折叠只由 codex 的子对话（threads）驱动。
      processList.forEach((proc) => {
        const procKey = `proc:${proc.pid}`;
        const threads = Array.isArray(proc.threads) ? proc.threads : [];
        const procOpen = !collapsedNodes[procKey];
        rows.push(
          h(
            'div',
            {
              key: procKey,
              className: 'dsh-agent-tree-mini-row',
              onClick: () => {
                if (threads.length === 0) return;
                toggle(procKey);
              },
              title: `${proc.kind}${proc.desktop ? t('proc.desktop') : ''} · pid ${proc.pid}${
                proc.sessionTitle ? `\n${proc.sessionTitle}` : ''
              }${proc.cwd ? `\n${proc.cwd}` : ''}${
                proc.idleSeconds !== undefined && proc.idleSeconds >= 120
                  ? `\n${t('proc.lastActive', { ago: formatElapsed(proc.idleSeconds) })}`
                  : ''
              }`,
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 8px 2px 10px',
                cursor: threads.length > 0 ? 'pointer' : 'default',
                minWidth: 0,
              },
            },
            threads.length === 0 ? h('span', { style: { width: 8, flex: 'none' } }) : caret(procOpen),
            // 圆点跟随宿主半部的活动信号：旧宿主不给 active 字段时保持原来的常亮行为
            h(Dot, { color: KIND_DOT[proc.kind] || DOT.deep, active: proc.active !== false }),
            clampSpan(proc.kind, {
              flex: 'none',
              fontSize: 11,
              fontWeight: 600,
              color: 'var(--dat-text, var(--dsw-alias-label-primary))',
            }),
            clampSpan(proc.label || (proc.desktop ? t('proc.claudeDesktop') : `pid ${proc.pid}`), {
              fontSize: 10.5,
              color: 'var(--dat-sub, var(--dsw-alias-label-secondary))',
            }),
            proc.sessionTitle && proc.cwd && proc.cwd !== '/' && proc.cwd !== ''
              ? clampSpan(baseName(proc.cwd), {
                  flex: 'none',
                  fontSize: 9,
                  color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
                })
              : null,
            h(
              'span',
              { style: { flex: 'none', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
              `${formatElapsed(proc.elapsedSeconds)}${proc.cpu >= 1 ? ` ${Math.round(proc.cpu)}%` : ''}`,
            ),
          ),
        );
        if (!procOpen || threads.length === 0) return;

        // codex 的子对话（subagent threads，来自它自己的 rollout 记录）
        threads.forEach((thread, index) => {
          const connector = index === threads.length - 1 ? '└─' : '├─';
          const indent = '   '.repeat(Math.max(0, (Number(thread.depth) || 1) - 1));
          const pathLeaf = thread.agentPath ? String(thread.agentPath).split('/').filter(Boolean).pop() || '' : '';
          const idle = Number(thread.idleSeconds) || 0;
          rows.push(
            h(
              'div',
              {
                key: `${procKey}:thread:${index}`,
                title: `${thread.nickname}${thread.agentPath ? `\n${thread.agentPath}` : ''}\n${
                  thread.running ? t('proc.working') : t('proc.lastActive', { ago: formatElapsed(idle) })
                }`,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2px 8px 2px 12px',
                  minWidth: 0,
                },
              },
              glyph(`${indent}${connector}`),
              h(Dot, { color: DOT.conversation, active: thread.running === true }),
              clampSpan(thread.nickname || pathLeaf || t('tree.unnamedSubagent'), {
                flex: 'none',
                fontSize: 10.5,
                fontWeight: thread.running === true ? 600 : 500,
                color: thread.running === true ? 'var(--dat-text, var(--dsw-alias-label-primary))' : 'var(--dat-sub, var(--dsw-alias-label-secondary))',
              }),
              pathLeaf && thread.nickname
                ? clampSpan(pathLeaf, { fontSize: 9, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' })
                : h('span', { style: { flex: 1 } }),
              h(
                'span',
                { style: { flex: 'none', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))', opacity: 0.85 } },
                thread.running === true ? 'running' : t('proc.ago', { ago: formatElapsed(idle) }),
              ),
            ),
          );
        });
      });

      const visible = rows.slice(0, MAX_ROWS);
      const stats = tree.stats || { total: 0, subagents: 0, runningLive: 0 };
      const statsLine = t('stats.line', {
        total: stats.total,
        subagents: stats.subagents,
        running: stats.runningLive,
        mode,
      });
      // 窗口头只有 288px，还要放三个按钮：副标题用最省的写法，别被省略号吃掉。
      const busyParts = [];
      if (tree.running > 0) busyParts.push(t('headline.runningShort', { count: tree.running }));
      if (tree.scheduled > 0) busyParts.push(t('headline.scheduledShort', { count: tree.scheduled }));
      const headline =
        tree.waiting > 0
          ? t('headline.waiting', { count: tree.waiting }) +
            (busyParts.length > 0 ? ` · ${busyParts.join(' · ')}` : '')
          : busyParts.length > 0
            ? (tree.running > 0 ? tn('headline.runningAgents', tree.running) : t('headline.idle')) +
              (tree.scheduled > 0 ? ` · ${t('headline.scheduledShort', { count: tree.scheduled })}` : '')
            : t('headline.idleNothing');

      const live = tree.running > 0;
      const waiting = tree.waiting > 0;
      const dotColor = waiting ? WAIT.question.color : live ? DOT.conversation : DOT.idle;
      const rootStyle = isPage
        ? {
            width: '100%',
            height: '100%',
            minHeight: 0,
            boxSizing: 'border-box',
            display: 'flex',
            flexDirection: 'column',
            padding: '20px 24px 16px',
          }
        : { position: 'fixed', left: pos.x, top: pos.y, zIndex: 60, userSelect: 'none' };

      // ---------------------------------------------------- 收起态：一颗圆头圆脑的胶囊
      if (!isPage && collapsed) {
        // 胶囊上也挂一枚皮肤装饰，QQ 皮肤那种「dock 外面冒出来一点」的感觉。
        const pillDecor = (skin.decor || [])[0];
        return h(
          'div',
          { ref: rootRef, style: { ...rootStyle, width: 'auto' } },
          pillDecor
            ? h(
                'div',
                { className: 'dsh-agent-tree-decor-layer', 'aria-hidden': 'true' },
                h('img', {
                  className: 'dsh-agent-tree-decor',
                  src: pillDecor.src,
                  alt: '',
                  draggable: false,
                  style: {
                    top: -20,
                    right: -18,
                    width: 58,
                    opacity: 0.95,
                    transform: `rotate(${pillDecor.rot - 14}deg)`,
                  },
                }),
              )
            : null,
          h(
            'div',
            {
              className: 'dsh-agent-tree-root dsh-agent-tree-pill',
              'data-skin': skin.id,
              role: 'button',
              tabIndex: 0,
              'aria-expanded': false,
              'aria-label': t('pill.expandAria', { headline }),
              title: t('pill.expandTitle', { stats: statsLine }),
              onPointerDown: beginDrag,
              onClick: () => {
                if (movedRef.current) return;
                setManualCollapsed(false);
              },
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                  event.preventDefault();
                  setManualCollapsed(false);
                }
              },
            },
            h('span', { className: 'dsh-agent-tree-pill-glyph' }, h(SkinGlyph, { skin, size: 14 })),
            h('span', { className: 'dsh-agent-tree-pill-name' }, 'Agent Tree Dock'),
            waiting
              ? h(
                  'span',
                  {
                    className: 'dsh-agent-tree-pill-chip dsh-agent-tree-pill-wait',
                    title: tn('pill.waitingTitle', tree.waiting),
                  },
                  t('headline.waiting', { count: tree.waiting }),
                )
              : null,
            live
              ? h(
                  'span',
                  {
                    className: 'dsh-agent-tree-pill-chip dsh-agent-tree-pill-agents',
                    title: tn('pill.runningTitle', tree.running),
                  },
                  h(RobotIcon),
                  h('span', null, String(tree.running)),
                )
              : null,
            tree.scheduled > 0
              ? h(
                  'span',
                  {
                    className: 'dsh-agent-tree-pill-chip',
                    title: tn('pill.scheduledTitle', tree.scheduled),
                  },
                  h(ClockIcon),
                  h('span', null, String(tree.scheduled)),
                )
              : null,
            h('span', { className: 'dsh-agent-tree-pill-chevron' }, h(ChevronIcon, { direction: 'up' })),
          ),
        );
      }

      // ---------------------------------------------------- 展开态：卡片 + 醒目的最小化按钮
      const decorations = (isPage ? [] : skin.decor || []).map((item, index) => {
        const style = {
          width: item.w,
          opacity: item.opacity,
          transform: `rotate(${item.rot}deg)${item.flip ? ' scaleX(-1)' : ''}`,
        };
        if (item.anchor === 'bottom') {
          style.bottom = item.y;
          style.left = item.x;
        } else {
          style.top = item.y;
          style.left = item.x;
        }
        return h('img', {
          key: `decor${index}`,
          className: 'dsh-agent-tree-decor',
          src: item.src,
          alt: '',
          draggable: false,
          style,
        });
      });

      return h(
        'div',
        {
          ref: rootRef,
          className: isPage ? 'dsh-agent-tree-page-host' : undefined,
          style: isPage ? rootStyle : { ...rootStyle, width: WIDTH },
        },
        decorations.length > 0
          ? h('div', { className: 'dsh-agent-tree-decor-layer', 'aria-hidden': 'true' }, decorations)
          : null,
        h(
          'div',
          {
            className: 'dsh-agent-tree-root dsh-agent-tree-card' + (isPage ? ' dsh-agent-tree-page' : ''),
            'data-skin': skin.id,
            role: isPage ? 'region' : undefined,
            'aria-label': isPage ? 'Agent Tree' : undefined,
          },
          h(
            'div',
            {
              className: 'dsh-agent-tree-head',
              onPointerDown: isPage ? undefined : beginDrag,
              title: isPage ? statsLine : t('head.dragTitle', { stats: statsLine }),
            },
            h('span', { className: 'dsh-agent-tree-head-icon' }, h(SkinGlyph, { skin, size: 15 })),
            h(
              'span',
              { className: 'dsh-agent-tree-head-text' },
              h('span', { className: 'dsh-agent-tree-head-title' }, isPage ? 'Agent Tree' : 'Agent Tree Dock'),
              h(
                'span',
                { className: 'dsh-agent-tree-head-sub' },
                h(Dot, { color: dotColor, active: live || waiting }),
                h('span', { className: 'dsh-agent-tree-head-subtext' }, headline),
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-agent-tree-minbtn',
                title: t('skin.switch'),
                'aria-label': t('skin.switch'),
                'aria-expanded': skinMenuOpen ? 'true' : 'false',
                onPointerDown: (event) => event.stopPropagation(),
                onClick: (event) => {
                  event.stopPropagation();
                  setUpdatePanelOpen(false);
                  setSkinMenuOpen((open) => !open);
                },
              },
              h(PaletteIcon, { size: 11 }),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-agent-tree-minbtn' + (updateCheck.phase === 'checking' ? ' is-busy' : ''),
                title: updateButtonTitle(updateCheck, updateAvailable),
                'aria-label': t('update.checkAria'),
                'aria-expanded': updatePanelOpen ? 'true' : 'false',
                onPointerDown: (event) => event.stopPropagation(),
                onClick: (event) => {
                  event.stopPropagation();
                  if (updatePanelOpen) {
                    setUpdatePanelOpen(false);
                    return;
                  }
                  runUpdateCheck();
                },
              },
              h(RefreshIcon, { size: 11 }),
              updateAvailable ? h('span', { className: 'dsh-agent-tree-updot' }) : null,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-agent-tree-minbtn',
                title: isPage ? t('placement.toDock') : t('placement.toFoot'),
                'aria-label': isPage ? t('placement.toDock') : t('placement.toFoot'),
                onPointerDown: (event) => event.stopPropagation(),
                onClick: (event) => {
                  event.stopPropagation();
                  switchPlacement();
                },
              },
              isPage ? h(FloatIcon, { size: 11 }) : h(SidebarIcon, { size: 11 }),
            ),
            isPage
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-agent-tree-minbtn',
                    title: t('page.close'),
                    'aria-label': t('page.close'),
                    onPointerDown: (event) => event.stopPropagation(),
                    onClick: (event) => {
                      event.stopPropagation();
                      closePage();
                    },
                  },
                  h(CloseIcon, { size: 11 }),
                )
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-agent-tree-minbtn',
                    title: t('minimize.title'),
                    'aria-label': t('minimize.aria'),
                    onPointerDown: (event) => event.stopPropagation(),
                    onClick: (event) => {
                      event.stopPropagation();
                      setManualCollapsed(true);
                    },
                  },
                  h(MinusIcon, { size: 11 }),
                ),
          ),
          updatePanelOpen
            ? renderUpdatePanel()
            : skinMenuOpen
            ? h(
                'div',
                { className: 'dsh-agent-tree-skinpanel', role: 'menu', 'aria-label': t('skin.panel') },
                skins.map((item) =>
                  h(
                    'button',
                    {
                      key: item.id,
                      type: 'button',
                      role: 'menuitemradio',
                      'aria-checked': item.id === skin.id ? 'true' : 'false',
                      className:
                        'dsh-agent-tree-skinitem' + (item.id === skin.id ? ' is-active' : ''),
                      title: item.desc !== '' ? `${item.name} · ${item.desc}` : item.name,
                      onClick: () => pickSkin(item.id),
                    },
                    h('span', {
                      className: 'dsh-agent-tree-skinswatch',
                      style: { background: skinSwatch(item) },
                    }),
                    h('span', null, item.name),
                    item.desc !== ''
                      ? h('span', { className: 'dsh-agent-tree-skindesc' }, item.desc)
                      : h('span', { className: 'dsh-agent-tree-skindesc' }),
                    h(
                      'span',
                      { className: 'dsh-agent-tree-skincheck' },
                      item.id === skin.id ? h(CheckIcon, { size: 11 }) : null,
                    ),
                  ),
                ),
              )
            : null,
          h(
            'div',
            {
              className: 'dsh-agent-tree-rows',
              style: {
                flex: isPage ? '1 1 auto' : undefined,
                maxHeight: isPage ? 'none' : '46vh',
                overflowY: 'auto',
                padding: isPage ? '4px 6px 8px' : '0 0 5px',
              },
            },
            visible.length === 0
              ? h(
                  'div',
                  { style: { padding: '6px 10px 2px', fontSize: 10, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
                  t('rows.empty'),
                )
              : visible,
            rows.length > MAX_ROWS
              ? h(
                  'div',
                  { style: { padding: '2px 8px 0', fontSize: 9.5, color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))' } },
                  tn('rows.more', rows.length - MAX_ROWS),
                )
              : null,
            h(
              'div',
              {
                style: {
                  padding: '4px 10px 0',
                  fontSize: 9,
                  color: 'var(--dat-muted, var(--dsw-alias-label-tertiary))',
                  opacity: 0.75,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                },
              },
              statsLine,
            ),
          ),
        ),
      );
    }

    function useWorkspaceSnapshot() {
      const [snapshot, setSnapshot] = React.useState(() => {
        try {
          return clientCtx && clientCtx.workspaces ? clientCtx.workspaces.list.getSnapshot() : null;
        } catch (err) {
          return null;
        }
      });
      React.useEffect(() => {
        const read = () => {
          try {
            if (!clientCtx || !clientCtx.workspaces) return;
            setSnapshot(clientCtx.workspaces.list.getSnapshot());
          } catch (err) {
            /* 忽略瞬时错误 */
          }
        };
        read();
        const timer = setInterval(read, POLL_MS);
        return () => clearInterval(timer);
      }, []);
      return snapshot;
    }

    /**
     * 拿 `remote.schedule` 命名空间。
     * 它是别的客户端插件挂上来的服务（服务名就是 `remote.schedule`），
     * 只读 `ctx.remote.schedule` 在命名空间还没挂上时会拿到 undefined，
     * 所以再用 `ctx.get('remote.schedule')` 试一次。
     */
    function scheduleRemote(ctx) {
      if (!ctx) return undefined;
      try {
        const direct = ctx.remote && ctx.remote.schedule;
        if (direct && typeof direct.catalog === 'function') return direct;
      } catch (err) {
        /* 服务还没就绪：继续走 ctx.get */
      }
      try {
        const service = typeof ctx.get === 'function' ? ctx.get('remote.schedule') : undefined;
        if (service && typeof service.catalog === 'function') return service;
      } catch (err) {
        /* 没有 schedule 能力就当没有定时任务 */
      }
      return undefined;
    }

    /** 定时任务目录：轮询 + 跟随 `schedule/changed`。 */
    function useScheduleCatalog() {
      const [schedules, setSchedules] = React.useState(() => new Map());
      React.useEffect(() => {
        let alive = true;
        const read = async () => {
          const schedule = scheduleRemote(clientCtx);
          if (!schedule) return;
          try {
            const result = await schedule.catalog();
            if (!alive || !result || result.ok !== true) return;
            setSchedules(toScheduleMap(result.value));
          } catch (err) {
            /* 读取失败保留上一份 */
          }
        };
        read();
        const timer = setInterval(read, SCHEDULE_POLL_MS);
        let dispose;
        try {
          if (clientCtx && clientCtx.remote && typeof clientCtx.remote.$on === 'function') {
            dispose = clientCtx.remote.$on(SCHEDULE_EVENT, () => read());
          }
        } catch (err) {
          /* 订阅失败只影响及时性 */
        }
        return () => {
          alive = false;
          clearInterval(timer);
          if (typeof dispose === 'function') dispose();
        };
      }, []);
      return schedules;
    }

    /** 本机 claude / codex 进程：走插件自己的宿主接口，拿不到就当没有。 */
    function useExternalProcesses() {
      const [processes, setProcesses] = React.useState([]);
      const [instances, setInstances] = React.useState(() => []);
      React.useEffect(() => {
        let alive = true;
        const read = async () => {
          try {
            const response = await fetch(PROCESS_ROUTE, { headers: { accept: 'application/json' } });
            if (!response.ok) {
              if (alive) setProcesses([]);
              return;
            }
            const data = await response.json();
            if (!alive || data === null || typeof data !== 'object') return;
            if (Array.isArray(data.processes)) setProcesses(data.processes);
            setInstances(Array.isArray(data.instances) ? data.instances : []);
          } catch (err) {
            if (alive) setProcesses([]);
          }
        };
        read();
        const timer = setInterval(read, PROCESS_POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);
      return { processes, instances };
    }

    function MiniLive(props) {
      const sessions = props.useSessions((snapshot) => snapshot);
      const statuses = props.useSessionStatus((value) => value);
      const workspaces = useWorkspaceSnapshot();
      const schedules = useScheduleCatalog();
      const external = useExternalProcesses();
      const tree = selectActiveTree(sessions, workspaces, statuses, schedules);
      return h(MiniInner, {
        tree,
        onOpen: props.open,
        mode: 'live',
        processes: external.processes,
        instances: external.instances,
        sessions,
        statuses,
        variant: props.variant,
      });
    }

    /** 没有 global props 时：轮询快照 + 自己订阅状态流。 */
    function MiniPolled({ open, variant }) {
      const [sessions, setSessions] = React.useState(null);
      const [statuses, setStatuses] = React.useState(() => new Map());
      const workspaces = useWorkspaceSnapshot();
      const schedules = useScheduleCatalog();
      const external = useExternalProcesses();

      React.useEffect(() => {
        const read = () => {
          const ctx = clientCtx;
          if (!ctx || !ctx.sessions || !ctx.sessions.list) return;
          setSessions(ctx.sessions.list.getSnapshot());
        };
        read();
        const timer = setInterval(read, POLL_MS);
        return () => clearInterval(timer);
      }, []);

      React.useEffect(() => {
        const ctx = clientCtx;
        if (!ctx || !ctx.remote || typeof ctx.remote.$on !== 'function') return undefined;
        try {
          return ctx.remote.$on(STATUS_EVENT, (sessionId, running) => {
            setStatuses((prev) => {
              const next = new Map(prev);
              next.set(sessionId, { running: running === true });
              return next;
            });
          });
        } catch (err) {
          console.warn('[dsh-agent-tree] status subscription failed:', err);
          return undefined;
        }
      }, []);

      if (sessions === null) return null;
      const tree = selectActiveTree(sessions, workspaces, statuses, schedules);
      return h(MiniInner, {
        tree,
        onOpen: open,
        mode: 'poll',
        processes: external.processes,
        instances: external.instances,
        sessions,
        statuses,
        variant,
      });
    }

    function Mini(props) {
      return props && props.useSessions && props.useSessionStatus
        ? h(MiniLive, props)
        : h(MiniPolled, { open: props && props.open, variant: props && props.variant });
    }

    /** 浮动卡入口：只有 dock 模式在角落里挂卡；foot 模式的页面走主区座位。 */
    function AgentTreeOverlay(props) {
      const placement = usePlacementMode();
      if (placement === PLACEMENT_DOCK) return h(Mini, props);
      return null;
    }

    /** foot 页面：主区座位里的一整页（像 Settings 页，不是弹窗）。 */
    function AgentTreePageHost(props) {
      return h(Mini, Object.assign({}, props, { variant: 'page' }));
    }

    /** 侧栏脚上那一行的状态计数：和胶囊用同一套聚合。 */
    function useTreeCounts(props) {
      const useSessions = props && typeof props.useSessions === 'function' ? props.useSessions : null;
      const useSessionStatus = props && typeof props.useSessionStatus === 'function' ? props.useSessionStatus : null;
      const sessions = useSessions ? useSessions((snapshot) => snapshot) : null;
      const statuses = useSessionStatus ? useSessionStatus((value) => value) : null;
      const workspaces = useWorkspaceSnapshot();
      const schedules = useScheduleCatalog();
      let waiting = 0;
      let running = 0;
      let scheduled = 0;
      if (sessions) {
        try {
          const tree = selectActiveTree(sessions, workspaces, statuses || new Map(), schedules || new Map());
          waiting = tree.waiting;
          running = tree.running;
          scheduled = tree.scheduled;
        } catch (err) {
          /* 算不出状态也要把入口画出来 */
        }
      }
      return { waiting, running, scheduled };
    }

    /** 侧栏底部那行的样式参照：和 tether 一样抄「设置」触发行（浏览器）。 */
    function footerReference() {
      try {
        const settings = document.querySelector('[data-slot="settings.trigger"]');
        const trigger = settings && settings.closest ? settings.closest('button') : null;
        if (trigger && trigger.parentElement) return { row: trigger.parentElement, trigger };
        const row = document.querySelector('[class*="settingsArea"] [class*="triggerRow"]');
        const button = row ? row.querySelector('button') : null;
        if (row && button) return { row, trigger: button };
      } catch (err) {
        /* 参照行找不到时退回自带样式 */
      }
      return null;
    }

    /** 抄参照行里装文字的那个 span（收起时没有文字，返回 null）。 */
    function footerLabelOf(trigger) {
      const spans = trigger.querySelectorAll('span');
      let picked = null;
      for (const span of spans) {
        if (span.children.length === 0 && !span.hasAttribute('data-avatar-status')) picked = span;
      }
      return picked;
    }

    /** 图标宽度跟参照行一致，两行的图标列和文字列才对齐。 */
    function footerIconWidth(trigger) {
      const art = trigger.querySelector('svg, img');
      const width = art ? Math.round(art.getBoundingClientRect().width) : 0;
      return width >= 12 && width <= 24 ? width : 16;
    }

    /**
     * 侧栏底部入口（sidebar.footer.action）：收起形态也带状态，
     * 点一下展开浮动卡，再点收起。
     *
     * 外观照抄 tether 的做法：行/按钮/文字的类名与 data-* 属性从「设置」
     * 触发行现抄，侧栏收起/展开、登录状态切换时用 MutationObserver 重新同步；
     * 抄不到参照行时才用自带兜底样式。
     */
    function AgentTreeFooterEntry(props) {
      useLocaleRevision();
      const open = usePageOpen();
      const { waiting, running, scheduled } = useTreeCounts(props);
      const rowRef = React.useRef(null);
      const buttonRef = React.useRef(null);
      const labelRef = React.useRef(null);
      const iconRef = React.useRef(null);

      React.useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        let alive = true;
        let observer = null;
        let timer = null;
        let reference = footerReference();

        const copyDataAttrs = (from, to) => {
          for (const attr of Array.from(to.attributes)) {
            if (attr.name.indexOf('data-') === 0 && attr.name !== 'data-dsh-agent-tree') to.removeAttribute(attr.name);
          }
          for (const attr of from.attributes) {
            if (attr.name.indexOf('data-') === 0 && attr.name !== 'data-dsh-agent-tree') {
              to.setAttribute(attr.name, attr.value);
            }
          }
        };

        const sync = () => {
          if (!alive || reference === null) return;
          const row = rowRef.current;
          const button = buttonRef.current;
          const label = labelRef.current;
          const icon = iconRef.current;
          if (!row || !button) return;
          row.className = reference.row.className;
          button.className = reference.trigger.className;
          copyDataAttrs(reference.trigger, button);
          if (label) {
            const referenceLabel = footerLabelOf(reference.trigger);
            label.className = referenceLabel ? referenceLabel.className : '';
            label.style.display = referenceLabel ? '' : 'none';
          }
          if (icon) {
            const width = footerIconWidth(reference.trigger);
            const svg = icon.querySelector('svg');
            if (svg) {
              svg.setAttribute('width', width);
              svg.setAttribute('height', width);
            }
          }
        };

        const connect = () => {
          if (!alive) return;
          reference = footerReference();
          if (reference === null) {
            timer = window.setTimeout(connect, 500);
            return;
          }
          sync();
          observer = new MutationObserver(sync);
          observer.observe(reference.row, { attributes: true, subtree: true });
        };

        connect();
        return () => {
          alive = false;
          if (timer !== null) window.clearTimeout(timer);
          if (observer !== null) observer.disconnect();
        };
      }, []);

      const badge = waiting > 0
        ? { tone: 'wait', text: String(waiting) }
        : running > 0
          ? { tone: 'run', text: String(running) }
          : scheduled > 0
            ? { tone: 'sched', text: String(scheduled) }
            : null;
      const summary = [];
      if (waiting > 0) summary.push(t('headline.waiting', { count: waiting }));
      if (running > 0) summary.push(t('headline.runningShort', { count: running }));
      if (scheduled > 0) summary.push(t('headline.scheduledShort', { count: scheduled }));
      const title = summary.length > 0 ? `Agent Tree · ${summary.join(' · ')}` : 'Agent Tree';
      return h(
        'div',
        { ref: rowRef, className: 'dsh-agent-tree-foot-row', 'data-dsh-agent-tree': 'foot-row' },
        h(
          'button',
          {
            ref: buttonRef,
            type: 'button',
            className: 'dsh-agent-tree-foot',
            'data-dsh-agent-tree': 'foot-button',
            style: { position: 'relative' },
            title,
            'aria-label': 'Agent Tree',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => (open ? closePage() : openPage()),
          },
          h(
            'span',
            { ref: iconRef, className: 'dsh-agent-tree-foot-icon', 'data-dsh-agent-tree': 'foot-icon' },
            h(TreeIcon, { size: 16 }),
          ),
          h(
            'span',
            { ref: labelRef, className: 'dsh-agent-tree-foot-label', 'data-dsh-agent-tree': 'foot-label' },
            'Agent Tree',
          ),
          badge
            ? h('span', { className: 'dsh-agent-tree-foot-badge is-' + badge.tone, 'aria-hidden': 'true' }, badge.text)
            : null,
        ),
      );
    }

    return {
      // locale 是硬依赖：等客户端语言服务挂上再 apply，字典才能注册进去（桌面壳不跑 apply，不受影响）。
      inject: ['sessions', 'slots', 'workspaces', 'remote', 'uiWorkspace', 'locale'],
      apply(ctx) {
        clientCtx = ctx;
        attachLocale(ctx);
        ensureStyles();
        ensureSkinStyles();

        const open = (id) => {
          try {
            const address = ctx.sessions.subagentAddress ? ctx.sessions.subagentAddress(id) : undefined;
            ctx.uiWorkspace.openSession(address === undefined ? id : address);
          } catch (err) {
            console.warn('[dsh-agent-tree] openSession failed:', err);
          }
          // 从页面点行是要去回答会话：把页面收掉，主区回到对话。
          closePage();
        };

        ctx.effect(
          () =>
            ctx.slots.inject('shell.overlay', () =>
              ctx.slots.register({ name: 'shell.overlay', id: OVERLAY_ID, inject: () => ({ open }) }, AgentTreeOverlay),
            ),
          'dsh-agent-tree: mini overlay',
        );

        // foot 模式：侧栏底部一行入口 + 主区一整页（点入口打开页面）。
        let disposeFooter = null;
        let disposePage = null;
        const syncFootEntry = () => {
          if (placementMode === PLACEMENT_FOOT) {
            if (disposePage === null) {
              disposePage = ctx.slots.inject('main', () =>
                ctx.slots.register({ name: 'main', key: FOOT_ENTRY_ID, inject: () => ({ open }) }, AgentTreePageHost),
              );
            }
            if (disposeFooter === null) {
              disposeFooter = ctx.slots.inject('sidebar.footer.action', () =>
                ctx.slots.register(
                  { name: 'sidebar.footer.action', id: FOOT_ENTRY_ID, order: 90, label: () => 'Agent Tree' },
                  AgentTreeFooterEntry,
                ),
              );
            }
          } else {
            if (pageOpen) closePage();
            if (disposePage !== null) {
              disposePage();
              disposePage = null;
            }
            if (disposeFooter !== null) {
              disposeFooter();
              disposeFooter = null;
            }
          }
        };
        syncFootEntry();
        const offPlacement = onPlacementChange(syncFootEntry);
        // 主区选中项是唯一真相：用户点别处离开页面时，把 pageOpen 也收掉。
        let offPanels = null;
        try {
          const layout = ctx.get('layout');
          if (layout && layout.panelInfo && typeof layout.panelInfo.subscribe === 'function') {
            const syncPanel = () => {
              try {
                const active = layout.panelInfo.getSnapshot().activePanelId;
                setPageOpen(active === FOOT_ENTRY_ID);
              } catch (err) {
                /* 读不到就保持现状 */
              }
            };
            syncPanel();
            offPanels = layout.panelInfo.subscribe(syncPanel);
          }
        } catch (err) {
          /* 布局服务不可用时页面仍可从入口打开 */
        }
        ctx.effect(
          () => () => {
            offPlacement();
            if (offPanels !== null) offPanels();
            if (disposeFooter !== null) disposeFooter();
            if (disposePage !== null) disposePage();
            disposeFooter = null;
            disposePage = null;
          },
          'dsh-agent-tree: foot entry + page',
        );
      },
      // 仅供本地单测使用。
      __test: {
        selectActiveTree,
        buildInstances,
        MiniInner,
        ensureStyles,
        ensureSkinStyles,
        getSkins,
        sanitizeSkin,
        sanitizeSkinVars,
        skinCss,
        resolveSkin,
        readSkinId,
        saveSkinId,
        SKINS,
        SKIN_VARS,
        SKIN_KEY,
        durationMs,
        formatDuration,
        shortTitle,
        baseName,
        workspaceLabel,
        isRunning,
        waitingKind,
        nodeRank,
        scheduleRemote,
        sortNodes,
        modelLabel,
        toScheduleMap,
        scheduleMark,
        countdownLabel,
        formatElapsed,
        parseVersion,
        compareVersions,
        isNewerVersion,
        checkedAgoLabel,
        updateButtonTitle,
        readUpdateCache,
        saveUpdateCache,
        PLUGIN_VERSION,
        UPDATE_KEY,
        NPM_LATEST_URL,
        dockPayload,
        dockRowSnapshot,
        dockNodeSnapshot,
        dockThemeTokens,
        dockTreeIds,
        dockPublisherDisabled,
        I18N,
        LOCALE_NS,
        t,
        tn,
        setActiveLocale,
        detectLocaleId,
        onLocaleChange,
        PLACEMENT_KEY,
        PLACEMENT_DOCK,
        PLACEMENT_FOOT,
        FOOT_ENTRY_ID,
        readPlacementMode,
        setPlacementMode,
        placementMode: () => placementMode,
        setPageOpen,
        isPageOpen: () => pageOpen,
        openPage,
        closePage,
        switchPlacement,
        AgentTreeFooterEntry,
      },
    };
  },
});
