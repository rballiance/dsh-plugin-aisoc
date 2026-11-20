// UI 渲染冒烟：桩 React + hooks，逐个执行全部内置 Tab 组件（含 Panel 聚合层）。
// 目的：client.js 是宿主注入的浏览器半区，无 DOM 无法真渲染；此测试保证每个 Tab
// 组件在「加载中」初始态下执行到返回元素树，抓未定义引用/props 拼写类运行时错误。
// 另有「数据态」用例：注入端点返回后重放渲染（rules 数据分支曾只靠宿主实测，2026-11 面板空白报告后补上）。
// 边界声明：不覆盖 React 真实调度、CSS、事件回调——仍需宿主实测。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('client.js：全部内置 Tab 初始渲染不抛错', async () => {
  let factory = null;
  globalThis.window = { __ModuleLoader__: { load: (def) => { factory = def.factory; } } };
  await import(`file://${path.join(root, 'client.js').replace(/\\/g, '/')}`);
  assert.ok(typeof factory === 'function', 'factory 未被捕获');

  // 桩 React：createElement 收集元素；useState 按调用序返回 hookValues[0]（Panel 的当前 Tab），
  // 其余返回初始值；useEffect 不执行（不发请求、不起定时器）。
  let hookValues = [];
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const ReactStub = {
    createElement,
    useState: (init) => {
      const i = hookValues.length;
      hookValues.push(init);
      return [i === 0 ? hookValues[0] : init, () => {}];
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
  };

  const mod = factory(() => ReactStub);
  let PanelComp = null;
  mod.apply({
    locale: { bind: () => (k) => k, register: () => {} },
    effect: () => {},
    slots: {
      // 只捕获 main slot（sidebar.panellist 的 PanelIcon 会覆盖 PanelComp——曾致冒烟渲染假阳性）
      inject: (name, fn) => {
        if (name !== 'main') return;
        const reg = fn();
        reg.component && (PanelComp = reg.component);
      },
      register: (_meta, Comp) => { PanelComp = Comp; return { component: Comp }; },
    },
  });
  assert.ok(typeof PanelComp === 'function', 'AisocPanel 未注册');
  assert.ok(PanelComp.name === 'AisocPanel', `捕获到的是 ${PanelComp.name} 而非 AisocPanel`);

  const props = { t: (k) => k, api: {} };
  const TAB_IDS = ['overview', 'queue', 'alerts', 'cases', 'coverage', 'rules', 'playbooks',
    'intel', 'honeytokens', 'graph', 'operations', 'audit', 'compliance', 'explore', 'settings'];

  // 浅展开：函数组件执行到返回元素树为止（不模拟宿主 slot 聚合外的行为）
  const renderDeep = (el, depth = 0) => {
    if (!el || typeof el !== 'object' || depth > 40) return;
    if (typeof el.type === 'function') { renderDeep(el.type(el.props ?? {}), depth + 1); return; }
    for (const c of el.children ?? []) {
      if (c && typeof c === 'object') renderDeep(c, depth + 1);
      else if (Array.isArray(c)) c.forEach((x) => renderDeep(x, depth + 1));
    }
  };

  for (const id of TAB_IDS) {
    hookValues = [id];
    const tree = PanelComp(props);
    assert.ok(tree && typeof tree === 'object', `Tab ${id}: Panel 未返回元素`);
    assert.doesNotThrow(() => renderDeep(tree), `Tab ${id}: 初始渲染抛错`);
  }
});

test('client.js：rules Tab 数据到达后的渲染分支不抛错', async () => {
  let factory = null;
  globalThis.window = { __ModuleLoader__: { load: (def) => { factory = def.factory; } } };
  // 查询参数绕过 ESM 模块缓存（首个用例已加载过同一 URL）
  await import(`file://${path.join(root, 'client.js').replace(/\\/g, '/')}?data-state`);
  assert.ok(typeof factory === 'function', 'factory 未被捕获');

  // 桩 React：useState 按预置 scripted[i] 返回（无预置则初始值），模拟 useEndpoint 数据已到达
  let scripted = [];
  let hookValues = [];
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const ReactStub = {
    createElement,
    // scripted[i] === undefined 表示"未指定，回落组件初始值"——避免把 undefined 注入 draft/drBusy 等无关位
    useState: (init) => {
      const i = hookValues.length;
      hookValues.push(init);
      const v = i < scripted.length && scripted[i] !== undefined ? scripted[i] : init;
      return [v, () => {}];
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
  };

  const mod = factory(() => ReactStub);
  let PanelComp = null;
  mod.apply({
    locale: { bind: () => (k) => k, register: () => {} },
    effect: () => {},
    slots: {
      inject: (name, fn) => {
        if (name !== 'main') return;
        const reg = fn();
        reg.component && (PanelComp = reg.component);
      },
      register: (_meta, Comp) => { PanelComp = Comp; return { component: Comp }; },
    },
  });
  assert.ok(typeof PanelComp === 'function', 'AisocPanel 未注册');

  const data = {
    items: [
      { id: 'R-WINDOW', name: '窗口规则', severity: 'high', tactic: 'credential-access', technique: 'T1110', enabled: 1, author: 'starter', match: { action: 'auth.login', window: { count: 5, within_ms: 300000 } } },
      { id: 'R-PLAIN', name: '普通规则', severity: 'medium', tactic: null, technique: null, enabled: 0, author: 'imported', description: '示例描述', match: { action: 'audit.log.clear' } },
    ],
    window_state: 2,
  };
  // Panel hooks（tab/timeTick/autoRefresh）+ RulesTab hooks（openId/draft/hours/dr/drBusy/useEndpoint state）
  scripted = ['rules', 0, false, null, undefined, undefined, undefined, undefined, { data, err: null, loading: false }];
  hookValues = [];
  const tree = PanelComp({ t: (k) => k, api: {} });

  const renderDeep = (el, depth = 0) => {
    if (!el || typeof el !== 'object' || depth > 60) return;
    if (typeof el.type === 'function') { renderDeep(el.type(el.props ?? {}), depth + 1); return; }
    const kids = el.children ?? [];
    for (const c of Array.isArray(kids) ? kids : [kids]) {
      if (c && typeof c === 'object') renderDeep(c, depth + 1);
    }
  };
  assert.ok(tree && typeof tree === 'object', 'Panel 未返回元素');
  assert.doesNotThrow(() => renderDeep(tree), 'rules 数据态渲染抛错');
  // 行内 SVG/函数子元素等异常形态由 renderDeep 容错；文本节点跳过
});
