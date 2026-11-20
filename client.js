// AiSOC 浏览器半区 —— 侧栏入口 + SOC 控制台（界面复刻 aisoc-23.4.0 原版视觉语言）
// 挂载契约（dsh-scratchpad 样例核实）：'main' 主列页 + 'sidebar.panellist' 侧栏入口，
// entry id 与 main key 同值关联；__ModuleLoader__.load 的 id 必须等于 package name。
//
// 视觉语言（原版 aisoc-23.4.0 调研结论，纯 React + 内联 CSS 复刻，无组件库——与原版做法一致）：
// - severity 主题无关常量色：critical #ef4444 / high #f97316 / medium #eab308 / low #3b82f6 / info #22c55e
// - 徽章范式：bg {色}/10 + text {色} + border {色}/20（半透明底 + 同色文字 + 半透明边框）
// - 卡片 rounded 12px + 1px 半透明边框，不用阴影；section 头 11px 大写宽字距灰色
// - 主色 #2563eb；数值/IOC 用等宽字体；Live 绿点脉冲；investigating/running 状态点脉冲
// - 页面只读 + 轻引导：写操作（ACK/审批/动作）一律引导到 Agent 工具（架构 §8 单一写入路径）
// - 数据经 document-relative 的 POST api/aisoc（同源 cookie，JSON-RPC 单端点）
window.__ModuleLoader__.load({
  id: 'dsh-plugin-aisoc',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    /** Tab 渲染边界：任一内置 Tab 抛错时显示具体错误 + 重试，而不是整块空白（空白 = 不可诊断） */
    const TabBoundary = React.Component
      ? class extends React.Component {
        constructor(p) { super(p); this.state = { err: null }; }
        static getDerivedStateFromError(err) { return { err }; }
        render() {
          if (this.state.err) {
            return h('div', { className: 'dsh-aisoc-error', style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
              h('span', null, `⚠ 页面渲染出错：${String(this.state.err?.message ?? this.state.err)}`),
              h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: () => this.setState({ err: null }) }, '重试'));
          }
          return this.props.children;
        }
      }
      : null;
    // 宿主 React 暴露 Component 时用边界，否则退化为透传包装器（冒烟桩环境）
    const BodyWrapper = TabBoundary ?? ((props) => props.children ?? null);

    const NS = 'aisoc';
    const PANEL_ID = 'aisoc';

    const dictionaries = {
      zh: {
        'panel.title': 'AiSOC',
        'panel.description': '嵌入式迷你 SOC 控制台。页面只读——ACK、审批、动作等写操作请使用 Agent 工具（经审批门，保持单一写入路径）。',
        'tab.overview': '总览',
        'tab.queue': '工作队列',
        'tab.alerts': '告警队列',
        'tab.cases': '案件',
        'tab.coverage': '覆盖率',
        'tab.rules': '检测目录',
        'tab.playbooks': 'Playbook',
        'tab.intel': '情报',
        'tab.honeytokens': '蜜罐',
        'tab.graph': '实体图',
        'tab.operations': '运营健康',
        'tab.audit': '审计',
        'tab.compliance': '合规',
        'tab.explore': '数据探索',
        'tab.settings': '设置',
        'panel.refresh': '刷新',
        'panel.autorefresh': '自动刷新',
        'panel.loading': '加载中…',
        'panel.error': '无法连接 AiSOC API',
        'panel.empty': '暂无数据',
        'panel.guide': '环境为空——在会话中让 Agent 调 aisoc_load_demo_data 加载六场景演示数据（走真实管道，synthetic 标注）。',
      },
      en: {
        'panel.title': 'AiSOC',
        'panel.description': 'Embedded mini-SOC console. Read-only pages — use Agent tools for ack/approval/actions (single write path).',
        'tab.overview': 'Overview',
        'tab.queue': 'Work Queue',
        'tab.alerts': 'Alerts',
        'tab.cases': 'Cases',
        'tab.coverage': 'Coverage',
        'tab.rules': 'Detection',
        'tab.playbooks': 'Playbooks',
        'tab.intel': 'Intel',
        'tab.honeytokens': 'Honeytokens',
        'tab.graph': 'Graph',
        'tab.operations': 'Operations',
        'tab.audit': 'Audit',
        'tab.compliance': 'Compliance',
        'tab.explore': 'Explore',
        'tab.settings': 'Settings',
        'panel.refresh': 'Refresh',
        'panel.autorefresh': 'Auto-refresh',
        'panel.loading': 'Loading…',
        'panel.error': 'Cannot reach AiSOC API',
        'panel.empty': 'No data',
        'panel.guide': 'Empty environment — ask the Agent to run aisoc_load_demo_data.',
      },
    };

    const SEV_COLORS = {
      critical: '#ef4444',
      high: '#f97316',
      medium: '#eab308',
      low: '#3b82f6',
      info: '#22c55e',
    };
    const BRAND = '#2563eb';

    const css = `
.dsh-aisoc-page{box-sizing:border-box;height:100%;min-height:0;overflow:auto;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:Inter,system-ui,-apple-system,sans-serif;font-size:14px;font-feature-settings:'cv02','cv03','cv11';-webkit-font-smoothing:antialiased}
.dsh-aisoc-page ::selection{background:color-mix(in srgb,${BRAND} 22%,transparent)}
.dsh-aisoc-inner{max-width:1280px;margin:0 auto;padding:28px clamp(16px,3vw,40px) 40px}
.dsh-aisoc-title{margin:0;font-size:20px;font-weight:650;letter-spacing:-.01em;line-height:28px}
.dsh-aisoc-intro{margin:5px 0 0;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary);max-width:820px}
.dsh-aisoc-tabs{display:flex;gap:4px;margin-top:18px;border-bottom:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap}
.dsh-aisoc-tab{min-height:34px;padding:0 13px;margin-bottom:-1px;border:0;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer;transition:color .15s ease,background .15s ease}
.dsh-aisoc-tab:hover{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent)}
.dsh-aisoc-tab[data-active=true]{color:var(--dsw-alias-label-primary);border-bottom-color:${BRAND};font-weight:550;background:transparent}
.dsh-aisoc-main{margin-top:22px}
.dsh-aisoc-sectionhead{font-size:11px;font-weight:550;text-transform:uppercase;letter-spacing:.09em;color:var(--dsw-alias-label-secondary);margin:0 0 8px}
.dsh-aisoc-card{border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1);overflow:hidden;box-shadow:0 1px 2px rgb(0 0 0 / .04),0 0 0 .5px rgb(0 0 0 / .02);transition:border-color .15s ease}
.dsh-aisoc-card:hover{border-color:var(--dsw-alias-border-l2)}
.dsh-aisoc-cardhead{display:flex;align-items:center;gap:8px;padding:11px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12.5px;font-weight:550;letter-spacing:.01em}
.dsh-aisoc-cardbody{padding:14px 16px;overflow:auto}
.dsh-aisoc-spacer{flex:1}
.dsh-aisoc-button{min-height:27px;padding:0 13px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background .15s ease,border-color .15s ease,box-shadow .15s ease,color .15s ease}
.dsh-aisoc-button:hover{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2)}
.dsh-aisoc-button:active{transform:translateY(.5px)}
.dsh-aisoc-button:focus-visible{outline:2px solid color-mix(in srgb,${BRAND} 45%,transparent);outline-offset:1px}
.dsh-aisoc-button[data-active=true]{background:${BRAND};border-color:${BRAND};color:#fff;box-shadow:0 1px 3px color-mix(in srgb,${BRAND} 35%,transparent)}
.dsh-aisoc-grid2{display:grid;grid-template-columns:1fr;gap:16px}
@media(min-width:1000px){.dsh-aisoc-grid2{grid-template-columns:7fr 5fr}}
.dsh-aisoc-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.dsh-aisoc-metric{border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px;box-shadow:0 1px 2px rgb(0 0 0 / .04);transition:border-color .15s ease}
.dsh-aisoc-metric:hover{border-color:var(--dsw-alias-border-l2)}
.dsh-aisoc-num{font-size:25px;font-weight:650;letter-spacing:-.02em;font-variant-numeric:tabular-nums;font-family:'JetBrains Mono',ui-monospace,monospace;line-height:32px}
.dsh-aisoc-mlabel{font-size:11.5px;letter-spacing:.01em;color:var(--dsw-alias-label-secondary);margin-top:2px}
.dsh-aisoc-badge{display:inline-flex;align-items:center;gap:5px;padding:1.5px 9px;border-radius:999px;font-size:11px;font-weight:500;letter-spacing:.01em;border:1px solid}
.dsh-aisoc-badge .dot{width:6px;height:6px;border-radius:50%;display:inline-block}
.dsh-aisoc-pill{display:inline-flex;align-items:center;gap:5px;padding:1.5px 9px;border-radius:999px;font-size:11px;font-family:'JetBrains Mono',ui-monospace,monospace;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
.dsh-aisoc-pill .dot{width:6px;height:6px;border-radius:50%;display:inline-block}
.dsh-aisoc-pill .dot[data-pulse=true]{animation:aisoc-pulse 1.5s infinite}
.dsh-aisoc-mono{font-family:'JetBrains Mono',ui-monospace,monospace;font-size:12px;font-variant-numeric:tabular-nums}
.dsh-aisoc-muted{color:var(--dsw-alias-label-secondary)}
.dsh-aisoc-error{color:var(--dsw-alias-state-error-primary)}
.dsh-aisoc-ok{color:var(--dsw-alias-state-success-primary)}
.dsh-aisoc-guide{border:1px dashed var(--dsw-alias-border-l2);border-radius:14px;padding:14px 16px;color:var(--dsw-alias-label-secondary);font-size:13px}
.dsh-aisoc-rowlist{display:flex;flex-direction:column}
.dsh-aisoc-row{display:flex;align-items:center;gap:10px;margin:0 -16px;padding:10px 16px;border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent);cursor:pointer;border-left:2px solid transparent;transition:background .15s ease,border-left-color .15s ease}
.dsh-aisoc-rowlist>.dsh-aisoc-row:last-child{border-bottom-color:transparent}
.dsh-aisoc-row:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}
.dsh-aisoc-row[data-selected=true]{border-left-color:${BRAND};background:color-mix(in srgb,${BRAND} 7%,transparent)}
.dsh-aisoc-rowtitle{font-size:13px;font-weight:450;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.dsh-aisoc-rowmeta{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}
.dsh-aisoc-casegrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
.dsh-aisoc-casecard{border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1);padding:16px;box-shadow:0 1px 2px rgb(0 0 0 / .04);transition:border-color .15s ease,box-shadow .15s ease}
.dsh-aisoc-casecard:hover{border-color:var(--dsw-alias-border-l2);box-shadow:0 2px 8px rgb(0 0 0 / .06)}
.dsh-aisoc-slider{display:inline-block;width:34px;height:19px;border-radius:10px;background:var(--dsw-alias-label-secondary);position:relative;vertical-align:middle;opacity:.55;flex:none;cursor:pointer;transition:background .2s ease,opacity .2s ease}
.dsh-aisoc-slider:hover{opacity:.8}
.dsh-aisoc-slider[data-on=true]{background:#16a34a;opacity:1}
.dsh-aisoc-slider::after{content:'';position:absolute;top:2.5px;left:2.5px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgb(0 0 0 / .25);transition:left .2s cubic-bezier(.4,0,.2,1)}
.dsh-aisoc-slider[data-on=true]::after{left:17.5px}
.dsh-aisoc-stepdots{display:inline-flex;gap:4px;align-items:center}
.dsh-aisoc-stepdot{width:8px;height:8px;border-radius:50%}
.dsh-aisoc-stepdot[data-st=ok]{background:#22c55e}
.dsh-aisoc-stepdot[data-st=fail]{background:#ef4444}
.dsh-aisoc-stepdot[data-st=run]{background:${BRAND};animation:aisoc-pulse 1.5s infinite}
.dsh-aisoc-stepdot[data-st=skip]{background:var(--dsw-alias-label-secondary);opacity:.4}
.dsh-aisoc-pre{margin:0;padding:11px 13px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 3%,transparent);font-family:'JetBrains Mono',ui-monospace,monospace;font-size:11px;line-height:1.65;overflow:auto;white-space:pre-wrap;word-break:break-all;max-height:280px}
.dsh-aisoc-bartrack{height:6px;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);overflow:hidden}
.dsh-aisoc-barfill{height:100%;border-radius:3px;background:linear-gradient(90deg,color-mix(in srgb,${BRAND} 75%,transparent),${BRAND});transition:width .3s ease}
.dsh-aisoc-live{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-family:'JetBrains Mono',ui-monospace,monospace}
.dsh-aisoc-live .dot{width:7px;height:7px;border-radius:50%;background:#22c55e;animation:aisoc-pulse 1.5s infinite}
@keyframes aisoc-pulse{0%,100%{opacity:1}50%{opacity:.35}}
.dsh-aisoc-underline-tabs{display:flex;gap:16px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:12px}
.dsh-aisoc-utab{border:0;background:transparent;padding:6px 2px;font:inherit;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px;transition:color .15s ease}
.dsh-aisoc-utab:hover{color:var(--dsw-alias-label-primary)}
.dsh-aisoc-utab[data-active=true]{color:var(--dsw-alias-label-primary);border-bottom-color:${BRAND};font-weight:500}
.dsh-aisoc-countcards{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px;margin-bottom:14px}
.dsh-aisoc-countcard{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;cursor:pointer;text-align:left;font:inherit;color:inherit;transition:border-color .15s ease,background .15s ease}
.dsh-aisoc-countcard:hover{border-color:var(--dsw-alias-border-l2)}
.dsh-aisoc-countcard[data-active=true]{border-color:color-mix(in srgb,${BRAND} 50%,transparent);background:color-mix(in srgb,${BRAND} 6%,transparent)}
.dsh-aisoc-empty{border:1px dashed var(--dsw-alias-border-l2);border-radius:14px;padding:28px;text-align:center;color:var(--dsw-alias-label-secondary)}
.dsh-aisoc-cardbody::-webkit-scrollbar,.dsh-aisoc-pre::-webkit-scrollbar{width:8px;height:8px}
.dsh-aisoc-cardbody::-webkit-scrollbar-thumb,.dsh-aisoc-pre::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 30%,transparent);border-radius:4px}
.dsh-aisoc-cardbody::-webkit-scrollbar-track,.dsh-aisoc-pre::-webkit-scrollbar-track{background:transparent}
.dsh-aisoc-spinner{display:inline-block;width:14px;height:14px;border:2px solid color-mix(in srgb,var(--dsw-alias-label-secondary) 30%,transparent);border-top-color:var(--dsw-alias-label-secondary);border-radius:50%;animation:aisoc-spin .8s linear infinite;vertical-align:-2px;margin-right:7px;flex:none}
@keyframes aisoc-spin{to{transform:rotate(360deg)}}
.dsh-aisoc-row:focus-visible,.dsh-aisoc-slider:focus-visible,.dsh-aisoc-countcard:focus-visible,.dsh-aisoc-tab:focus-visible,.dsh-aisoc-utab:focus-visible{outline:2px solid color-mix(in srgb,${BRAND} 45%,transparent);outline-offset:1px;border-radius:4px}
.dsh-aisoc-button:disabled,.dsh-aisoc-button[aria-disabled=true]{opacity:.45;cursor:not-allowed;transform:none;background:transparent}
.dsh-aisoc-tabsep{width:1px;align-self:stretch;background:var(--dsw-alias-border-l1);margin:6px 5px;flex:none}
.dsh-aisoc-toast{position:fixed;top:14px;right:16px;z-index:99999;display:flex;align-items:center;gap:8px;padding:9px 14px;border-radius:10px;font-size:12.5px;font-family:Inter,system-ui,-apple-system,sans-serif;color:#fff;box-shadow:0 4px 16px rgb(0 0 0 / .18);animation:aisoc-toast-in .18s ease;max-width:420px}
.dsh-aisoc-toast[data-kind=ok]{background:#15803d}
.dsh-aisoc-toast[data-kind=err]{background:#dc2626}
@keyframes aisoc-toast-in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion: reduce){.dsh-aisoc-toast{animation:none}.dsh-aisoc-live .dot,.dsh-aisoc-pill .dot[data-pulse=true],.dsh-aisoc-stepdot[data-st=run]{animation:none}}
@media(max-width:767px){.dsh-aisoc-inner{padding:16px 14px 24px}}
`;

    async function callApi(endpoint, payload) {
      const res = await fetch('api/aisoc', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint, payload: payload ?? null }),
      });
      return res.json();
    }

    let toastTimer = null;
    /** 轻量反馈 Toast（role=status，3.2s 自动消失）——替代原生 alert，避免打断流 */
    function showToast(msg, kind) {
      const old = document.querySelector('.dsh-aisoc-toast');
      if (old) old.remove();
      if (toastTimer) clearTimeout(toastTimer);
      const el = document.createElement('div');
      el.className = 'dsh-aisoc-toast';
      el.dataset.kind = kind ?? 'ok';
      el.setAttribute('role', 'status');
      el.textContent = (kind === 'err' ? '✗ ' : '✓ ') + msg;
      document.body.appendChild(el);
      toastTimer = setTimeout(() => { el.remove(); toastTimer = null; }, 3200);
    }

    /** 写操作助手：确认 → 同源调用写端点 → Toast 反馈 → 完成回调（刷新列表） */
    function mutate(endpoint, payload, { confirmText, then, success } = {}) {
      if (confirmText && !window.confirm(confirmText)) return;
      callApi(endpoint, payload)
        .then((r) => {
          if (r.ok) showToast(success ?? '操作已完成');
          else showToast(`操作失败：${r.error?.message ?? '未知错误'}`, 'err');
          if (then) then();
        })
        .catch(() => showToast('操作失败：网络错误', 'err'));
    }

    // 自动刷新信号：AisocPanel 每 30s 心跳写入；非 0 时所有 useEndpoint 的 load 依赖变化 → 当前页数据重载。
    // 闭包内全局而非 props 传递——内置 Tab 与外部注入 Tab（api.useEndpoint）走同一实现，零改造受益。
    let liveTick = 0;

    /** 懒加载端点 hook */
    function useEndpoint(endpoint, payload) {
      const [state, setState] = useState({ data: null, err: null, loading: true });
      const key = JSON.stringify(payload ?? null);
      const rt = liveTick;
      const load = useCallback(() => {
        setState((s) => ({ ...s, err: null, loading: true }));
        callApi(endpoint, payload)
          .then((r) => setState({
            data: r.ok ? r.data : null,
            err: r.ok ? null : (r.error?.message ?? String(r.error ?? 'error')),
            loading: false,
          }))
          .catch(() => setState({ data: null, err: 'network', loading: false }));
      }, [endpoint, key, rt]); // eslint-disable-line react-hooks/exhaustive-deps
      useEffect(() => { load(); }, [load]);
      return { ...state, load };
    }

    const dash = (v) => (v === undefined || v === null || v === '' ? '—' : String(v));

    const SEV_ZH = { critical: '严重', high: '高', medium: '中', low: '低', info: '信息' };
    const STATUS_ZH = {
      open: '待处理', investigating: '调查中', triaged: '已分诊', ack: '已认领',
      closed: '已关闭', resolved: '已解决', completed: '已完成', failed: '失败',
      running: '运行中', pending: '待审批', cancelled: '已取消', new: '新建',
    };

    function relTime(iso) {
      const t = Date.parse(iso ?? '');
      if (!Number.isFinite(t)) return '—';
      const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
      if (s < 60) return `${s} 秒前`;
      if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
      if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
      return `${Math.floor(s / 86400)} 天前`;
    }

    // —— 原版徽章范式：半透明底 + 同色文字 + 半透明边框 ——
    function sevBadge(sev) {
      const c = SEV_COLORS[sev] ?? '#6b7280';
      return h('span', { className: 'dsh-aisoc-badge', style: { background: `${c}1a`, color: c, borderColor: `${c}33` } },
        h('span', { className: 'dot', style: { background: c } }), SEV_ZH[sev] ?? dash(sev));
    }

    const STATUS_COLORS = {
      open: '#3b82f6', investigating: '#22c55e', triaged: '#8b5cf6', ack: '#eab308',
      closed: '#6b7280', resolved: '#22c55e', completed: '#22c55e', failed: '#ef4444',
      running: '#2563eb', pending: '#eab308', cancelled: '#6b7280', new: '#3b82f6',
    };

    function statusBadge(status) {
      const c = STATUS_COLORS[status] ?? '#6b7280';
      const pulse = status === 'investigating' || status === 'running';
      return h('span', { className: 'dsh-aisoc-pill', style: pulse ? { color: c, borderColor: `${c}33` } : undefined },
        h('span', { className: 'dot', 'data-pulse': pulse || undefined, style: { background: c } }), STATUS_ZH[status] ?? dash(status));
    }

    function mitreBadge(text) {
      return h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(249,115,22,.1)', color: '#fb923c', borderColor: 'rgba(249,115,22,.2)' } }, dash(text));
    }

    /** ATT&CK 徽标 + 推断来源标注（FEAT-026）：inferred 显示"推断"角标，诚实区分规则标注与行为推断 */
    function tacticBadge(a) {
      if (!a.tactic) return null;
      return h('span', { style: { display: 'inline-flex', gap: 4, alignItems: 'center', flex: 'none' } },
        mitreBadge(a.tactic),
        a.tactic_source === 'inferred' ? h('span', { className: 'dsh-aisoc-badge', title: '战术由行为特征动态推断（规则未声明 mitre）', style: { background: 'rgba(148,163,184,.12)', color: '#94a3b8', borderColor: 'rgba(148,163,184,.25)', fontSize: 10 } }, '推断') : null);
    }

    function langBadge(text) {
      return h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(59,130,246,.1)', color: '#60a5fa', borderColor: 'rgba(59,130,246,.2)' } }, dash(text));
    }

    function liveCapsule() {
      return h('span', { className: 'dsh-aisoc-live' }, h('span', { className: 'dot' }), '实时');
    }

    function sectionHead(text) {
      return h('div', { className: 'dsh-aisoc-sectionhead' }, text);
    }

    function Card(props) {
      const kids = [];
      kids.push(h('div', { className: 'dsh-aisoc-cardhead' },
        props.title,
        h('span', { className: 'dsh-aisoc-spacer' }),
        props.extra ?? null,
        props.onRefresh ? h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: props.onRefresh, title: '刷新', 'aria-label': '刷新' }, '⟳') : null));
      kids.push(h('div', { className: 'dsh-aisoc-cardbody' }, props.children ?? null));
      return h('div', { className: 'dsh-aisoc-card' }, kids);
    }

    function ErrorOrEmpty(props) {
      if (props.err) return h('div', { className: 'dsh-aisoc-error', style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('span', null, `⚠ ${props.err}`),
        props.retry ? h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: props.retry }, '重试') : null);
      if (props.loading) return h('div', { className: 'dsh-aisoc-muted', style: { display: 'flex', alignItems: 'center' } },
        h('span', { className: 'dsh-aisoc-spinner', 'aria-hidden': 'true' }), props.t('panel.loading'));
      if (props.empty) {
        return props.guide
          ? h('div', { className: 'dsh-aisoc-guide' }, `💡 ${props.t('panel.guide')}`)
          : h('div', { className: 'dsh-aisoc-muted' }, props.t('panel.empty'));
      }
      return null;
    }

    /** 键盘激活（role=button/switch 的 Enter/Space 语义） */
    const keyActivate = (fn) => (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(e); }
    };
    /** 可点击行/卡的可访问 props：键盘可达 + 语义 role（视觉不变） */
    function rowButton(onClick) {
      return { role: 'button', tabIndex: 0, onClick, onKeyDown: keyActivate(onClick) };
    }
    /** 真开关（有 onClick）的可访问 props；只读状态指示请用 aria-hidden */
    function switchProps(on, onToggle) {
      return { role: 'switch', tabIndex: 0, 'aria-checked': !!on, onClick: onToggle, onKeyDown: keyActivate(onToggle) };
    }

    function metricCard(num, label, numColor) {
      return h('div', { className: 'dsh-aisoc-metric' },
        h('div', { className: 'dsh-aisoc-num', style: numColor ? { color: numColor } : undefined }, String(num)),
        h('div', { className: 'dsh-aisoc-mlabel' }, label));
    }

    // ============ Tab 1：总览（KPI 条 + 24h 趋势面积图 + 严重度环图 + 战术条形 + Live 流） ============
    function TrendChart(props) {
      const trend = props.trend ?? [];
      const w = 600; const ht = 150;
      const max = Math.max(1, ...trend.map((p) => p.count));
      const step = trend.length > 1 ? w / (trend.length - 1) : w;
      const pts = trend.map((p, i) => `${(i * step).toFixed(1)},${(ht - (p.count / max) * (ht - 12) - 4).toFixed(1)}`);
      const line = pts.length ? `M${pts.join(' L')}` : `M0,${ht}`;
      const area = `${line} L${w},${ht} L0,${ht} Z`;
      return h('svg', { viewBox: `0 0 ${w} ${ht}`, width: '100%', height: 150, preserveAspectRatio: 'none' },
        h('defs', null, h('linearGradient', { id: 'aisoc-ag', x1: 0, y1: 0, x2: 0, y2: 1 },
          h('stop', { offset: '0%', 'stop-color': BRAND, 'stop-opacity': 0.35 }),
          h('stop', { offset: '100%', 'stop-color': BRAND, 'stop-opacity': 0.02 }))),
        h('path', { d: area, fill: 'url(#aisoc-ag)' }),
        h('path', { d: line, fill: 'none', stroke: BRAND, strokeWidth: 2 }));
    }

    function SevDonut(props) {
      const by = props.bySeverity ?? {};
      const order = ['critical', 'high', 'medium', 'low', 'info'];
      const total = order.reduce((s, k) => s + (by[k] ?? 0), 0);
      const R = 52; const C = 2 * Math.PI * R;
      const segs = [];
      let acc = 0;
      for (const k of order) {
        const n = by[k] ?? 0;
        if (n <= 0) continue;
        const frac = n / Math.max(1, total);
        segs.push(h('circle', {
          key: k, cx: 65, cy: 65, r: R, fill: 'none', stroke: SEV_COLORS[k], strokeWidth: 16,
          strokeDasharray: `${(frac * C).toFixed(1)} ${C.toFixed(1)}`,
          strokeDashoffset: (-acc * C).toFixed(1), transform: 'rotate(-90 65 65)',
        }));
        acc += frac;
      }
      segs.push(h('text', { x: 65, y: 62, textAnchor: 'middle', fill: 'var(--dsw-alias-label-primary)', fontSize: 20, fontWeight: 700 }, String(total)));
      segs.push(h('text', { x: 65, y: 80, textAnchor: 'middle', fill: 'var(--dsw-alias-label-secondary)', fontSize: 10 }, '告警'));
      const legend = order.map((k) => h('div', { key: k, style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, lineHeight: '20px' } },
        h('span', { style: { width: 8, height: 8, borderRadius: '50%', background: SEV_COLORS[k], display: 'inline-block' } }),
        `${SEV_ZH[k] ?? k} · ${by[k] ?? 0}`));
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' } },
        h('svg', { width: 130, height: 130 }, segs), legend);
    }

    function OverviewTab(props) {
      const t = props.t;
      const q = useEndpoint('dashboard');
      const c = (q.data && q.data.counts) ?? {};
      const kpis = [
        ['alerts_open', '活动告警'], ['alerts_critical', '严重告警'], ['incidents_open', '未闭事件簇'],
        ['cases_open', '进行中案件'], ['approvals_pending', '待审批'],
      ];
      const kpiCards = h('div', { className: 'dsh-aisoc-metrics' },
        kpis.map(([k, label]) => {
          const warn = (c[k] ?? 0) > 0 && (k === 'alerts_critical' || k === 'approvals_pending');
          return metricCard(c[k] ?? 0, label, warn ? '#f97316' : undefined);
        }));
      const chain = h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } },
        h('span', { className: q.data && q.data.audit_chain_ok ? 'dsh-aisoc-ok' : 'dsh-aisoc-error' },
          `审计哈希链 ${q.data && q.data.audit_chain_ok ? '✓ 完整' : '✗ 异常'}`),
        '　·　只读视图；写操作走 Agent 工具');
      const chartCard = h(Card, { title: '24h 告警趋势', extra: liveCapsule() }, h(TrendChart, { trend: (q.data && q.data.trend) ?? [] }));
      const donutCard = h(Card, { title: '严重度分布' }, h(SevDonut, { bySeverity: (q.data && q.data.by_severity) ?? {} }));
      const chartsRow = h('div', { className: 'dsh-aisoc-grid2' }, chartCard, donutCard);

      const tactics = (q.data && q.data.top_tactics) ?? [];
      const maxTactic = Math.max(1, ...tactics.map((x) => x.count));
      const tacticRows = tactics.map((x) => h('div', { key: x.tactic },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 } },
          h('span', null, x.tactic),
          h('span', { className: 'dsh-aisoc-mono dsh-aisoc-muted' }, String(x.count))),
        h('div', { className: 'dsh-aisoc-bartrack' },
          h('div', { className: 'dsh-aisoc-barfill', style: { width: `${(x.count / maxTactic) * 100}%` } }))));
      const tacticCard = h(Card, { title: 'MITRE 战术 Top 5' },
        tactics.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : tacticRows);

      // SOC 洞察（insights 端点：MTTA/MTTC/成本/SLA + top 规则/实体）
      const qi = useEndpoint('insights');
      const ins = qi.data;
      const insightRow = ins ? h('div', { className: 'dsh-aisoc-metrics' },
        [
          ['平均响应 MTTA', ins.mtta_minutes != null ? `${ins.mtta_minutes} 分` : '—', null],
          ['平均结案 MTTC', ins.mttc_hours != null ? `${ins.mttc_hours} 小时` : '—', null],
          ['调查成本', `$${ins.investigation.cost_usd}`, null],
          ['SLA 逾期案件', String(ins.sla.overdue), ins.sla.overdue > 0 ? '#ef4444' : undefined],
        ].map(([label, n, color]) => h('div', { key: label, className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20, color: color ?? undefined } }, String(n)),
          h('div', { className: 'dsh-aisoc-mlabel' }, label)))) : null;
      const topList = (items, emptyText) => items.length === 0
        ? h('div', { className: 'dsh-aisoc-muted' }, emptyText)
        : h('div', { className: 'dsh-aisoc-rowlist' }, items.map((x) => h('div', { key: x.key, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
            h('span', { className: 'dsh-aisoc-rowtitle' }, dash(x.label)),
            h('span', { className: 'dsh-aisoc-mono dsh-aisoc-muted' }, `${x.count} 次`))));
      const topRulesCard = h(Card, { title: 'Top 5 命中规则' },
        ins ? topList(ins.top_rules ?? [], t('panel.empty')) : null);
      const topEntitiesCard = h(Card, { title: 'Top 5 涉事实体' },
        ins ? topList(ins.top_entities ?? [], t('panel.empty')) : null);

      const live = (q.data && q.data.live) ?? [];
      const liveRows = live.map((a) => h('div', { key: a.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { style: { width: 8, height: 8, borderRadius: '50%', background: SEV_COLORS[a.severity] ?? '#6b7280', flex: 'none' } }),
        h('span', { className: 'dsh-aisoc-rowtitle' }, dash(a.title)),
        h('span', { className: 'dsh-aisoc-rowmeta' }, relTime(a.created_at))));
      const liveCard = h(Card, { title: '实时告警流', extra: liveCapsule() },
        live.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, liveRows));
      const bottomRow = h('div', { className: 'dsh-aisoc-grid2' }, tacticCard, liveCard);

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.data, guide: (c.alerts ?? 0) === 0 }),
        q.data ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
          kpiCards, chain, chartsRow, insightRow,
          h('div', { className: 'dsh-aisoc-grid2' }, topRulesCard, topEntitiesCard),
          bottomRow) : null);
    }

    // ============ Tab 2：告警队列（统计卡 + 卡片行 + 右侧 Investigation Rail） ============
    function AlertsTab(props) {
      const t = props.t;
      const [scope, setScope] = useState('open');
      const [selId, setSelId] = useState(null);
      const q = useEndpoint('alerts', { status: scope });
      const items = (q.data && q.data.items) ?? [];
      const sel = items.find((a) => a.id === selId) ?? null;
      const countOf = (sev) => items.filter((a) => a.severity === sev).length;
      const stats = [
        ['总数', items.length, null], ['严重', countOf('critical'), '#ef4444'],
        ['高', countOf('high'), '#f97316'], ['未关闭', items.filter((a) => a.status !== 'closed').length, null],
      ];
      const statCards = h('div', { className: 'dsh-aisoc-metrics', style: { marginBottom: 14 } },
        stats.map(([label, n, color]) => h('div', { key: label, className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20, color: color ?? undefined } }, String(n)),
          h('div', { className: 'dsh-aisoc-mlabel' }, label))));

      const rows = items.map((a) => h('div', {
        key: a.id, className: 'dsh-aisoc-row', 'data-selected': a.id === selId || undefined,
        'aria-label': `告警 ${dash(a.title)}`,
        ...rowButton(() => setSelId(a.id === selId ? null : a.id)),
      },
        h('span', { style: { width: 9, height: 9, borderRadius: '50%', background: SEV_COLORS[a.severity] ?? '#6b7280', flex: 'none' } }),
        h('span', { className: 'dsh-aisoc-rowtitle' }, dash(a.title)),
        tacticBadge(a),
        statusBadge(a.status),
        h('span', { className: 'dsh-aisoc-rowmeta' }, relTime(a.created_at))));
      const listCard = h(Card, {
        title: '告警列表',
        extra: h('button', {
          type: 'button', className: 'dsh-aisoc-button', 'data-active': scope === 'all' || undefined,
          onClick: () => setScope(scope === 'open' ? 'all' : 'open'),
        }, scope === 'open' ? '仅 open' : '全部'),
        onRefresh: q.load,
      }, h('div', { className: 'dsh-aisoc-rowlist' }, rows));

      const railBody = sel
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
            h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } }, sevBadge(sel.severity), statusBadge(sel.status), tacticBadge(sel)),
            h('div', { style: { fontSize: 13 } }, dash(sel.title)),
            h('div', { className: 'dsh-aisoc-mono dsh-aisoc-muted' }, `${dash(sel.entity)} · ${relTime(sel.created_at)}`),
            sel.verdict ? h('div', null, sectionHead('自动分诊'),
              h('span', { className: 'dsh-aisoc-pill' }, `结论: ${dash(sel.verdict)}`),
              h('span', { className: 'dsh-aisoc-pill', style: { marginLeft: 6 } }, `置信度: ${dash(sel.confidence)}`)) : null,
            sel.rationale ? h('div', null, sectionHead('分析叙述'),
              h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, whiteSpace: 'pre-wrap' } }, dash(sel.rationale))) : null,
            h('div', null, sectionHead('原始详情'),
              h('pre', { className: 'dsh-aisoc-pre' }, JSON.stringify(sel, null, 2))),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: () => mutate('alert_update', { id: sel.id, action: 'ack', by: 'console' }, { then: q.load }) }, 'ACK 认领'),
              sel.status !== 'closed' ? h('button', {
                type: 'button', className: 'dsh-aisoc-button',
                onClick: () => {
                  const reason = window.prompt(`关闭告警 ${sel.id} 的原因：`);
                  if (reason === null) return;
                  mutate('alert_update', { id: sel.id, action: 'close', by: 'console', reason }, { then: q.load });
                },
              }, '关闭') : null,
              h('button', {
                type: 'button', className: 'dsh-aisoc-button',
                onClick: () => {
                  const title = window.prompt('新工单标题：');
                  if (!title) return;
                  mutate('ticket_create', { title, alert_id: sel.id }, { then: q.load });
                },
              }, '建工单'),
              h('button', {
                type: 'button', className: 'dsh-aisoc-button',
                onClick: () => mutate('case_create', {
                  title: `[${sel.severity ?? 'medium'}] ${sel.title ?? sel.id}`,
                  priority: sel.severity ?? 'medium',
                  alert_ids: [sel.id],
                }, { then: q.load }),
              }, '立案')),
            h('div', null, sectionHead('建议操作'),
              h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } },
                'AI 分诊 → aisoc_triage_alert ｜ 深入调查 → aisoc_investigate_alert ｜ 详情 → aisoc_get_alert_detail')))
        : h('div', { className: 'dsh-aisoc-muted' }, '在左侧选择一条告警查看分诊详情。');
      const rail = h('div', null,
        sectionHead('调查侧栏'),
        h(Card, { title: sel ? dash(sel.id) : '未选中告警' }, railBody));

      return h('div', null,
        statCards,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && items.length === 0, guide: scope === 'open' }),
        h('div', { className: 'dsh-aisoc-grid2' }, listCard, rail));
    }

    // ============ Tab 3：案件（状态计数卡 + 卡片网格 + investigating 脉冲 + 时间线） ============
    function CasesTab(props) {
      const t = props.t;
      const [filter, setFilter] = useState('all');
      const [openId, setOpenId] = useState(null);
      const q = useEndpoint('cases');
      const all = (q.data && q.data.items) ?? [];
      const statusOf = (x) => x.status ?? 'new';
      const buckets = [
        ['all', '全部'], ['new', '新建'], ['investigating', '调查中'], ['resolved', '已解决'], ['closed', '已关闭'],
      ];
      const shown = filter === 'all' ? all : all.filter((x) => statusOf(x) === filter);
      const notesOf = (id) => ((q.data && q.data.notes) ?? []).filter((n) => n.case_id === id);

      const countCards = h('div', { className: 'dsh-aisoc-countcards' },
        buckets.map(([k, label]) => {
          const n = k === 'all' ? all.length : all.filter((x) => statusOf(x) === k).length;
          return h('button', {
            key: k, type: 'button', className: 'dsh-aisoc-countcard', 'data-active': filter === k || undefined,
            onClick: () => setFilter(k),
          },
            h('div', { className: 'dsh-aisoc-num', style: { fontSize: 18 } }, String(n)),
            h('div', { className: 'dsh-aisoc-mlabel' }, label));
        }));

      const cards = shown.map((cs) => {
        const st = statusOf(cs);
        const pulse = st === 'investigating';
        const sc = STATUS_COLORS[st] ?? '#6b7280';
        const kids = [
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
            sevBadge(cs.priority ?? cs.severity),
            h('span', { className: 'dsh-aisoc-pill' },
              h('span', { className: 'dot', 'data-pulse': pulse || undefined, style: { background: sc } }), dash(st)),
            h('span', { className: 'dsh-aisoc-spacer' }),
            h('span', { className: 'dsh-aisoc-rowmeta' }, relTime(cs.created_at))),
          h('div', { style: { fontSize: 13, fontWeight: 500, marginBottom: 6 } }, dash(cs.title)),
          h('div', { className: 'dsh-aisoc-rowmeta' }, `#${dash(cs.id)} · ${notesOf(cs.id).length} 条笔记`),
        ];
        if (openId === cs.id) {
          kids.push(h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
            st !== 'closed' ? h('button', {
              type: 'button', className: 'dsh-aisoc-button',
              onClick: (e) => {
                e.stopPropagation();
                const note = window.prompt(`结案 ${cs.id} 的备注：`);
                if (note === null) return;
                mutate('case_update', { id: cs.id, action: 'close', note }, { then: q.load });
              },
            }, '结案') : h('button', {
              type: 'button', className: 'dsh-aisoc-button',
              onClick: (e) => { e.stopPropagation(); mutate('case_update', { id: cs.id, action: 'reopen' }, { then: q.load }); },
            }, '重开'),
            h('button', {
              type: 'button', className: 'dsh-aisoc-button',
              onClick: (e) => {
                e.stopPropagation();
                const title = window.prompt('新工单标题：');
                if (!title) return;
                mutate('ticket_create', { title, alert_id: (Array.isArray(cs.alert_ids) ? cs.alert_ids : [])[0] ?? null }, { then: q.load });
              },
            }, '建工单')));
          kids.push(h(CaseDetailLazy, { id: cs.id, t }));
        }
        return h('div', {
          key: cs.id, className: 'dsh-aisoc-casecard', style: { cursor: 'pointer' },
          'aria-label': `案件 ${dash(cs.title)}`,
          ...rowButton(() => setOpenId(openId === cs.id ? null : cs.id)),
        }, kids);
      });

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && all.length === 0, guide: true }),
        countCards,
        h('div', { className: 'dsh-aisoc-casegrid' }, cards),
        shown.length > 0 ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '展开案件卡可直接结案/重开/建工单；深度调查 → aisoc_investigate_alert') : null);
    }

    // ============ Tab 4：检测目录（卡片行 + 语言徽标 + 只读滑块 + 规则详情展开） ============
    function RulesTab(props) {
      const t = props.t;
      const [openId, setOpenId] = useState(null);
      const q = useEndpoint('rules');
      // —— 规则试运行（dry-run）：草稿规则回放近 N 小时事件，上线前评估噪声 ——
      const [draft, setDraft] = useState('{\n  "id": "DRAFT-MY-RULE",\n  "name": "我的新规则",\n  "severity": "high",\n  "match": { "action": "auth.login", "window": { "count": 5, "within_ms": 300000 } }\n}');
      const [hours, setHours] = useState('24');
      const [dr, setDr] = useState(null);
      const [drBusy, setDrBusy] = useState(false);
      const runDry = () => {
        if (drBusy) return;
        let rule;
        try { rule = JSON.parse(draft); } catch (e) { setDr({ err: `JSON 解析失败：${e.message}` }); return; }
        setDrBusy(true);
        callApi('dry_run_rule', { rule, hours: Number(hours) || 24 })
          .then((r) => setDr(r.ok ? r.data : { err: r.error?.message ?? '试运行失败' }))
          .catch(() => setDr({ err: '网络错误' }))
          .finally(() => setDrBusy(false));
      };
      const items = (q.data && q.data.items) ?? [];
      const rows = [];
      for (const r of items) {
        rows.push(h('div', {
          key: r.id, className: 'dsh-aisoc-row', 'data-selected': openId === r.id || undefined,
          'aria-label': `规则 ${dash(r.name)}`,
          ...rowButton(() => setOpenId(openId === r.id ? null : r.id)),
        },
          langBadge('AISOC'),
          sevBadge(r.severity),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: 13, fontWeight: 500 } }, dash(r.name)),
            h('div', { className: 'dsh-aisoc-rowmeta' },
              `${dash(r.id)} · ${dash(r.tactic)}/${dash(r.technique)}${r.match && r.match.window ? ` · window ${r.match.window.count}/${Math.round(r.match.window.within_ms / 60000)}min` : ''}`)),
          h('span', {
            className: 'dsh-aisoc-slider', 'data-on': r.enabled !== false || undefined,
            title: r.enabled === false ? '点击启用规则' : '点击停用规则（必填原因，进审计链）',
            ...switchProps(r.enabled !== false, (e) => {
              e.stopPropagation();
              const enabling = r.enabled === false;
              const reason = window.prompt(enabling ? `启用规则 ${r.id} 的原因（可留空）：` : `停用规则 ${r.id} 的原因（必填）：`);
              if (enabling ? reason === null : !reason) return;
              mutate('rule_toggle', { id: r.id, enabled: enabling, reason: reason || undefined }, { then: q.load });
            }),
          })));
        if (openId === r.id) {
          rows.push(h('div', { key: `${r.id}:detail`, style: { margin: '0 -16px', padding: '6px 16px 12px 30px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
            sectionHead('规则体（match 声明式条件）'),
            h('pre', { className: 'dsh-aisoc-pre' }, JSON.stringify(r.match, null, 2)),
            r.description ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 6 } }, dash(r.description)) : null,
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 } },
              h('div', { className: 'dsh-aisoc-rowmeta', style: { flex: 1 } },
                `来源 ${dash(r.author ?? r.source)} ｜ 严重度 ${SEV_ZH[r.severity] ?? dash(r.severity)} ｜ 统计 → aisoc_rule_stats ｜ 详情 → aisoc_get_rule`),
              h('button', {
                type: 'button', className: 'dsh-aisoc-button',
                onClick: () => {
                  if (!window.confirm(`删除规则 ${r.id}？删除记录进审计链`)) return;
                  callApi('rule_delete', { id: r.id }).then(q.load);
                },
              }, '删除'))));
        }
      }
      const summary = q.data
        ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginBottom: 10 } },
            `${items.length} 条规则 · 窗口状态 ${q.data.window_state ?? 0} 组 · AISOC 语言徽标（内置声明式规则）`)
        : null;
      // 试运行结果块（**条件求值**：封装为函数，仅在 dryResult 守卫内调用——
      // 此前为无条件 const，dr=null 时 dr.scanned 抛 TypeError 崩掉整页，靠 ErrorBoundary 才暴露）
      const dryMetricsBlock = () => h('div', { className: 'dsh-aisoc-metrics' },
        [['扫描事件', dr.scanned], ['条件命中', dr.matched], ['预计新告警', dr.would_alert]].map(([label, n]) => {
          const color = dr.would_alert >= 100 ? '#ef4444' : dr.would_alert >= 20 ? '#f97316' : undefined;
          return h('div', { key: label, className: 'dsh-aisoc-metric', style: { padding: '8px 12px' } },
            h('div', { className: 'dsh-aisoc-num', style: { fontSize: 18, color } }, String(n)),
            h('div', { className: 'dsh-aisoc-mlabel' }, label));
        }),
        dr.would_alert >= 20 ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 6, flexBasis: '100%' } },
          '预计告警偏多——考虑收紧 match 条件或加 window 聚合，避免上线即噪声') : null);
      const drySamplesBlock = () => dr.samples && dr.samples.length ? h('div', { style: { marginTop: 10 } },
        sectionHead(`命中样本（前 ${dr.samples.length}）`),
        h('div', { className: 'dsh-aisoc-rowlist' }, dr.samples.slice(0, 10).map((s, i) =>
          h('div', { key: i, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
            h('span', { className: 'dsh-aisoc-mono', style: { fontSize: 11 } }, relTime(s.occurred_at)),
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 12.5 } }, dash(s.action)),
              h('div', { className: 'dsh-aisoc-rowmeta dsh-aisoc-mono', style: { fontSize: 11 } }, dash(s.entity))),
            h('span', { className: 'dsh-aisoc-pill' }, SEV_ZH[s.severity] ?? dash(s.severity)))))) : null;
      const drySourcesBlock = () => dr.by_source && dr.by_source.length ? h('div', { style: { marginTop: 10 } },
        sectionHead('来源分布'),
        h('div', { className: 'dsh-aisoc-rowlist' }, dr.by_source.map((x) =>
          h('div', { key: x.source, style: { marginBottom: 6 } },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 } },
              h('span', null, dash(x.source)),
              h('span', { className: 'dsh-aisoc-mono dsh-aisoc-muted' }, String(x.count))),
            h('div', { className: 'dsh-aisoc-bartrack' },
              h('div', { className: 'dsh-aisoc-barfill', style: { width: `${Math.round((x.count / dr.by_source[0].count) * 100)}%` } })))))) : null;
      const dryResult = !dr || dr.err ? null : h('div', { style: { marginTop: 10 } },
        dryMetricsBlock(),
        dr.note ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 6 } }, dr.note) : null,
        dr.dedup_note ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 11, marginTop: 4 } }, dr.dedup_note) : null,
        drySamplesBlock(),
        drySourcesBlock());
      const dryCard = h(Card, { title: '规则试运行（dry-run——不落告警，上线前评估噪声）' },
        h('textarea', {
          className: 'dsh-aisoc-pre', value: draft, rows: 6,
          style: { width: '100%', resize: 'vertical', marginBottom: 8 },
          'aria-label': '规则 JSON（Ctrl+Enter 试运行）',
          onChange: (e) => setDraft(e.target.value),
          onKeyDown: (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runDry(); } },
          spellCheck: false,
        }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: runDry, disabled: drBusy || !draft.trim() }, drBusy ? '回放中…' : '试运行'),
          h('span', { className: 'dsh-aisoc-rowmeta' }, '回放窗口'),
          h('select', {
            value: hours, onChange: (e) => setHours(e.target.value), 'aria-label': '回放时间窗',
            style: { minHeight: 27, fontSize: 12, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', font: 'inherit' },
          }, ['1', '6', '24', '72', '168', '720'].map((v) => h('option', { key: v, value: v }, `${v} 小时`))),
          dr && !dr.err ? h('span', { className: 'dsh-aisoc-rowmeta' }, `扫描 ${dr.scanned} 条事件`) : null,
          dr && dr.err ? h('span', { className: 'dsh-aisoc-error', style: { fontSize: 12 } }, `⚠ ${dr.err}`) : null),
        dryResult,
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 8 } },
          '试运行是纯只读模拟（不落告警、不写窗口状态）；满意后经 Agent 工具 aisoc_import_rules 导入（进审计链）'));
      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && items.length === 0, guide: true }),
        summary,
        h(Card, { title: '检测目录', onRefresh: q.load }, h('div', { className: 'dsh-aisoc-rowlist' }, rows)),
        dryCard,
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '规则详情 → aisoc_get_rule ｜ 目录 → aisoc_list_rules ｜ 命中统计 → aisoc_rule_stats ｜ 试运行 → aisoc_dry_run_rule'));
    }

    // ============ Tab 5：Playbook（三下划线 tab：Playbooks(N) / Run History / Approvals；run 步骤圆点） ============
    function stepDots(run) {
      const dots = [];
      const steps = Array.isArray(run.steps) ? run.steps : null;
      if (!steps) {
        const done = Number(run.current_step ?? 0) || 0;
        const total = Math.min(8, Math.max(1, done || 1));
        for (let i = 0; i < total; i++) {
          let st = 'skip';
          if (i < done) st = 'ok';
          else if (run.status === 'failed' && i === done) st = 'fail';
          dots.push(h('span', { key: i, className: 'dsh-aisoc-stepdot', 'data-st': st }));
        }
        return h('span', { className: 'dsh-aisoc-stepdots' }, dots);
      }
      steps.slice(0, 8).forEach((s, i) => {
        const st = s.status === 'completed' || s.status === 'ok' ? 'ok'
          : s.status === 'failed' ? 'fail'
            : s.status === 'running' ? 'run' : 'skip';
        dots.push(h('span', { key: i, className: 'dsh-aisoc-stepdot', 'data-st': st }));
      });
      return h('span', { className: 'dsh-aisoc-stepdots' }, dots);
    }

    function PlaybooksTab(props) {
      const t = props.t;
      const [sub, setSub] = useState('pbs');
      const [openPb, setOpenPb] = useState(null);
      const q = useEndpoint('playbooks');
      const pbs = (q.data && q.data.items) ?? [];
      const runs = (q.data && q.data.runs) ?? [];
      const aps = (q.data && q.data.approvals_pending) ?? [];

      const pbRows = [];
      for (const p of pbs) {
        pbRows.push(h('div', {
          key: p.id, className: 'dsh-aisoc-row', 'data-selected': openPb === p.id || undefined,
          'aria-label': `Playbook ${dash(p.name)}`,
          ...rowButton(() => setOpenPb(openPb === p.id ? null : p.id)),
        },
          h('span', { className: 'dsh-aisoc-slider', 'data-on': p.enabled !== false || undefined, 'aria-hidden': 'true' }),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: 13, fontWeight: 500 } }, dash(p.name)),
            h('div', { className: 'dsh-aisoc-rowmeta' }, `${dash(p.id)} · ${Array.isArray(p.steps) ? `${p.steps.length} 个步骤` : dash(p.steps)}`)),
          h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(239,68,68,.1)', color: '#f87171', borderColor: 'rgba(239,68,68,.2)' } }, '告警触发')));
        if (openPb === p.id) {
          const steps = Array.isArray(p.steps) ? p.steps : [];
          pbRows.push(h('div', { key: `${p.id}:detail`, style: { margin: '0 -16px', padding: '6px 16px 12px 30px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
            sectionHead(`步骤编排（${steps.length}）`),
            steps.length === 0 ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } }, '—') :
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, steps.map((s, i) =>
                h('div', { key: i, className: 'dsh-aisoc-mono', style: { fontSize: 12, display: 'flex', alignItems: 'center', gap: 8 } },
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `${i + 1}.`),
                  h('span', null, dash(s.action ?? s.verb ?? s.name ?? JSON.stringify(s))),
                  s.approval ? h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(234,179,8,.1)', color: '#facc15', borderColor: 'rgba(234,179,8,.2)' } }, '审批暂停') : null))),
            h('div', { className: 'dsh-aisoc-rowmeta', style: { marginTop: 8 } },
              `触发 ${dash(JSON.stringify(p.trigger ?? {}))} ｜ 版本 ${dash(p.version)} ｜ 运行 → aisoc_start_playbook`)));
        }
      }
      const pbCard = h(Card, { title: 'Playbook 列表', onRefresh: q.load },
        h('div', { className: 'dsh-aisoc-rowlist' }, pbRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '启动 → aisoc_start_playbook ｜ 开关调整走 cordis.patch.yml 配置'));

      const runRows = runs.map((r) => h('div', { key: r.id, style: { display: 'flex', alignItems: 'center', gap: 10, margin: '0 -16px', padding: '10px 16px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
        statusBadge(r.status),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, dash(r.playbook_id)),
          h('div', { className: 'dsh-aisoc-rowmeta dsh-aisoc-mono' }, `${dash(r.id)} · 告警 ${dash(r.alert_id)}`)),
        stepDots(r)));
      const runCard = h(Card, { title: '运行历史' },
        runs.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, runRows),
        runs.length === 0 ? null : h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '圆点 = 步骤状态（绿完成/红失败/蓝运行中/灰跳过）'));

      const apRows = aps.map((a) => h('div', { key: a.id, style: { display: 'flex', alignItems: 'center', gap: 10, margin: '0 -16px', padding: '10px 16px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
        h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(234,179,8,.1)', color: '#facc15', borderColor: 'rgba(234,179,8,.2)' } }, '待审批'),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, `${dash(a.playbook_id)} · 步骤 ${dash(a.step)}`),
          h('div', { className: 'dsh-aisoc-rowmeta' }, dash(a.reason)))));
      const apCard = h(Card, { title: '待审批队列' },
        aps.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, '无待审批项') : h('div', { className: 'dsh-aisoc-rowlist' }, apRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '决议 → aisoc_approve_step（approved 后从暂停点恢复；rejected 终止）｜ 列表 → aisoc_list_pending_approvals'));

      const tabs = h('div', { className: 'dsh-aisoc-underline-tabs' },
        h('button', { type: 'button', className: 'dsh-aisoc-utab', 'data-active': sub === 'pbs' || undefined, onClick: () => setSub('pbs') }, `Playbook (${pbs.length})`),
        h('button', { type: 'button', className: 'dsh-aisoc-utab', 'data-active': sub === 'runs' || undefined, onClick: () => setSub('runs') }, '运行历史'),
        h('button', { type: 'button', className: 'dsh-aisoc-utab', 'data-active': sub === 'aps' || undefined, onClick: () => setSub('aps') }, `待审批 (${aps.length})`));

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && pbs.length === 0 && runs.length === 0, guide: true }),
        tabs,
        sub === 'pbs' ? pbCard : null,
        sub === 'runs' ? runCard : null,
        sub === 'aps' ? apCard : null);
    }

    // ============ Tab 6：情报（统计卡 + 类型彩色徽标 + 等宽 IOC + 置信度三档色） ============
    function IntelTab(props) {
      const t = props.t;
      const q = useEndpoint('intel');
      const feeds = (q.data && q.data.feeds) ?? [];
      const iocs = (q.data && q.data.iocs) ?? [];
      const TYPE_COLORS = { ip: '#8b5cf6', domain: '#3b82f6', hash: '#eab308', url: '#f97316', email: '#22c55e', cve: '#ec4899' };
      const malicious = iocs.filter((x) => x.severity === 'critical' || x.severity === 'high').length;

      // 全文检索（FEAT-121：OpenSearch 可达走引擎，否则进程内模糊；source 诚实标注）
      const [sq, setSq] = useState('');
      const [sr, setSr] = useState(null);
      const [sbusy, setSbusy] = useState(false);
      const runSearch = () => {
        if (sbusy || !sq.trim()) return;
        setSbusy(true);
        callApi('intel_search', { query: sq.trim(), limit: 50 })
          .then((r) => setSr(r.ok ? r.data : { query: sq, total: 0, items: [], source: 'error', error: r.error?.message }))
          .catch(() => setSr({ query: sq, total: 0, items: [], source: 'error', error: 'network' }))
          .finally(() => setSbusy(false));
      };
      const searchRows = (sr?.items ?? []).map((x) => h('div', { key: x.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dsh-aisoc-badge', style: { background: `${TYPE_COLORS[x.ioc_type] ?? '#6b7280'}1a`, color: TYPE_COLORS[x.ioc_type] ?? '#6b7280', borderColor: `${TYPE_COLORS[x.ioc_type] ?? '#6b7280'}33` } }, dash(x.ioc_type)),
        h('span', { className: 'dsh-aisoc-mono', style: { fontSize: 12, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, dash(x.ioc_value)),
        h('span', { className: 'dsh-aisoc-rowmeta' }, `${dash(x.source)} · 置信 ${dash(x.confidence)}`),
        h('button', {
          type: 'button', className: 'dsh-aisoc-button', title: '从情报库删除', 'aria-label': '删除该 IOC',
          onClick: () => {
            if (!window.confirm(`删除 IOC ${x.ioc_value}？删除记录进审计链`)) return;
            callApi('ioc_delete', { value: x.ioc_value }).then(q.load);
          },
        }, '×')));
      const searchCard = h(Card, { title: `情报检索${sr ? `（${sr.total} 命中 · ${dash(sr.source)}）` : ''}` },
        h('div', { style: { display: 'flex', gap: 8, marginBottom: 8 } },
          h('input', {
            value: sq, placeholder: 'IP / 域名 / CVE / 组织名前缀…',
            'aria-label': '情报检索', onChange: (e) => setSq(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') runSearch(); },
            style: { flex: 1, padding: '6px 10px', fontSize: 13 },
          }),
          h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: runSearch, disabled: sbusy || !sq.trim() }, sbusy ? '检索中…' : '检索')),
        sr && sr.error ? h('div', { className: 'dsh-aisoc-error', style: { fontSize: 12 } }, `⚠ ${sr.error}`) : null,
        sr && !sr.error ? (searchRows.length === 0
          ? h('div', { className: 'dsh-aisoc-muted' }, `无命中——${dash(sr.source)} 路径`)
          : h('div', { className: 'dsh-aisoc-rowlist' }, searchRows)) : null,
        !sr ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } }, '输入检索词回车；富化单个 IOC → aisoc_enrich_ioc') : null);

      const statCards = h('div', { className: 'dsh-aisoc-metrics', style: { marginBottom: 14 } },
        h('div', { className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20 } }, String(iocs.length)),
          h('div', { className: 'dsh-aisoc-mlabel' }, 'IOC 指标')),
        h('div', { className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20 } }, String(feeds.length)),
          h('div', { className: 'dsh-aisoc-mlabel' }, '情报源')),
        h('div', { className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20, color: malicious > 0 ? '#ef4444' : undefined } }, String(malicious)),
          h('div', { className: 'dsh-aisoc-mlabel' }, '恶意 IOC')),
        h('div', { className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20 } }, String(new Set(iocs.map((x) => x.type)).size)),
          h('div', { className: 'dsh-aisoc-mlabel' }, '类型数')));

      const iocRows = iocs.slice(0, 50).map((x) => {
        const tc = TYPE_COLORS[(x.type ?? '').toLowerCase()] ?? '#6b7280';
        const conf = Number(x.confidence);
        const confColor = Number.isFinite(conf) ? (conf >= 80 ? '#ef4444' : conf >= 60 ? '#eab308' : undefined) : undefined;
        const kids = [
          h('span', { className: 'dsh-aisoc-badge', style: { background: `${tc}1a`, color: tc, borderColor: `${tc}33` } }, dash(x.type)),
          h('span', { className: 'dsh-aisoc-mono', style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, dash(x.value)),
        ];
        if (Number.isFinite(conf)) kids.push(h('span', { className: 'dsh-aisoc-mono', style: { color: confColor ?? 'var(--dsw-alias-label-secondary)' } }, `${conf}%`));
        kids.push(sevBadge(x.severity));
        kids.push(h('button', {
          type: 'button', className: 'dsh-aisoc-button', title: '从情报库删除（进审计链）', 'aria-label': '删除该 IOC',
          onClick: () => mutate('ioc_delete', { value: x.value }, { confirmText: `删除 IOC ${x.value}？`, then: q.load }),
        }, '×'));
        return h('div', { key: x.id ?? x.value, style: { display: 'flex', alignItems: 'center', gap: 10, margin: '0 -16px', padding: '8px 16px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } }, kids);
      });
      const iocCard = h(Card, {
        title: 'IOC 库',
        extra: h('button', {
          type: 'button', className: 'dsh-aisoc-button',
          onClick: () => {
            const value = window.prompt('IOC 值（IP/域名/CVE…）：');
            if (!value) return;
            const ioc_type = window.prompt('IOC 类型（ip/domain/hash/url/email/cve）：', 'ip');
            if (!ioc_type) return;
            mutate('ioc_upsert', { ioc_type: ioc_type.trim().toLowerCase(), ioc_value: value.trim(), source: 'console' }, { then: q.load });
          },
        }, '添加 IOC'),
      },
        iocs.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, iocRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } }, '富化/检索 → aisoc_enrich_ioc / aisoc_list_iocs'));

      const feedRows = feeds.map((f) => h('div', { key: f.id, style: { display: 'flex', alignItems: 'center', gap: 10, margin: '0 -16px', padding: '8px 16px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
        statusBadge(f.status),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, dash(f.name ?? f.id)),
          h('div', { className: 'dsh-aisoc-rowmeta' }, `${dash(f.kind)} · 最近同步 ${relTime(f.last_synced_at)}`))));
      const feedCard = h(Card, { title: '情报源（intel feeds）', onRefresh: q.load },
        feeds.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, feedRows));

      // 狩猎任务（hunts 端点：状态 + 模板 + 命中数）
      const qh = useEndpoint('hunts');
      const huntRows = ((qh.data && qh.data.items) ?? []).map((x) => h('div', { key: x.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        statusBadge(x.status),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, dash(x.template)),
          h('div', { className: 'dsh-aisoc-rowmeta' }, `${dash(x.trigger)} · 命中 ${dash(x.findings_count)} · ${relTime(x.executed_at ?? x.created_at)}`))));
      const huntCard = h(Card, { title: '狩猎任务', onRefresh: qh.load },
        huntRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, huntRows));

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && iocs.length === 0 && feeds.length === 0, guide: true }),
        statCards,
        searchCard,
        h('div', { className: 'dsh-aisoc-grid2' }, iocCard, feedCard),
        huntCard);
    }

    // ============ Tab：蜜罐（gap A④——只读视图；部署/删除引导到 Agent 工具，单一写入路径） ============
    const HONEY_KIND_ZH = { api_key: '假 API key', account: '诱饵账号', file: '诱饵文件', endpoint: '诱饵端点' };
    function HoneyTab(props) {
      const t = props.t;
      const q = useEndpoint('honeytokens');
      const list = (q.data && q.data.honeytokens) ?? [];
      const triggered = list.filter((x) => (x.triggered_count ?? 0) > 0);
      const statCards = h('div', { className: 'dsh-aisoc-metrics', style: { marginBottom: 14 } },
        [['已投放蜜罐', String(list.length), null],
         ['被触碰过', String(triggered.length), triggered.length > 0 ? '#ef4444' : null],
         ['累计触碰', String(list.reduce((s, x) => s + (x.triggered_count ?? 0), 0)), null]]
          .map(([label, n, color]) => h('div', { key: label, className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
            h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20, color: color ?? undefined } }, n),
            h('div', { className: 'dsh-aisoc-mlabel' }, label))));

      const rows = list.map((x) => h('div', { key: x.id, style: { display: 'flex', alignItems: 'center', gap: 10, margin: '0 -16px', padding: '8px 16px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
        h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(37,99,235,.1)', color: '#60a5fa', borderColor: 'rgba(37,99,235,.25)', flexShrink: 0 } }, HONEY_KIND_ZH[x.kind] ?? dash(x.kind)),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, dash(x.label)),
          h('div', { className: 'dsh-aisoc-rowmeta' },
            h('span', { className: 'dsh-aisoc-mono' }, dash(x.identifier)),
            x.placed_at ? ` · 部署于 ${dash(x.placed_at)}` : '',
            x.enabled === 0 || x.enabled === false ? ' · 已停用' : '')),
        (x.triggered_count ?? 0) > 0
          ? h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(239,68,68,.1)', color: '#ef4444', borderColor: 'rgba(239,68,68,.25)', flexShrink: 0 } }, `⚠ 触碰 ${x.triggered_count} 次`)
          : h('span', { className: 'dsh-aisoc-muted', style: { fontSize: 12, flexShrink: 0 } }, '未被触碰')));

      const listCard = h(Card, { title: `蜜罐清单（${list.length}）——first-touch 即 critical 告警`, onRefresh: q.load },
        rows.length === 0
          ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } },
            '尚未投放蜜罐。对 Agent 说「放一个假 AWS key 蜜罐」或调 aisoc_upsert_honeytoken 投放（正常业务永不触碰的假值，任何事件出现即告警）。')
          : h('div', { className: 'dsh-aisoc-rowlist' }, rows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '部署/停用/删除 → aisoc_upsert_honeytoken / aisoc_delete_honeytoken（写操作走 Agent，审计留痕）｜ 触碰告警在告警队列中标注 rule HT-TOUCH'));

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && list.length === 0, guide: false }),
        q.data ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } }, statCards, listCard) : null);
    }

    // ============ Tab 2：工作队列（queue：待办四类 + SLA 汇总） ============
    function QueueTab(props) {
      const t = props.t;
      const q = useEndpoint('queue');
      // 升级阶梯（escalations 端点：active = 未认领）
      const qe = useEndpoint('escalations');
      const escItems = (qe.data && qe.data.items) ?? [];
      const d = q.data;
      const aging = (d && d.alerts && d.alerts.aging) ?? {};
      const sla = (d && d.sla) ?? {};

      const queueStats = [
        ['待办告警', String((d && d.alerts && d.alerts.unacked) ?? 0), null],
        ['< 2 小时', String(aging.lt2h ?? 0), null],
        ['2–24 小时', String(aging.h2to24 ?? 0), (aging.h2to24 ?? 0) > 0 ? '#f97316' : undefined],
        ['> 24 小时', String(aging.gt24h ?? 0), (aging.gt24h ?? 0) > 0 ? '#ef4444' : undefined],
        ['SLA 逾期', String(sla.overdue ?? 0), (sla.overdue ?? 0) > 0 ? '#ef4444' : undefined],
        ['4h 内临期', String(sla.due_soon ?? 0), (sla.due_soon ?? 0) > 0 ? '#f97316' : undefined],
      ];
      const statCards = h('div', { className: 'dsh-aisoc-metrics', style: { marginBottom: 14 } },
        queueStats.map(([label, n, color]) => h('div', { key: label, className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20, color: color ?? undefined } }, n),
          h('div', { className: 'dsh-aisoc-mlabel' }, label))));

      const alertRows = ((d && d.alerts && d.alerts.items) ?? []).map((a) => h('div', { key: a.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { style: { width: 9, height: 9, borderRadius: '50%', background: SEV_COLORS[a.severity] ?? '#6b7280', flex: 'none' } }),
        h('span', { className: 'dsh-aisoc-rowtitle' }, dash(a.title)),
        tacticBadge(a),
        statusBadge(a.status),
        h('span', { className: 'dsh-aisoc-rowmeta' }, relTime(a.created_at)),
        h('button', { type: 'button', className: 'dsh-aisoc-button', title: 'ACK 认领（升级时钟归零）', onClick: () => mutate('alert_update', { id: a.id, action: 'ack', by: 'console' }, { then: q.load }) }, 'ACK')));
      const alertCard = h(Card, { title: '待办告警（severity 优先级排序）', onRefresh: q.load },
        alertRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, alertRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '行内 ACK 认领（时钟归零）；AI 分诊 → aisoc_triage_alert'));

      const approveRows = ((d && d.approvals) ?? []).map((a) => h('div', { key: a.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(234,179,8,.1)', color: '#facc15', borderColor: 'rgba(234,179,8,.2)' } }, '待审批'),
        h('span', { className: 'dsh-aisoc-rowtitle' }, `${dash(a.playbook_id ?? a.run_id)} · 步骤 ${dash(a.step_index)}`),
        h('span', { className: 'dsh-aisoc-rowmeta' }, relTime(a.created_at))));
      const approveCard = h(Card, { title: `待审批（${((d && d.approvals) ?? []).length}）` },
        approveRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, '无待审批项') : h('div', { className: 'dsh-aisoc-rowlist' }, approveRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } }, '决议 → aisoc_approve_step'));

      const caseRows = ((d && d.cases_investigating) ?? []).map((c) => h('div', { key: c.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dsh-aisoc-pill' },
          h('span', { className: 'dot', 'data-pulse': true, style: { background: '#22c55e' } }), '调查中'),
        h('span', { className: 'dsh-aisoc-rowtitle' }, dash(c.title)),
        h('span', { className: 'dsh-aisoc-rowmeta' }, `#${dash(c.id)}`)));
      const caseCard = h(Card, { title: `调查中案件（${((d && d.cases_investigating) ?? []).length}）` },
        caseRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, caseRows));

      const ticketNext = { open: ['in_progress', '开始处理'], in_progress: ['resolved', '标记解决'], resolved: ['closed', '关闭'] };
      const ticketRows = ((d && d.tickets) ?? []).map((x) => {
        const next = ticketNext[x.status];
        return h('div', { key: x.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
          statusBadge(x.status),
          h('span', { className: 'dsh-aisoc-rowtitle' }, dash(x.title)),
          h('span', { className: 'dsh-aisoc-rowmeta' }, relTime(x.created_at)),
          next ? h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: () => mutate('ticket_update', { id: x.id, status: next[0] }, { then: q.load }) }, next[1]) : null);
      });
      const ticketCard = h(Card, {
        title: `工单（${((d && d.tickets) ?? []).length}）`,
        extra: h('button', {
          type: 'button', className: 'dsh-aisoc-button',
          onClick: () => {
            const title = window.prompt('新工单标题：');
            if (!title) return;
            mutate('ticket_create', { title }, { then: q.load });
          },
        }, '新建工单'),
      },
        ticketRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, ticketRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '状态机 open → in_progress → resolved → closed；加备注 → aisoc_update_ticket'));

      const escRows = escItems.map((e) => h('div', { key: e.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(239,68,68,.1)', color: '#ef4444', borderColor: 'rgba(239,68,68,.2)' } }, `L${(e.ladder_index ?? 0) + 1}`),
        h('span', { className: 'dsh-aisoc-rowtitle' }, dash(e.alert_id)),
        h('span', { className: 'dsh-aisoc-rowmeta' }, `下次升级 ${relTime(e.next_escalate_at)}`),
        h('button', { type: 'button', className: 'dsh-aisoc-button', title: '认领（升级时钟归零）', onClick: () => mutate('alert_update', { id: e.alert_id, action: 'ack', by: 'console' }, { then: qe.load }) }, 'ACK')));
      const escCard = h(Card, { title: `升级阶梯（${escItems.length}）` },
        escRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, '无升级中告警') : h('div', { className: 'dsh-aisoc-rowlist' }, escRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } }, 'ACK 后时钟归零；AI 分诊 → aisoc_triage_alert'));

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && !d, guide: true }),
        d ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
          statCards,
          h('div', { className: 'dsh-aisoc-grid2' }, alertCard,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } }, approveCard, escCard, caseCard, ticketCard))) : null);
    }

    // ============ Tab 5：覆盖率（coverage：MITRE 矩阵 + 调优视图） ============
    function CoverageTab(props) {
      const t = props.t;
      const q = useEndpoint('coverage');
      const d = q.data;
      const tactics = (d && d.tactics) ?? [];
      const maxR = Math.max(1, ...tactics.map((x) => x.rules));
      const tacticRows = tactics.map((x) => h('div', { key: x.tactic, style: { marginBottom: 8 } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 } },
          h('span', null, x.tactic),
          h('span', { className: 'dsh-aisoc-mono dsh-aisoc-muted' }, x.rules > 0 ? `${x.rules} 规则 · ${x.techniques.length} 技术` : '未覆盖')),
        h('div', { className: 'dsh-aisoc-bartrack' },
          h('div', { className: 'dsh-aisoc-barfill', style: { width: `${(x.rules / maxR) * 100}%`, background: x.rules > 0 ? BRAND : 'transparent' } }))));

      const covCards = [
        ['覆盖率', d ? `${d.coverage_pct}%` : '—', (d && d.coverage_pct) < 50 ? '#f97316' : undefined],
        ['规则总数', String((d && d.total_rules) ?? 0), null],
        ['启用中', String((d && d.enabled_rules) ?? 0), null],
        ['未覆盖战术', String((d && d.uncovered) ? d.uncovered.length : 0), (d && d.uncovered && d.uncovered.length) > 4 ? '#ef4444' : undefined],
      ];
      const covStatCards = h('div', { className: 'dsh-aisoc-metrics', style: { marginBottom: 14 } },
        covCards.map(([label, n, color]) => h('div', { key: label, className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20, color: color ?? undefined } }, n),
          h('div', { className: 'dsh-aisoc-mlabel' }, label))));

      const matrixCard = h(Card, { title: 'MITRE ATT&CK 战术覆盖', onRefresh: q.load },
        h('div', { className: 'dsh-aisoc-rowlist' }, tacticRows),
        (d && d.uncovered && d.uncovered.length) ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          `未覆盖：${d.uncovered.join(' / ')}${(d.other_tactics ?? []).length ? ` ｜ 额外战术：${d.other_tactics.join(' / ')}` : ''}`) : null);

      const tuningRows = ((d && d.tuning) ?? []).map((r) => h('div', { key: r.id, style: { display: 'flex', alignItems: 'center', gap: 10, margin: '0 -16px', padding: '8px 16px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
        h('span', { className: 'dsh-aisoc-slider', 'data-on': r.enabled || undefined, 'aria-hidden': 'true' }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, dash(r.name)),
          h('div', { className: 'dsh-aisoc-rowmeta' },
            `${dash(r.id)} · 命中 ${r.hits}${r.suppressed ? ' · 已抑制' : ''}${r.severity_floor ? ` · 降级 ≥${SEV_ZH[r.severity_floor] ?? r.severity_floor}` : ''}${r.reason ? ` · ${dash(r.reason)}` : ''}`)),
        sevBadge(r.severity)));
      const tuningCard = h(Card, { title: '调优视图（overlay 状态 + 命中统计）' },
        h('div', { className: 'dsh-aisoc-rowlist' }, tuningRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '抑制 → aisoc_suppress_rule ｜ 降级 → 调整 severity_floor（配置）｜ 目录 → aisoc_list_rules / aisoc_rule_stats'));

      // 覆盖率顾问（B 级 /coverage-advisor 对应）：建议型输出，人工审核后落地
      const advRows = ((d && d.advisor) ?? []).map((a) => h('div', { key: a.tactic, style: { margin: '0 -16px', padding: '8px 16px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          mitreBadge(a.tactic),
          h('span', { className: 'dsh-aisoc-badge', style: { background: 'rgba(239,68,68,.1)', color: '#ef4444', borderColor: 'rgba(239,68,68,.2)' } }, '空白')),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 4 } }, dash(a.suggest))));
      const advisorCard = h(Card, { title: `覆盖率顾问——补盲建议（${((d && d.advisor) ?? []).length} 个空白战术）` },
        advRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, '14 战术全覆盖，无补盲项') : h('div', { className: 'dsh-aisoc-rowlist' }, advRows),
        advRows.length === 0 ? null : h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '建议型输出，需人工审核；规则经 starter-rules 配置或 Agent 导入后自动进矩阵'));

      // ⑥ 覆盖漂移：近 30 天快照趋势 + 与上一快照 diff（每日首次打开自动记录）
      const hist = (d && d.coverage_history) ?? [];
      const drift = d && d.drift;
      const driftCard = h(Card, { title: '覆盖漂移（每日快照）' },
        hist.length <= 1
          ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } }, '暂无历史快照——每日打开覆盖页自动记录一次；改动规则集后可对比漂移。')
          : h('div', null,
            h('div', { className: 'dsh-aisoc-mono', style: { fontSize: 12, lineHeight: 1.9 } },
              hist.slice(-14).map((s) => `${dash(s.date).slice(5)} → ${s.coverage_pct}%`).join('　')),
            drift ? h('div', { style: { fontSize: 12, marginTop: 8, display: 'flex', gap: 10, flexWrap: 'wrap' } },
              h('span', { className: 'dsh-aisoc-badge', style: { background: drift.pct_delta >= 0 ? 'rgba(34,197,94,.1)' : 'rgba(239,68,68,.1)', color: drift.pct_delta >= 0 ? '#22c55e' : '#ef4444', borderColor: drift.pct_delta >= 0 ? 'rgba(34,197,94,.25)' : 'rgba(239,68,68,.25)' } },
                `较 ${dash(drift.since).slice(5)} ${drift.pct_delta >= 0 ? '+' : ''}${drift.pct_delta}%`),
              (drift.gained ?? []).length ? h('span', { className: 'dsh-aisoc-muted' }, `新覆盖：${drift.gained.join(' / ')}`) : null,
              (drift.lost ?? []).length ? h('span', { style: { color: '#ef4444' } }, `丢失：${drift.lost.join(' / ')}`) : null) : null));

      // ⑦ 规则健康：FP 率排序（样本 >=3 才给率，>=40% 红 / >=20% 橙）
      const health = (d && d.rule_health) ?? [];
      const healthCard = h(Card, { title: '规则健康——误报率' },
        health.length === 0
          ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } }, '分诊样本 ≥3 的规则才给出 FP 率（triage 判决积累后自动出现）。')
          : h('div', { className: 'dsh-aisoc-rowlist' }, health.slice(0, 8).map((r) => h('div', { key: r.id, style: { display: 'flex', alignItems: 'center', gap: 10 } },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 13 } }, dash(r.name)),
              h('div', { className: 'dsh-aisoc-rowmeta' }, `${dash(r.id)} · 已分诊 ${r.triaged}（fp ${r.fp} / tp ${r.tp}）`)),
            h('span', { className: 'dsh-aisoc-badge', style: { background: r.fp_rate >= 40 ? 'rgba(239,68,68,.1)' : r.fp_rate >= 20 ? 'rgba(249,115,22,.1)' : 'rgba(34,197,94,.1)', color: r.fp_rate >= 40 ? '#ef4444' : r.fp_rate >= 20 ? '#fb923c' : '#22c55e', borderColor: r.fp_rate >= 40 ? 'rgba(239,68,68,.25)' : r.fp_rate >= 20 ? 'rgba(249,115,22,.25)' : 'rgba(34,197,94,.25)' } }, `${r.fp_rate}% FP`)))),
        health.length === 0 ? null : h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          'FP 率 ≥40% 建议降级/抑制（aisoc_suppress_rule）或收紧规则条件'));

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && !d, guide: true }),
        d ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
          covStatCards,
          h('div', { className: 'dsh-aisoc-grid2' }, matrixCard, tuningCard),
          h('div', { className: 'dsh-aisoc-grid2' }, driftCard, healthCard),
          advisorCard) : null);
    }

    /** 案件卡展开：攻击链 BFS + 关联告警 + 时间线（懒加载 case_detail） */
    function CaseDetailLazy(props) {
      const id = props.id;
      const t = props.t;
      const q = useEndpoint('case_detail', { id });
      const d = q.data;
      if (q.err) return h('div', { className: 'dsh-aisoc-error', style: { marginTop: 10 } }, `⚠ ${q.err}`);
      if (q.loading || !d) return h('div', { className: 'dsh-aisoc-muted', style: { marginTop: 10 } }, t('panel.loading'));
      const chain = d.attack_chain ?? [];
      return h('div', { style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', null, sectionHead(`攻击链（${chain.length} 跳边 / ${d.entities.length} 实体，≤3 跳）`),
          chain.length === 0
            ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } }, '无实体图边数据——攻击链基于 entity_edges 关联（演示数据含样例图）。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                chain.slice(0, 12).map((e, i) => h('div', { key: i, className: 'dsh-aisoc-mono', style: { fontSize: 11 } },
                  `${'　'.repeat(Math.max(0, e.depth - 1))}${dash(e.from)} ──${dash(e.relation)}──▶ ${dash(e.to)}`)))),
        h('div', null, sectionHead(`关联告警（${d.alerts.length}）`),
          d.alerts.length === 0
            ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } }, '—')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                d.alerts.map((a) => h('div', { key: a.id, className: 'dsh-aisoc-mono', style: { fontSize: 11 } },
                  `${SEV_ZH[a.severity] ?? dash(a.severity)} · ${dash(a.title)}`)))),
        h('div', null, sectionHead(`时间线（case_notes · ${d.notes.length}）`),
          h('pre', { className: 'dsh-aisoc-pre' }, JSON.stringify(d.notes, null, 2))));
    }

    // ============ Tab 9：实体图（graph：风险节点径向图 + 关系边 + 资产） ============
    const GRAPH_KIND_COLORS = {
      user: '#3b82f6', host: '#8b5cf6', ip: '#22c55e', domain: '#f97316',
      process: '#eab308', file: '#14b8a6', account: '#ec4899', service: '#6366f1',
    };

    function EntityGraphTab(props) {
      const t = props.t;
      const q = useEndpoint('graph');
      const d = q.data;
      const nodes = (d && d.nodes) ?? [];
      const edges = (d && d.edges) ?? [];
      const assets = (d && d.assets) ?? [];

      // 径向布局：风险 Top 节点（≤40）沿圆环排布，边画直线（服务端已按风险排序）
      const vis = nodes.slice(0, 40);
      const pos = new Map();
      const CX = 190; const CY = 190; const R = 150;
      vis.forEach((n, i) => {
        const a = (i / Math.max(1, vis.length)) * Math.PI * 2 - Math.PI / 2;
        pos.set(n.id, { x: CX + R * Math.cos(a), y: CY + R * Math.sin(a) });
      });
      const idSet = new Set(vis.map((n) => n.id));
      const svgEdges = edges.filter((e) => idSet.has(e.src) && idSet.has(e.dst)).map((e, i) => {
        const s = pos.get(e.src); const dd = pos.get(e.dst);
        return h('line', { key: `e${i}`, x1: s.x, y1: s.y, x2: dd.x, y2: dd.y, stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 1 });
      });
      const svgNodes = vis.map((n) => {
        const p = pos.get(n.id);
        const c = GRAPH_KIND_COLORS[(n.kind ?? '').toLowerCase()] ?? '#6b7280';
        const risk = Number(n.risk);
        return h('circle', {
          key: n.id, cx: p.x, cy: p.y, r: 9, fill: c, fillOpacity: 0.85,
          stroke: Number.isFinite(risk) && risk >= 70 ? '#ef4444' : 'transparent', strokeWidth: 2,
        }, h('title', null, `${dash(n.id)} · ${dash(n.kind)}${Number.isFinite(risk) ? ` · 风险 ${risk}` : ''}`));
      });
      const legend = h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 8 } },
        Object.entries(GRAPH_KIND_COLORS).map(([k, c]) => h('span', { key: k, style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 } },
          h('span', { style: { width: 8, height: 8, borderRadius: '50%', background: c, display: 'inline-block' } }), k)));
      const graphCard = h(Card, { title: `实体关系图（风险 Top 节点${d?.source ? ` · ${d.source}` : ''}）`, onRefresh: q.load },
        vis.length === 0
          ? h('div', { className: 'dsh-aisoc-muted' }, '暂无实体图数据——产生告警后自动构建（同 incident 实体自动关联）；空环境可用 Agent 工具 aisoc_load_demo_data 一键体验')
          : h('div', null,
              h('svg', { width: 380, height: 380 }, [...svgEdges, ...svgNodes]),
              legend,
              h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 8 } }, '红圈 = 风险分 ≥ 70；悬停节点查看 id 与风险分')));

      const edgeRows = edges.slice(0, 30).map((e, i) => h('div', { key: `e${i}`, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dsh-aisoc-mono', style: { fontSize: 11, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          `${dash(e.src)} ──${dash(e.relation)}──▶ ${dash(e.dst)}`)));
      const edgeCard = h(Card, { title: `关系边（${edges.length}）` },
        edgeRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, edgeRows));

      const assetRows = assets.map((a) => h('div', { key: a.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dsh-aisoc-rowtitle' }, dash(a.name)),
        h('span', { className: 'dsh-aisoc-pill' }, dash(a.type ?? '—')),
        a.criticality != null ? h('span', { className: 'dsh-aisoc-mono dsh-aisoc-muted' }, `关键性 ${dash(a.criticality)}`) : null,
        h('span', { className: 'dsh-aisoc-rowmeta' }, relTime(a.last_seen))));
      const assetCard = h(Card, { title: `资产（${assets.length}）` },
        assetRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, assetRows));

      const totals = (d && d.totals) ?? {};
      const statCards = h('div', { className: 'dsh-aisoc-metrics', style: { marginBottom: 14 } },
        [['实体节点', totals.nodes], ['关系边', totals.edges], ['风险评分', totals.risks], ['资产', totals.assets]].map(([label, n]) =>
          h('div', { key: label, className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
            h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20 } }, String(n ?? 0)),
            h('div', { className: 'dsh-aisoc-mlabel' }, label))));

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && !d, guide: true }),
        d ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
          statCards,
          h('div', { className: 'dsh-aisoc-grid2' }, graphCard,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } }, edgeCard, assetCard))) : null);
    }

    // ============ Tab 10：运营健康（operations：管道漏斗 + 服务状态 + 分诊质量） ============
    const VERDICT_ZH = { tp: '真阳性', fp: '误报', benign: '良性', 'needs-context': '需上下文', escalate: '建议升级', unknown: '未知' };
    const SERVICE_ZH = {
      ingest: '摄取', detect: '检测', corr: '关联', intel: '情报', ledger: '台账',
      triage: '分诊', actions: '动作', playbook: '剧本', evidence: '证据', escalate: '升级',
      hunt: '狩猎', ueba: 'UEBA', reports: '报告',
    };

    function OperationsTab(props) {
      const t = props.t;
      const q = useEndpoint('operations');
      const d = q.data;
      const pipe = (d && d.pipeline) ?? {};
      const health = (d && d.health) ?? {};
      const qual = (d && d.triage_quality) ?? {};
      // 外部基础设施（FEAT-120）：容器状态 + 事件湖可达性
      const qinf = useEndpoint('infra');
      const inf = qinf.data;
      // 定时连接器（FEAT-121）：声明 profile + 拉取游标
      const qc = useEndpoint('connectors');
      const connRows = ((qc.data) ?? []).map((c) => h('div', { key: c.name, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dot', style: { background: (c.feed?.cursor ?? '').startsWith('error') ? '#ef4444' : (c.feed?.last_polled ? '#22c55e' : '#6b7280'), display: 'inline-block', width: 8, height: 8, borderRadius: '50%' } }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, dash(c.name)),
          h('div', { className: 'dsh-aisoc-rowmeta dsh-aisoc-mono', style: { fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, dash(c.url))),
        h('span', { className: 'dsh-aisoc-rowmeta' }, `${Math.round(c.interval_ms / 1000)}s · ${dash(c.feed?.cursor ?? '未拉取')}`)));
      const connCard = h(Card, { title: `定时连接器（${((qc.data) ?? []).length}）`, onRefresh: qc.load },
        connRows.length === 0
          ? h('div', { className: 'dsh-aisoc-muted' }, '未声明连接器——配置 ingest.connectors 数组（name/url/interval_ms），或由 Agent 用 aisoc_poll_connectors 验证')
          : h('div', { className: 'dsh-aisoc-rowlist' }, connRows),
        connRows.length === 0 ? null : h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } }, '手动立即拉取 → aisoc_poll_connectors'));

      const metrics = [
        ['24h 事件', pipe.events_24h ?? '—', null],
        ['24h 告警', pipe.alerts_24h ?? '—', (pipe.alerts_24h ?? 0) === 0 ? '#f97316' : undefined],
        ['DLQ 死信', pipe.dlq ?? '—', (pipe.dlq ?? 0) > 0 ? '#ef4444' : undefined],
        ['升级队列', (d && d.escalation_queue) ?? '—', ((d && d.escalation_queue) ?? 0) > 0 ? '#f97316' : undefined],
        ['分诊覆盖', qual.covered_pct != null ? `${qual.covered_pct}%` : '—', (qual.covered_pct ?? 0) < 30 ? '#f97316' : undefined],
      ];
      const statCards = h('div', { className: 'dsh-aisoc-metrics', style: { marginBottom: 14 } },
        metrics.map(([label, n, color]) => h('div', { key: label, className: 'dsh-aisoc-metric', style: { padding: '10px 14px' } },
          h('div', { className: 'dsh-aisoc-num', style: { fontSize: 20, color: color ?? undefined } }, String(n)),
          h('div', { className: 'dsh-aisoc-mlabel' }, label))));

      const svcRows = Object.entries(health.services ?? {}).map(([k, ok]) => h('div', { key: k, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dot', style: { background: ok ? '#22c55e' : '#6b7280', display: 'inline-block', width: 8, height: 8, borderRadius: '50%' } }),
        h('span', { className: 'dsh-aisoc-rowtitle' }, SERVICE_ZH[k] ?? k),
        h('span', { className: 'dsh-aisoc-rowmeta' }, ok ? '运行中' : '未装配')));
      const svcCard = h(Card, { title: 'Service 状态', onRefresh: q.load },
        h('div', { className: 'dsh-aisoc-rowlist' }, svcRows),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          `LLM 路径 ${dash(health.llm_path)} ｜ 通知 ${dash(health.notifier)} ｜ console ${dash(health.console_mode)} ｜ 工具 ${health.tools_registered ?? 0} ｜ schema v${health.schema_version ?? '—'}`));

      const funnelRows = [
        ['事件总量', pipe.events_total], ['24h 事件', pipe.events_24h],
        ['告警总量', pipe.alerts_total], ['24h 告警', pipe.alerts_24h],
        ['未闭事件簇', (health.counts ?? {}).incidents], ['工单', (health.counts ?? {}).tickets],
      ].map(([label, n]) => h('div', { key: label, style: { display: 'flex', justifyContent: 'space-between', padding: '7px 4px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)', fontSize: 13 } },
        h('span', null, label), h('span', { className: 'dsh-aisoc-mono' }, String(n ?? 0))));
      const funnelCard = h(Card, { title: '管道漏斗（事件 → 告警）' },
        h('div', { className: 'dsh-aisoc-rowlist' }, funnelRows),
        (pipe.alerts_24h ?? 0) === 0 ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '24h 无新告警：先确认遥测是否进来（推一条测试事件刷新验证），再查 DLQ') : null);

      const maxSrc = Math.max(1, ...((d && d.by_source) ?? []).map((x) => x.count));
      const srcRows = ((d && d.by_source) ?? []).map((x) => h('div', { key: x.source, style: { marginBottom: 8 } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 } },
          h('span', null, x.source), h('span', { className: 'dsh-aisoc-mono dsh-aisoc-muted' }, String(x.count))),
        h('div', { className: 'dsh-aisoc-bartrack' },
          h('div', { className: 'dsh-aisoc-barfill', style: { width: `${(x.count / maxSrc) * 100}%` } }))));
      const srcCard = h(Card, { title: '事件来源分布（connector_type）' },
        srcRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, srcRows));

      const vd = qual.verdict_dist ?? {};
      const verdictPills = h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', margin: '8px 0' } },
        Object.keys(vd).length === 0 ? h('span', { className: 'dsh-aisoc-muted', style: { fontSize: 12 } }, '尚无分诊结论——AI 分诊覆盖 0%') :
          Object.entries(vd).map(([k, n]) => h('span', { key: k, className: 'dsh-aisoc-pill' }, `${VERDICT_ZH[k] ?? k} · ${n}`)));
      const qualityCard = h(Card, { title: '分诊质量（评测 · B 级：本插件自洽度量，非外部准确率）' },
        verdictPills,
        h('div', { className: 'dsh-aisoc-rowlist' },
          [['分诊覆盖率', qual.covered_pct != null ? `${qual.covered_pct}%` : '—'],
            ['分诊后升级立案', String(qual.escalated_to_case ?? 0)],
            ['进行中案件', String(qual.open_cases ?? 0)],
            ['SLA 逾期', String(qual.sla_overdue ?? 0)]].map(([label, n]) =>
            h('div', { key: label, style: { display: 'flex', justifyContent: 'space-between', padding: '7px 4px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)', fontSize: 13 } },
              h('span', null, label), h('span', { className: 'dsh-aisoc-mono' }, n)))),
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '深挖 → aisoc_get_costs ｜ 台账 → aisoc_list_runs'));

      const svcMeta = { clickhouse: '事件湖', neo4j: '图谱', opensearch: '情报检索' };
      const infraRows = ((inf && inf.services) ?? []).map((s) => h('div', { key: s.key, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dot', style: { background: s.reachable ? '#22c55e' : (s.state === 'running' ? '#f97316' : '#6b7280'), display: 'inline-block', width: 8, height: 8, borderRadius: '50%' } }),
        h('span', { className: 'dsh-aisoc-rowtitle' }, `${SERVICE_ZH[s.key] ?? s.key} · ${svcMeta[s.key] ?? ''}`),
        h('span', { className: 'dsh-aisoc-rowmeta' },
          `${s.state === 'running' ? (s.reachable ? '健康' : '运行中·探测失败') : '未启动'} :${s.port}`)));
      const circuitBadges = ((d && d.circuits) ?? []).filter((c) => c.state !== 'closed')
        .map((c) => `${c.name}=${c.state === 'open' ? `OPEN(冷却${Math.round(c.cooldown_remaining_ms / 1000)}s)` : '半开探测'}`)
        .join(' ｜ ');
      const infraCard = h(Card, { title: '外部基础设施（docker · FEAT-120）', onRefresh: qinf.load },
        inf && !inf.docker_available ? h('div', { className: 'dsh-aisoc-muted' }, 'docker 不可用——容器编排需要 Docker Desktop 运行') : null,
        h('div', { className: 'dsh-aisoc-rowlist' }, infraRows),
        circuitBadges ? h('div', { className: 'dsh-aisoc-badge', style: { marginTop: 10, display: 'inline-block', background: 'rgba(249,115,22,.1)', color: '#fb923c', borderColor: 'rgba(249,115,22,.25)', fontSize: 11 } }, `⚡ 熔断中：${circuitBadges}——回退进程内引擎，冷却后自动恢复`) : null,
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          `docker ${dash(inf && inf.docker_version)} ｜ 事件湖 ${inf && inf.lake_up ? '已就绪' : '未就绪'} ｜ 初始化 → aisoc_infra_up（需 aisoc.infra.enabled=true）｜ 停止 → aisoc_infra_down`));

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && !d, guide: true }),
        d ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
          statCards,
          h('div', { className: 'dsh-aisoc-grid2' }, funnelCard, svcCard),
          h('div', { className: 'dsh-aisoc-grid2' }, srcCard, qualityCard),
          h('div', { className: 'dsh-aisoc-grid2' }, infraCard, connCard)) : null);
    }

    // ============ Tab 11：审计（audit：防篡改链状态 + 条目列表） ============
    function AuditTab(props) {
      const t = props.t;
      const q = useEndpoint('audit');
      const d = q.data;
      const chain = (d && d.chain) ?? {};
      const items = (d && d.items) ?? [];
      const chainCard = h(Card, { title: '审计链完整性', onRefresh: q.load },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' } },
          h('span', { className: 'dot', 'data-pulse': chain.ok || undefined, style: { background: chain.ok ? '#22c55e' : '#ef4444', width: 10, height: 10, borderRadius: '50%' } }),
          h('div', null,
            h('div', { style: { fontSize: 14, fontWeight: 500, color: chain.ok ? undefined : '#ef4444' } },
              chain.ok ? '链完整（哈希重放通过）' : `链已损坏——${dash(chain.reason)}`),
            h('div', { className: 'dsh-aisoc-rowmeta' }, `共 ${chain.entries ?? 0} 条${chain.broken_at ? ` · 断点 ${dash(chain.broken_at)}` : ''} · append-only 表（驱动层拒绝改删）`))),
        !chain.ok && chain.reason && chain.reason.includes('prev_hash') ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 } },
          h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, flex: 1 } },
            '该错误模式符合历史毫秒碰撞排序缺陷（内容未被改）——重密封按写入顺序重算全链哈希即可修复'),
          h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: () => mutate('audit_reseal', {}, { confirmText: '重密封将按写入顺序重算全链哈希（内容不动，操作留痕）。继续？', then: q.load }) }, '重密封修复')) : null,
        !chain.ok && chain.reason && chain.reason.includes('篡改') ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 8 } },
          `内容篡改特征：断点 ${dash(chain.broken_at)} 的哈希与内容不匹配——先排查存储层是否被绕过插件写入，不要重密封掩盖`) : null,
        h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
          '重放验证 → aisoc_verify_audit_chain ｜ 重密封 → aisoc_reseal_audit_chain ｜ 导出证据 → aisoc_export_evidence'));
      const rows = items.map((x) => h('div', { key: x.id, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dsh-aisoc-mono', style: { fontSize: 12 } }, dash(x.action)),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 13 } }, `${dash(x.resource)}${x.resource_id ? ` · ${dash(x.resource_id)}` : ''}`),
          x.changes ? h('div', { className: 'dsh-aisoc-rowmeta dsh-aisoc-mono', style: { fontSize: 11 } }, dash(JSON.stringify(x.changes))) : null),
        h('span', { className: 'dsh-aisoc-rowmeta' }, relTime(x.created_at))));
      const listCard = h(Card, { title: `审计条目（最近 ${items.length}）` },
        rows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, rows));
      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && !d, guide: true }),
        d ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } }, chainCard, listCard) : null);
    }

    // ============ Tab 12：合规（compliance：框架控制项 → 能力/工具映射） ============
    function ComplianceTab(props) {
      const t = props.t;
      const [fw, setFw] = useState('soc2');
      const q = useEndpoint('compliance');
      const frameworks = (q.data && q.data.frameworks) ?? [];
      const cur = frameworks.find((f) => f.id === fw) ?? frameworks[0];
      const fwTabs = h('div', { className: 'dsh-aisoc-underline-tabs' },
        frameworks.map((f) => h('button', {
          key: f.id, type: 'button', className: 'dsh-aisoc-utab', 'data-active': (cur && cur.id === f.id) || undefined,
          onClick: () => setFw(f.id),
        }, f.name)));
      const rows = ((cur && cur.controls) ?? []).map((c) => h('div', { key: c.id, style: { margin: '0 -16px', padding: '10px 16px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('span', { className: 'dsh-aisoc-mono', style: { fontSize: 12, fontWeight: 600 } }, dash(c.id)),
          h('span', { style: { fontSize: 13, fontWeight: 500 } }, dash(c.title))),
        h('div', { className: 'dsh-aisoc-rowmeta', style: { margin: '4px 0' } }, `映射：${dash(c.mapped)}`),
        c.tools && c.tools.length ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          c.tools.map((tool) => h('span', { key: tool, className: 'dsh-aisoc-mono dsh-aisoc-badge', style: { fontSize: 11 } }, tool))) : null));
      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: !q.err && !q.loading && frameworks.length === 0, guide: true }),
        fwTabs,
        h(Card, { title: cur ? `${cur.name} · 控制项映射` : '控制项映射' },
          h('div', { className: 'dsh-aisoc-rowlist' }, rows),
          h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 10 } },
            '这是映射视图，不产生审计报告、不能替代第三方审计；控制项证据可经审计链导出（aisoc_export_evidence）佐证')));
    }

    // ============ Tab 13：数据探索（explore：事件湖只读 SQL 台，真 ClickHouse） ============
    function ExploreTab(props) {
      const t = props.t;
      const qi = useEndpoint('infra');
      const qs = useEndpoint('lake_schema');
      const inf = qi.data;
      const schema = qs.data;
      const [sql, setSql] = useState('SELECT severity, count() AS c FROM aisoc.raw_events GROUP BY severity ORDER BY c DESC');
      const [res, setRes] = useState(null);
      const [busy, setBusy] = useState(false);
      const lakeReady = !!(inf && inf.lake_up);

      const run = () => {
        if (busy || !sql.trim()) return;
        setBusy(true);
        callApi('lake_query', { sql })
          .then((r) => setRes(r.ok ? { columns: r.data.columns, rows: r.data.rows, stats: `${r.data.rows_read} 行 · ${r.data.elapsed_ms}ms`, err: null } : { err: r.error?.message ?? '查询失败', columns: [], rows: [] }))
          .catch(() => setRes({ err: 'network', columns: [], rows: [] }))
          .finally(() => setBusy(false));
      };

      const editorCard = h(Card, { title: 'SQL 查询（只读：SELECT/SHOW/DESCRIBE/WITH）' },
        h('textarea', {
          className: 'dsh-aisoc-pre', value: sql, rows: 5,
          style: { width: '100%', resize: 'vertical', marginBottom: 8 },
          'aria-label': 'SQL 查询（Ctrl+Enter 执行）',
          onChange: (e) => setSql(e.target.value),
          onKeyDown: (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); } },
          spellCheck: false,
        }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('button', { type: 'button', className: 'dsh-aisoc-button', onClick: run, disabled: busy || !lakeReady }, busy ? '执行中…' : '执行'),
          res && res.stats ? h('span', { className: 'dsh-aisoc-rowmeta' }, res.stats) : null,
          res && res.err ? h('span', { className: 'dsh-aisoc-error', style: { fontSize: 12 } }, `⚠ ${res.err}`) : null),
        !lakeReady ? h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 12, marginTop: 8 } },
          '事件湖未就绪：配置 aisoc.infra.enabled=true 后由 Agent 执行 aisoc_infra_up（自动生成 compose → 拉镜像 → 启动 → 建表），或对 Agent 说「初始化外部基础设施」') : null);

      const cols = (res && res.columns) ?? [];
      const resultCard = h(Card, { title: `查询结果${res && !res.err ? `（${(res.rows ?? []).length} 行）` : ''}` },
        !res ? h('div', { className: 'dsh-aisoc-muted' }, '执行查询后在此显示结果') :
          res.err ? h('div', { className: 'dsh-aisoc-muted' }, '—') :
            (res.rows ?? []).length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, '0 行——湖里还没有事件（摄取后自动镜像写入 raw_events）') :
              h('div', { style: { overflowX: 'auto' } },
                h('table', { style: { borderCollapse: 'collapse', fontSize: 12, width: '100%' } },
                  h('thead', null, h('tr', null, cols.map((c) => h('th', { key: c.name, scope: 'col', className: 'dsh-aisoc-mono', style: { textAlign: 'left', padding: '6px 10px', borderBottom: '2px solid var(--dsw-alias-border-l1)', whiteSpace: 'nowrap' } }, `${c.name} ${c.type ? `(${c.type})` : ''}`)))),
                  h('tbody', null, res.rows.slice(0, 100).map((row, i) => h('tr', { key: i },
                    cols.map((c) => h('td', { key: c.name, className: 'dsh-aisoc-mono', title: dash(row[c.name]), style: { padding: '5px 10px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, dash(row[c.name])))))))));

      const tableRows = ((schema && schema.tables) ?? []).map((name) => h('div', { key: name, className: 'dsh-aisoc-row', style: { cursor: 'default' } },
        h('span', { className: 'dsh-aisoc-mono', style: { fontSize: 12 } }, `aisoc.${name}`),
        name === 'raw_events' ? h('span', { className: 'dsh-aisoc-badge', style: { background: `${BRAND}1a`, color: BRAND, borderColor: `${BRAND}33` } }, '事件湖') : null));
      const colRows = ((schema && schema.columns) ?? []).map((c) => h('div', { key: c.name, style: { display: 'flex', justifyContent: 'space-between', padding: '5px 4px', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)', fontSize: 11 } },
        h('span', { className: 'dsh-aisoc-mono' }, c.name), h('span', { className: 'dsh-aisoc-mono dsh-aisoc-muted' }, c.type)));
      const schemaCard = h(Card, { title: '事件湖 schema', onRefresh: qs.load },
        !lakeReady ? h('div', { className: 'dsh-aisoc-muted' }, '事件湖未就绪') :
          tableRows.length === 0 ? h('div', { className: 'dsh-aisoc-muted' }, t('panel.empty')) : h('div', { className: 'dsh-aisoc-rowlist' }, tableRows),
        colRows.length ? h('div', { style: { marginTop: 10 } },
          sectionHead('raw_events 列'),
          h('div', { className: 'dsh-aisoc-rowlist' }, colRows)) : null);

      return h('div', null,
        h(ErrorOrEmpty, { err: qi.err, loading: qi.loading, retry: qi.load, t, empty: false, guide: true }),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
          editorCard,
          h('div', { className: 'dsh-aisoc-grid2' }, schemaCard, resultCard)));
    }

    /** 设置面板（FEAT-023）：运行时覆盖层 UI——白名单字段分组渲染，写 settings_update（写鉴权），热生效 + 重启提示 */
    function SettingsTab(props) {
      const t = props.t;
      const q = useEndpoint('settings');
      const s = q.data;
      // draft: {path: 原始字符串}——未保存的编辑；null 表示无修改
      const [draft, setDraft] = useState({});
      const [result, setResult] = useState(null);
      const [busy, setBusy] = useState(false);

      const DOMAIN_NAMES = {
        timeout: '通用', rate_limit: '限流', ingest: '摄取', detect: '检测', triage: 'AI 研判',
        cases: '案件', playbook: '剧本', actions: '响应动作', intel: '情报', escalate: '升级时钟',
        notifier: '通知', hunt: '狩猎', infra: '外部基础设施', reports: '报告', retention: '保留期',
        budget: 'AI 预算', evidence: '证据签名', demo_mode: '演示模式',
      };
      const groups = {};
      for (const f of (s && s.fields) ?? []) {
        const dom = f.path.split('.')[0];
        (groups[dom] ??= []).push(f);
      }

      const setField = (path, v) => setDraft((d) => ({ ...d, [path]: v }));
      const display = (f) => {
        if (draft[f.path] !== undefined) return draft[f.path];
        if (f.secret) return '';
        if (f.type === 'array') return JSON.stringify(f.current ?? []);
        return f.current === null || f.current === undefined ? '' : String(f.current);
      };
      const dirty = Object.keys(draft).length > 0;

      // 保存结果 6s 后自动消失，避免残留误导
      useEffect(() => {
        if (!result) return undefined;
        const id = setTimeout(() => setResult(null), 6000);
        return () => clearTimeout(id);
      }, [result]);

      const save = () => {
        const changes = {};
        for (const f of (s && s.fields) ?? []) {
          if (draft[f.path] === undefined || f.locked) continue;
          const raw = draft[f.path];
          if (f.secret && raw === '') continue; // 密码框留空 = 不修改
          if (f.type === 'boolean') changes[f.path] = raw === true || raw === 'true';
          else if (f.type === 'number') changes[f.path] = Number(raw);
          else if (f.type === 'array') {
            try { changes[f.path] = JSON.parse(raw); } catch { changes[f.path] = raw; } // 让服务端校验拒绝并给出理由
          } else changes[f.path] = raw;
        }
        if (Object.keys(changes).length === 0) return;
        setBusy(true);
        callApi('settings_update', { changes })
          .then((r) => { setResult(r); if (r.ok) { setDraft({}); q.load(); } })
          .catch(() => setResult({ ok: false, error: { message: '网络错误' } }))
          .finally(() => setBusy(false));
      };
      const resetOne = (path) => {
        setBusy(true);
        callApi('settings_update', { reset: [path] })
          .then((r) => { setResult(r); if (r.ok) q.load(); })
          .catch(() => setResult({ ok: false, error: { message: '网络错误' } }))
          .finally(() => setBusy(false));
      };

      const controlFor = (f) => {
        if (f.locked) return h('span', { className: 'dsh-aisoc-mono dsh-aisoc-muted', style: { fontSize: 12 } }, f.secret ? (f.current ? '已配置' : '未配置') : JSON.stringify(f.current));
        if (f.type === 'boolean') {
          const on = draft[f.path] !== undefined ? draft[f.path] === true || draft[f.path] === 'true' : f.current === true;
          return h('span', { className: 'dsh-aisoc-slider', 'data-on': on || undefined, ...switchProps(on, () => setField(f.path, !on)) });
        }
        if (f.enum) {
          return h('select', { value: display(f), onChange: (e) => setField(f.path, e.target.value), style: inputStyle },
            f.enum.map((v) => h('option', { key: v, value: v }, v)));
        }
        const type = f.type === 'number' ? 'number' : f.secret ? 'password' : 'text';
        const extra = f.type === 'number' ? { min: f.min ?? undefined, max: f.max ?? undefined } : {};
        const placeholder = f.secret ? (f.current ? '已配置——留空保持不变' : '') : '';
        return h('input', { type, value: display(f), placeholder, onChange: (e) => setField(f.path, e.target.value), style: inputStyle, spellCheck: false, ...extra });
      };

      const inputStyle = { flex: 1, minWidth: 0, minHeight: 27, padding: '0 10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: 12 };

      const resultBar = !result ? null : result.ok
        ? h('div', { className: 'dsh-aisoc-ok', style: { fontSize: 12 } },
            `✓ 已应用 ${result.data.applied.length} 项`,
            result.data.restart_required.length ? `；以下需重启 dsh 才对调度器生效：${result.data.restart_required.join(', ')}` : '',
            result.data.rejected.length ? `；拒绝 ${result.data.rejected.length} 项` : '')
        : h('div', { className: 'dsh-aisoc-error', style: { fontSize: 12 } }, `✗ ${result.error?.message ?? '失败'}`);

      const cards = Object.entries(groups).map(([dom, fs]) => h(Card, {
        key: dom,
        title: DOMAIN_NAMES[dom] ?? dom,
      },
        fs.map((f) => h('div', { key: f.path, style: { display: 'flex', alignItems: 'center', gap: 10, padding: '7px 0', borderBottom: '1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent)' } },
          h('div', { style: { width: 230, flex: 'none' } },
            h('div', { style: { fontSize: 12.5, fontWeight: 450 } }, f.path.split('.').slice(1).join('.')),
            h('div', { style: { fontSize: 10.5, color: 'var(--dsw-alias-label-secondary)' } },
              f.overridden ? '面板覆盖' : (f.locked ? '锁定（装配期）' : `默认 ${JSON.stringify(f.default)}`),
              f.restart_hint ? ' · 重启生效' : '')),
          controlFor(f),
          f.overridden && !f.locked ? h('button', { type: 'button', className: 'dsh-aisoc-button', style: { flex: 'none' }, disabled: busy, onClick: () => resetOne(f.path), title: '恢复默认（清除面板覆盖）' }, '↺') : null,
          draft[f.path] !== undefined && !f.locked ? h('span', { className: 'dsh-aisoc-badge', style: { color: BRAND, borderColor: `${BRAND}55`, background: `${BRAND}14`, flex: 'none' } }, '改') : null))));

      return h('div', null,
        h(ErrorOrEmpty, { err: q.err, loading: q.loading, retry: q.load, t, empty: false, guide: true }),
        h(Card, { title: '设置（运行时覆盖层——宿主 patch.yml 仍是配置真源，此处覆盖存库且重启持久）', onRefresh: () => { setDraft({}); q.load(); } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 } },
            h('button', { type: 'button', className: 'dsh-aisoc-button', 'data-active': dirty || undefined, disabled: busy || !dirty, onClick: save }, busy ? '保存中…' : `保存修改${dirty ? `（${Object.keys(draft).length}）` : ''}`),
            dirty ? h('button', { type: 'button', className: 'dsh-aisoc-button', disabled: busy, onClick: () => setDraft({}) }, '放弃') : null,
            resultBar),
          h('div', { className: 'dsh-aisoc-muted', style: { fontSize: 11.5 } },
            '改动立即生效并存库（重启 dsh 后仍生效）；标「重启生效」的字段对调度器等装配期组件需重启 dsh；锁定字段（storage/console/infra）与结构数组请编辑 patch.yml。')),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 } }, cards));
    }

    /** Sidebar glyph: shield（currentColor 跟随行 hover/选中状态） */
    function PanelIcon(props) {
      const size = props.size;
      const edge = typeof size === 'number' && size > 0 ? size : 18;
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none',
        focusable: 'false', 'aria-hidden': 'true', style: { display: 'block' },
      },
        h('path', {
          d: 'M12 3.25 4.75 6v6c0 4.2 3.05 7.4 7.25 8.75C16.2 19.4 19.25 16.2 19.25 12V6L12 3.25Z',
          stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round',
        }),
        h('path', { d: 'M8.75 11.5 11 13.75l4.25-4.5', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }));
    }

    const TAB_DEFS = [
      // group 1 态势感知 / 2 检测工程 / 3 系统与运营——渲染时组间加分隔线，降低 15 个 Tab 平铺的认知负担
      { id: 'overview', key: 'tab.overview', Comp: OverviewTab, order: 100, group: 1 },
      { id: 'queue', key: 'tab.queue', Comp: QueueTab, order: 110, group: 1 },
      { id: 'alerts', key: 'tab.alerts', Comp: AlertsTab, order: 120, group: 1 },
      { id: 'cases', key: 'tab.cases', Comp: CasesTab, order: 130, group: 1 },
      { id: 'coverage', key: 'tab.coverage', Comp: CoverageTab, order: 140, group: 2 },
      { id: 'rules', key: 'tab.rules', Comp: RulesTab, order: 150, group: 2 },
      { id: 'playbooks', key: 'tab.playbooks', Comp: PlaybooksTab, order: 160, group: 2 },
      { id: 'intel', key: 'tab.intel', Comp: IntelTab, order: 170, group: 2 },
      { id: 'honeytokens', key: 'tab.honeytokens', Comp: HoneyTab, order: 175, group: 2 },
      { id: 'graph', key: 'tab.graph', Comp: EntityGraphTab, order: 180, group: 3 },
      { id: 'operations', key: 'tab.operations', Comp: OperationsTab, order: 190, group: 3 },
      { id: 'audit', key: 'tab.audit', Comp: AuditTab, order: 200, group: 3 },
      { id: 'compliance', key: 'tab.compliance', Comp: ComplianceTab, order: 210, group: 3 },
      { id: 'explore', key: 'tab.explore', Comp: ExploreTab, order: 220, group: 3 },
      { id: 'settings', key: 'tab.settings', Comp: SettingsTab, order: 230, group: 3 },
    ];

    /** 主列页面：标题 + tab 导航 + 内容。
     *  页面扩展（架构文档 §15.1）：其他 dsh 插件向子 slot 'aisoc.tab'（list 型）注册 entry 即成为新 Tab。
     *  AiSOC 持有 main 座位并声明 children——只有声明方能渲染子 slot，注入方只能注入内容（宿主权利模型）。
     *  外部 entry meta 契约：{ id, title, order?, component }；组件 props = { t, api }。
     *  宿主 slots.entries 形状按 DS-Bot 0.3.6 实测模式（meta 字段）做双形态兼容，全程容错。 */
    function AisocPanel(props) {
      const t = props.t;
      const api = props.api ?? { callApi, mutate, useEndpoint };
      const [tab, setTab] = useState('overview');
      // 30s 心跳：相对时间（relTime）随重渲染保鲜；「自动刷新」开启时同时驱动数据重载（SOC 值守模式）
      const [timeTick, setTimeTick] = useState(0);
      const [autoRefresh, setAutoRefresh] = useState(() => {
        try { return localStorage.getItem('aisoc.autorefresh') === '1'; } catch { return false; }
      });
      useEffect(() => {
        const id = setInterval(() => setTimeTick((x) => x + 1), 30000);
        return () => clearInterval(id);
      }, []);
      // 每次渲染同步信号：开=当前 tick（数据随心跳重载）；关=0（仅时间保鲜，不打 API）
      useEffect(() => { liveTick = autoRefresh ? timeTick : 0; });
      const toggleAutoRefresh = () => setAutoRefresh((v) => {
        try { localStorage.setItem('aisoc.autorefresh', v ? '0' : '1'); } catch { /* 隐私模式等：仅本次会话生效 */ }
        return !v;
      });
      // 聚合内置 Tab + 外部注入 Tab（order 排序；外部 entry 形状兼容 meta 包裹/直接字段两种）
      const extraTabs = (() => {
        try {
          return (props.slots?.entries?.('aisoc.tab') ?? [])
            .map((e) => {
              const meta = e?.meta ?? e ?? {};
              const Comp = e?.component ?? e?.Comp ?? (typeof e === 'function' ? e : null);
              if (!Comp || !meta.id) return null;
              return { id: `ext:${meta.id}`, key: meta.title ?? meta.id, Comp, order: Number(meta.order ?? 500) || 500, external: true };
            })
            .filter(Boolean);
        } catch { return []; }
      })();
      const allTabs = [...TAB_DEFS, ...extraTabs].sort((a, b) => a.order - b.order);
      const def = allTabs.find((d) => d.id === tab) ?? allTabs[0];
      const TabBody = def.Comp;
      const tabButtons = [];
      let prevGroup = null;
      for (const d of allTabs) {
        const g = d.group ?? 9;
        if (prevGroup !== null && g !== prevGroup) {
          tabButtons.push(h('span', { key: `sep${g}`, className: 'dsh-aisoc-tabsep', 'aria-hidden': 'true' }));
        }
        prevGroup = g;
        tabButtons.push(h('button', {
          key: d.id, type: 'button', className: 'dsh-aisoc-tab', role: 'tab',
          'data-active': d.id === tab || undefined,
          'aria-selected': d.id === tab ? 'true' : 'false',
          onClick: () => setTab(d.id),
        }, d.external ? (d.key) : t(d.key)));
      }
      return h('section', { className: 'dsh-aisoc-page' },
        h('style', null, css),
        h('div', { className: 'dsh-aisoc-inner' },
          h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12 } },
            h('h1', { className: 'dsh-aisoc-title' }, `🛡 ${t('panel.title')}`),
            h('span', { className: 'dsh-aisoc-spacer' }),
            h('button', {
              type: 'button', className: 'dsh-aisoc-button',
              style: { minHeight: 26, fontSize: 11.5, flex: 'none' },
              'data-active': autoRefresh || undefined,
              'aria-pressed': autoRefresh ? 'true' : 'false',
              title: '每 30 秒重新加载当前页数据——SOC 值守模式；关闭则仅手动刷新。选择记忆在本机。',
              onClick: toggleAutoRefresh,
            }, `⟳ ${t('panel.autorefresh')}`)),
          h('p', { className: 'dsh-aisoc-intro' }, t('panel.description')),
          h('nav', { className: 'dsh-aisoc-tabs', role: 'tablist', 'aria-label': t('panel.title') }, tabButtons),
          h('main', { className: 'dsh-aisoc-main' },
            h(BodyWrapper, { key: def.id },
              def.external
                ? h(() => {
                  try { return h(TabBody, { t, api }); } catch { return h('div', { className: 'dsh-aisoc-empty' }, '外部页面渲染失败——请检查扩展插件'); }
                })
                : h(TabBody, { t, api })))));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'aisoc: dictionaries');
        ctx.slots.inject('main', () =>
          ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            // 子 slot 声明（对齐 DS-Bot settings-shell 模式）：list 型——多插件可各自注入一个 Tab
            children: { 'aisoc.tab': { kind: 'list', scope: 'root' } },
            // slots 句柄随 props 下发，AisocPanel 聚合外部 Tab；宿主 slot 变化时重渲染
            inject: (slots) => ({ slots }),
          }, AisocPanel));
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 100,
            locale: NS,
            label: () => t('panel.title'),
          }, PanelIcon));
      },
    };
  },
});
