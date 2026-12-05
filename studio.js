// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 工作室（PLAN.md §9.9）：全屏工作室，取代扩展抽屉里的旧面板。
//   openStudio(page?)  打开（page = round|outline|world|ecology|material|theater|director|prompts|format|settings）
//   initStudio()       顶栏入口 + 状态栏点击 + window.AgentRP.openStudio
// 只做界面：所有逻辑都调用 sdk / grand / pipeline / theater / director / cardprep 现有接口。
import * as sdk from './sdk.js';
import * as grand from './grand.js';
import * as pipeline from './pipeline.js';
import * as theater from './theater.js';
import * as director from './director.js';
import { prepareCard } from './cardprep.js';
import * as actions from './actions.js';
import { uiEnabled, setUiEnabled, UI_KEYS } from './float.js';
import { pinsEnabled, setPinsEnabled } from './pins.js';
import { slot } from './slots.js';
import * as mode from './mode.js';
import * as logs from './log.js';

const LOG = '[AgentRP·工作室]';
const E = sdk.esc;
const ctx = () => sdk.ctx();
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// Sidebar: grouped by what the user is trying to do. `desc` is shown under the page title (and as the nav tooltip).
const NAV = [
    { group: '这一轮', pages: [
        { id: 'round', label: '本轮进度', icon: 'fa-bolt', desc: '这一轮发生了什么：每一步的运行结果，以及小导演收到的素材。' },
        { id: 'log', label: '运行日志', icon: 'fa-list-ul', desc: '排查问题用：每一步、每次模型调用和所有插件的报错，保存在服务器上。' },
    ] },
    { group: '故事', pages: [
        { id: 'outline', label: '大纲', icon: 'fa-map', desc: '整个故事的方向和进度。可以和大导演对谈修改；拍后复盘会按剧情和你的输入更新它。' },
        { id: 'world', label: '世界', icon: 'fa-earth-asia', desc: '主角之外持续运转的世界：制度、行情、舆论、日程，各按自己的节奏推进。' },
        { id: 'ecology', label: '生态', icon: 'fa-people-group', desc: '镜头外的人和事：谁在哪、在做什么、知道什么，正在发生的事件。' },
    ] },
    { group: '内容来源', pages: [
        { id: 'material', label: '素材库', icon: 'fa-box-archive', desc: '每轮发送前，从这里挑几份情节机制交给小导演参考（采纳、改写或不用）。' },
        { id: 'theater', label: '小剧场', icon: 'fa-masks-theater', desc: '正文之外、同一时刻别处发生的事。正文写完后在后台生成，接在正文后面。' },
        { id: 'format', label: '格式清单', icon: 'fa-code', desc: '这张卡每轮会输出哪些格式（状态栏、新闻、变量…）、由谁负责、漏了要不要补。' },
    ] },
    { group: '配置', pages: [
        { id: 'director', label: '小导演', icon: 'fa-clapperboard', desc: '每轮发送前先按导演预设规划这一轮怎么演，再交给正文预设去写。' },
        { id: 'prompts', label: '提示词', icon: 'fa-file-lines', desc: '各个环节用的提示词。出厂版随更新改进；你改过的以你的为准。' },
        { id: 'settings', label: '设置', icon: 'fa-gear', desc: '各环节的开关、节奏、每个岗位用哪个模型，以及聊天界面上的小部件。' },
    ] },
];
const PAGES = NAV.flatMap(g => g.pages);
// Pages that show per-chat / per-floor data and follow state changes.
const LIVE = new Set(['round', 'outline', 'world', 'ecology', 'material']);
const CARD_PAGES = new Set(['round', 'outline', 'world', 'ecology', 'material', 'theater', 'format', 'director']);

const ROLE_LABEL = { director: '小导演', grand: '大导演', curator: '素材挑选', world: '世界推演', ecology: '生态', theater: '小剧场', analyst: '格式分析 / 补格式' };
const MODULE_LABEL = { curator: ['素材挑选', '发送前：从素材库挑几份情节机制给小导演参考'], world: ['世界推演', '正文后：推进到期的世界模块（制度、行情、舆论、日程）'], ecology: ['生态', '正文后：更新镜头外的人、事件和各人知道什么'], grand: ['大导演', '大纲、对谈室，以及每几楼一次的复盘'], theater: ['小剧场', '正文后：按「小剧场」页的模板生成'], analyst: ['格式分析', '每张卡分析一次会输出哪些格式，生成「格式清单」'], formatter: ['补格式', '正文后：清单里该由正文写的格式漏了就补上'] };
const MODULE_GROUPS = [['发送前', ['curator']], ['正文写完后', ['formatter', 'theater', 'world', 'ecology']], ['长期', ['grand', 'analyst']]];
const GRAND_MODES = [['auto', '自动', '随剧情和你的输入自动修订大纲；只有大方向的改动才走提案等你采纳'], ['suggest', '建议', '拍后复盘，所有改动都以提案形式等你采纳'], ['manual', '手动', '只在对谈室里讨论，拍后不复盘']];
const VIS = { public: ['公开', 'pub'], discoverable: ['可发现', 'disc'], secret: ['秘密', 'sec'] };
const OWNER = { main: '正文', plugin: '插件', theater: '小剧场', none: '不需要' };
const FREQ = { every: '每轮', often: '有时', once: '一次性' };
const KIND_LABEL = { daily: '日常剧情卡', template: '卡生态模板', prototype: '叙事原型' };
const FIELD = {
    title: '标题', setting: '场景', surfaceActivity: '表面活动', initiative: '谁主动', sweetBeat: '甜点', friction: '摩擦', misunderstanding: '误会',
    microChange: '微小变化', escalationLimit: '升级上限', naturalStop: '自然收束', failureWarning: '避免', name: '名称', category: '类别', scale: '规模',
    premise: '前提', requirements: '前置条件', pressures: '压力', developments: '可能发展', tags: '标签', form: '形式', locations: '地点',
    likelyActors: '可能的人', possibleDevelopments: '可能发展', cardName: '所属卡', source: '来源', id: 'ID', card: '绑定卡', digest: '概述',
};

const st = {
    root: null, page: 'round', open: false, tok: 0, openKeys: new Set(), refreshTimer: 0, logTimer: 0,
    outline: { chat: null, draft: null, dirty: false, room: '', talking: false, error: '', retryText: '' },
    mat: { kind: 'daily', q: '', offset: 0, onlyCard: true, stats: null },
    th: { editId: null, draft: null, onlyCard: false, drag: null },
    pr: { id: null, draft: null, dirty: false, showFactory: false },
    dir: { history: null },
    fmt: { busy: false, error: '' },
    eco: { q: '', offOnly: false },
    world: { busy: false },
    side: { open: localStorage.getItem('agentrp.side') !== '0', drawer: false, floor: null, results: new Map(), timer: 0, rep: { key: '', data: null, listed: null, stale: false, loading: '', again: false, error: '' } },
};

// ---------------------------------------------------------------- helpers

const clampInt = (v, lo, hi, def) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? def : Math.max(lo, Math.min(hi, n)); };
const fmtTime = (t) => (t ? E(new Date(t).toLocaleString('zh-CN', { hour12: false })) : '—');
const toast = (kind, msg) => { try { globalThis.toastr?.[kind]?.(E(msg), 'AgentRP 工作室'); } catch { /* ignore */ } };
const currentChatId = () => { const c = ctx(); return c?.getCurrentChatId?.() || c?.chatId || ''; };
const currentCard = () => sdk.charInfo();
const cardName = (avatar) => ctx().characters?.find(ch => ch.avatar === avatar)?.name || avatar;

function profiles() {
    try { return (ctx().extensionSettings.connectionManager?.profiles ?? []).filter(p => p.mode === 'cc' || !p.mode); } catch { return []; }
}
function profileOptions(selected) {
    const list = profiles();
    let html = '<option value="">跟随当前主连接</option>' + list.map(p => `<option value="${E(p.id)}"${p.id === selected ? ' selected' : ''}>${E(p.name)}${p.model ? `（${E(p.model)}）` : ''}</option>`).join('');
    if (selected && !list.some(p => p.id === selected)) html += `<option value="${E(selected)}" selected>（已失效的配置）</option>`;
    return html;
}
const badge = (text, cls = '') => `<span class="arp-badge ${cls}">${E(text)}</span>`;
const visBadge = (v) => { const [t, c] = VIS[v] || VIS.public; return badge(t, 'arp-vis-' + c); };
function statusBadge(s) {
    const t = String(s || '');
    const cls = /结束|完成|已了结|终/.test(t) ? 'arp-st-done' : /进行|发酵|酝酿|筹备|中$/.test(t) ? 'arp-st-live' : 'arp-st-other';
    return t ? badge(t, cls) : '';
}
function empty(icon, title, hint = '') {
    return `<div class="arp-empty"><i class="fa-solid ${icon}"></i><div class="arp-empty-title">${E(title)}</div>${hint ? `<div class="arp-empty-hint">${hint}</div>` : ''}</div>`;
}
function pageHead(title, sub = '', actions = '') {
    const pg = PAGES.find(p => p.id === st.page);
    const about = pg?.desc ? `<div class="arp-about">${E(pg.desc)}</div>` : '';
    return `<div class="arp-page-head"><div class="arp-page-title"><h2>${E(pg?.label || title)}</h2>${about}${sub ? `<div class="arp-sub">${sub}</div>` : ''}</div>${actions ? `<div class="arp-actions">${actions}</div>` : ''}</div>`;
}
const btn = (act, label, { icon = '', cls = '', attrs = '' } = {}) => `<button type="button" class="arp-btn ${cls}" data-act="${act}" ${attrs}>${icon ? `<i class="fa-solid ${icon}"></i>` : ''}${label ? `<span>${E(label)}</span>` : ''}</button>`;
const details = (key, summary, body, cls = '') => `<details class="arp-details ${cls}" data-key="${E(key)}"><summary>${summary}</summary><div class="arp-details-body">${body}</div></details>`;
const textBlock = (s) => `<div class="arp-text">${E(s)}</div>`;

function valueHtml(v) {
    if (v === null || v === undefined || v === '') return '<span class="arp-muted">—</span>';
    if (Array.isArray(v)) {
        if (!v.length) return '<span class="arp-muted">—</span>';
        if (v.every(x => typeof x !== 'object' && String(x).length <= 24)) return `<div class="arp-chips">${v.map(x => `<span class="arp-chip">${E(x)}</span>`).join('')}</div>`;
        return `<ul class="arp-list">${v.map(x => `<li>${typeof x === 'object' ? objectLine(x) : E(x)}</li>`).join('')}</ul>`;
    }
    if (typeof v === 'object') return objectLine(v);
    return textBlock(v);
}
function objectLine(o) {
    if (!o || typeof o !== 'object') return E(o);
    return Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined)
        .map(([k, v]) => `<span class="arp-kv"><b>${E(FIELD[k] || k)}</b> ${E(typeof v === 'object' ? (Array.isArray(v) ? v.map(x => (typeof x === 'object' ? JSON.stringify(x) : x)).join('、') : JSON.stringify(v)) : v)}</span>`).join(' ');
}
function fieldsHtml(row, skip = []) {
    const rows = Object.entries(row || {}).filter(([k]) => !k.startsWith('_') && !skip.includes(k));
    return `<dl class="arp-fields">${rows.map(([k, v]) => `<dt>${E(FIELD[k] || k)}</dt><dd>${valueHtml(v)}</dd>`).join('')}</dl>`;
}

/** Line-level LCS diff → [{t:'same'|'del'|'add', s}] */
function lineDiff(a, b) {
    const A = String(a || '').split('\n'), B = String(b || '').split('\n');
    if (A.length * B.length > 160000) return [...A.map(s => ({ t: 'del', s })), ...B.map(s => ({ t: 'add', s }))];
    const dp = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1));
    for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const out = [];
    let i = 0, j = 0;
    while (i < A.length && j < B.length) {
        if (A[i] === B[j]) { out.push({ t: 'same', s: A[i] }); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: 'del', s: A[i++] }); else out.push({ t: 'add', s: B[j++] });
    }
    while (i < A.length) out.push({ t: 'del', s: A[i++] });
    while (j < B.length) out.push({ t: 'add', s: B[j++] });
    return out;
}

function download(name, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function pickFile(accept = '.json,application/json') {
    return new Promise((resolve) => {
        const inp = document.createElement('input');
        inp.type = 'file'; inp.accept = accept;
        inp.addEventListener('change', () => resolve(inp.files?.[0] || null), { once: true });
        inp.click();
    });
}
async function guard(fn, okMsg) {
    try { const r = await fn(); if (okMsg) toast('success', okMsg); return r; } catch (e) { console.warn(LOG, e); toast('error', e?.message || String(e)); return undefined; }
}
/** guard() for saves: resolves true only when fn succeeded (so callers keep drafts on failure). */
async function saved(fn, okMsg) {
    return (await guard(async () => { await fn(); return true; }, okMsg)) === true;
}

// ---------------------------------------------------------------- shell

function buildShell() {
    const root = document.createElement('div');
    root.className = 'arp-studio';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'AgentRP 工作室');
    root.innerHTML = `
      <div class="arp-backdrop" data-close></div>
      <div class="arp-panel">
        <header class="arp-top">
          <div class="arp-brand"><i class="fa-solid fa-clapperboard"></i><span>AgentRP 工作室</span></div>
          <div class="arp-ctx"></div>
          <div class="arp-mode" role="radiogroup" aria-label="运行模式">${mode.MODES.map(m => `<button type="button" class="arp-mode-btn" role="radio" data-mode="${m.id}" title="${E(m.desc)}"><i class="fa-solid ${m.icon}"></i><span>${E(m.label)}</span></button>`).join('')}</div>
          <span class="arp-queue" title="后台队列中待处理的拍后任务"></span>
          <button type="button" class="arp-hbtn arp-side-toggle" title="本楼操作" aria-label="本楼操作"><i class="fa-solid fa-sliders"></i><span>本楼操作</span><span class="arp-hdot" aria-hidden="true"></span></button>
          <button type="button" class="arp-icon-btn arp-close" title="关闭（Esc）" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
        </header>
        <div class="arp-main">
          <nav class="arp-nav">${NAV.map(g => `<div class="arp-nav-group"><div class="arp-nav-title">${E(g.group)}</div>${g.pages.map(p => `<button type="button" class="arp-nav-item" data-page="${p.id}" title="${E(p.desc)}"><i class="fa-solid ${p.icon}"></i><span>${E(p.label)}</span></button>`).join('')}</div>`).join('')}</nav>
          <section class="arp-body" tabindex="-1"></section>
          <div class="arp-side-scrim"></div>
          <aside class="arp-side" aria-label="本楼操作">
            <div class="arp-side-head"><i class="fa-solid fa-sliders"></i><b>本楼操作</b><span class="arp-grow"></span><button type="button" class="arp-icon-btn arp-side-close" title="收起" aria-label="收起本楼操作"><i class="fa-solid fa-angles-right"></i></button></div>
            <div class="arp-side-body"></div>
          </aside>
        </div>
      </div>`;
    let downOnBackdrop = false;
    root.addEventListener('mousedown', e => { downOnBackdrop = e.target.hasAttribute?.('data-close'); });
    root.addEventListener('click', e => {
        if (e.target.hasAttribute?.('data-close') && downOnBackdrop) closeStudio();
        const nav = e.target.closest?.('.arp-nav-item');
        if (nav) show(nav.dataset.page);
    });
    $('.arp-close', root).addEventListener('click', () => closeStudio());
    $('.arp-mode', root).addEventListener('click', async (e) => {
        const b = e.target.closest('[data-mode]');
        if (!b || b.classList.contains('on')) return;
        try {
            await mode.setMode(b.dataset.mode);
            toast('success', `已切换到「${mode.MODES.find(m => m.id === b.dataset.mode).label}」模式`);
        } catch (err) { toast('error', `切换失败：${err?.message || err}`); }
        await paintMode();
        refresh(null, 0);
    });
    $('.arp-side-toggle', root).addEventListener('click', () => toggleSide());
    $('.arp-side-close', root).addEventListener('click', () => toggleSide(false));
    $('.arp-side-scrim', root).addEventListener('click', () => toggleSide(false));
    bindSide($('.arp-side', root));
    // Remember <details> open state across re-renders.
    root.addEventListener('toggle', e => {
        const k = e.target?.dataset?.key;
        if (!k) return;
        if (e.target.open) st.openKeys.add(k); else st.openKeys.delete(k);
    }, true);
    document.body.appendChild(root);
    return root;
}

async function paintMode() {
    if (!st.root) return;
    const cur = await mode.getMode().catch(() => 'off');
    for (const b of st.root.querySelectorAll('.arp-mode-btn')) { const on = b.dataset.mode === cur; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); }
    st.root.dataset.mode = cur;
}

function updateHeader() {
    if (!st.root) return;
    void paintMode();
    const c = ctx();
    const ch = currentCard();
    const chat = currentChatId();
    $('.arp-ctx', st.root).innerHTML = ch.name || chat
        ? `<span class="arp-ctx-card" title="${E(ch.avatar)}"><i class="fa-solid fa-id-card"></i>${E(ch.name || '（无角色）')}</span>${chat ? `<span class="arp-ctx-chat" title="${E(chat)}"><i class="fa-solid fa-comments"></i>${E(chat)}</span>` : ''}`
        : '<span class="arp-muted">未打开聊天</span>';
    const n = sdk.queuePending();
    const q = $('.arp-queue', st.root);
    q.innerHTML = n ? `<i class="fa-solid fa-spinner fa-spin"></i> 队列 ${n}` : '';
    q.classList.toggle('on', !!n);
    void c;
}

function onKey(e) {
    if (!st.open || e.key !== 'Escape') return;
    e.stopPropagation(); e.preventDefault();
    if (st.side.drawer) { toggleSide(false); return; }
    closeStudio();
}

export async function openStudio(page) {
    if (!st.root) st.root = buildShell();
    if (page && PAGES.some(p => p.id === page)) st.page = page;
    st.root.classList.add('open');
    document.body.classList.add('arp-studio-open');
    if (!st.open) document.addEventListener('keydown', onKey, true);
    st.open = true;
    applySide();
    renderSide();
    updateHeader();
    await show(st.page);
}

export function closeStudio() {
    if (!st.open) return;
    const dirty = (st.outline.dirty && '大纲') || (st.pr.dirty && '提示词') || (st.th.draft && st.th.dirty && '小剧场模板');
    if (dirty && !confirm(`${dirty}有未保存的修改，仍然关闭？（修改会保留在编辑器里，再次打开可继续）`)) return;
    st.open = false;
    st.root?.classList.remove('open');
    document.body.classList.remove('arp-studio-open');
    document.removeEventListener('keydown', onKey, true);
}

async function show(page, { keepScroll = false } = {}) {
    if (!st.root) return;
    const changed = page !== st.page;
    st.page = page;
    $$('.arp-nav-item', st.root).forEach(b => b.classList.toggle('active', b.dataset.page === page));
    const active = $(`.arp-nav-item[data-page="${page}"]`, st.root);
    if (changed) active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const body = $('.arp-body', st.root);
    const tok = ++st.tok;
    const scroll = keepScroll && !changed ? body.scrollTop : 0;
    const inner = keepScroll ? null : body;
    if (inner && !body.firstElementChild) body.innerHTML = '<div class="arp-loading"><i class="fa-solid fa-spinner fa-spin"></i> 读取中…</div>';
    let view;
    try {
        view = await RENDER[page]();
    } catch (e) {
        console.warn(LOG, page, e);
        view = { html: pageHead(PAGES.find(p => p.id === page)?.label || '') + `<div class="arp-error"><i class="fa-solid fa-triangle-exclamation"></i> 读取失败：${E(e?.message || e)}</div>` };
    }
    if (tok !== st.tok) return;
    body.innerHTML = `<div class="arp-page arp-page-${page}">${view.html}</div>`;
    body.dataset.page = page;
    for (const d of $$('details[data-key]', body)) if (st.openKeys.has(d.dataset.key)) d.open = true;
    try { view.bind?.(body.firstElementChild); } catch (e) { console.warn(LOG, 'bind', e); }
    body.scrollTop = scroll;
    updateHeader();
}

function refresh(pages, delay = 120) {
    if (!st.open || (pages && !pages.has(st.page))) return;
    clearTimeout(st.refreshTimer);
    st.refreshTimer = setTimeout(() => {
        if (st.page === 'prompts' && st.pr.dirty) return;
        if (st.page === 'theater' && st.th.draft) return;
        void show(st.page, { keepScroll: true });
    }, delay);
}

/** Delegate clicks on [data-act] inside a page element. */
function onAct(el, handlers) {
    el.addEventListener('click', async (e) => {
        const t = e.target.closest('[data-act]');
        if (!t || !el.contains(t) || t.disabled) return;
        const fn = handlers[t.dataset.act];
        if (!fn) return;
        e.preventDefault();
        await fn(t, e);
    });
}

// ---------------------------------------------------------------- 本轮

function stepIcon(s) {
    return { run: '<i class="fa-solid fa-spinner fa-spin"></i>', ok: '<i class="fa-solid fa-circle-check"></i>', skip: '<i class="fa-solid fa-circle-minus"></i>', fail: '<i class="fa-solid fa-circle-xmark"></i>' }[s] || '<i class="fa-regular fa-circle"></i>';
}
const STATUS_LABEL = { run: '进行中', ok: '完成', skip: '跳过', fail: '失败' };

function latestDirectorFloor() {
    const chat = ctx()?.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m?.is_user) { const d = m.extra?.agentrp?.director; if (d) return { index: i, d }; }
    }
    return null;
}

function tagsHtml(tags) {
    const entries = Object.entries(tags || {});
    if (!entries.length) return '<span class="arp-muted">（没有标签）</span>';
    const first = ['act', 'scene'];
    entries.sort((a, b) => ((first.indexOf(a[0]) + 1 || 99) - (first.indexOf(b[0]) + 1 || 99)));
    return entries.map(([k, v]) => `<div class="arp-tag"><div class="arp-tag-name">&lt;${E(k)}&gt;</div>${textBlock([].concat(v ?? []).join('\n\n'))}</div>`).join('');
}

async function renderRound() {
    const log = sdk.getRunLog();
    const groups = new Map();
    for (const e of log) {
        const k = Number.isFinite(e.floor) ? e.floor : -2;
        if (!groups.has(k)) groups.set(k, []);
        const g = groups.get(k);
        // A step that ran again (re-run, chat re-opened) replaces its earlier entry: show the latest result once.
        const j = g.findIndex(x => x.step === e.step);
        if (j >= 0) g.splice(j, 1);
        g.push(e);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === -1 ? -0.5 : a) < (b === -1 ? -0.5 : b) ? 1 : -1);
    const ds = director.getSettings();
    const pending = sdk.queuePending();
    const sub = [
        badge(`当前模式：${(mode.MODES.find(m => m.id === (ds?.enabled ? 'agent' : 'companion')) || {}).label || ''}`, 'arp-st-live'),
        pending ? badge(`后台队列 ${pending}`, 'arp-st-run') : badge('后台空闲', 'arp-st-other'),
    ].join(' ');

    const groupHtml = keys.map((k, gi) => {
        const items = groups.get(k);
        const title = k === -1 ? '角色卡准备' : k === -2 ? '其他' : `第 ${Number(k) || 0} 楼`;
        const fail = items.filter(x => x.status === 'fail').length, run = items.filter(x => x.status === 'run').length;
        const rows = items.map(e => `
          <div class="arp-step arp-step-${E(e.status)}">
            <span class="arp-step-icon" title="${E(STATUS_LABEL[e.status] || e.status)}">${stepIcon(e.status)}</span>
            <span class="arp-step-name" title="${E(e.step)}">${E(String(e.step || '').replace(/^卡预备·.*·/, '').replace(/^卡预备·/, ''))}</span>
            <span class="arp-step-ms">${e.ms != null ? ((Number(e.ms) || 0) >= 1000 ? ((Number(e.ms) || 0) / 1000).toFixed(1) + ' s' : (Number(e.ms) || 0) + ' ms') : ''}</span>
            <span class="arp-step-time">${E(new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false }))}</span>
            ${e.detail ? `<div class="arp-step-detail">${E(e.detail)}</div>` : ''}
          </div>`).join('');
        return `<div class="arp-card arp-log-group${gi === 0 ? ' latest' : ''}">
            <div class="arp-card-head"><b>${E(title)}</b>${k === -1 ? '<span class="arp-muted arp-small">每张卡做一次，之后读缓存</span>' : ''}${run ? badge(`${run} 进行中`, 'arp-st-run') : ''}${fail ? badge(`${fail} 失败`, 'arp-st-fail') : ''}<span class="arp-grow"></span><span class="arp-muted">${items.length} 步</span></div>
            <div class="arp-steps">${rows}</div></div>`;
    }).join('');

    const lf = latestDirectorFloor();
    let dirHtml;
    if (!currentChatId()) dirHtml = empty('fa-comments', '还没有打开聊天');
    else if (!lf) dirHtml = `<div class="arp-muted arp-pad">当前聊天里还没有经过导演的用户楼层。开启 agent 模式后发送消息，这里会显示导演收到的材料。</div>`;
    else {
        const { index, d } = lf;
        const cur = (d.curated || []).map(p => `
          <div class="arp-mat">
            <div class="arp-mat-head"><b>${E(p.title || '（无标题）')}</b>${p.kind ? badge(KIND_LABEL[p.kind] || p.kind) : ''}${(p.for === 'others' || p.distance === 'offscreen') ? badge('别人的生活', 'arp-vis-disc') : badge('主角线', 'arp-vis-pub')}</div>
            ${p.adapt ? `<div class="arp-mat-adapt">${E(p.adapt)}</div>` : ''}
            ${p.why ? `<div class="arp-mat-why"><i class="fa-solid fa-lightbulb"></i> ${E(p.why)}</div>` : ''}
          </div>`).join('');
        dirHtml = `
          <div class="arp-meta-line">第 ${Number(index) || 0} 楼 · 预设 ${E(d.preset || '—')} · ${fmtTime(d.at)}</div>
          <div class="arp-label">用户原始输入</div>
          <div class="arp-quote">${E(d.input || '')}</div>
          <div class="arp-label">导演收到的素材 <span class="arp-muted">（${(d.curated || []).length}）</span></div>
          ${cur || '<div class="arp-muted">本轮没有素材（素材挑选关闭、跳过或失败）。</div>'}
          ${details(`round-tags-${Number(index) || 0}`, `<i class="fa-solid fa-tags"></i> 导演标签（${Object.keys(d.tags || {}).length}）`, tagsHtml(d.tags))}`;
    }
    const html = pageHead('本轮', sub) + `
      <div class="arp-grid-2 arp-round">
        <div class="arp-col">
          <div class="arp-section-title">各步骤运行结果</div>
          ${keys.length ? groupHtml : `<div class="arp-card">${empty('fa-wave-square', '本次打开页面后还没有运行记录', '发送消息后这里会实时显示每一步。更早的记录在「运行日志」里。')}</div>`}
        </div>
        <div class="arp-col">
          <div class="arp-section-title">最近一次小导演</div>
          <div class="arp-card">${dirHtml}</div>
        </div>
      </div>`;
    return { html };
}

// ---------------------------------------------------------------- 大纲

function proposalHtml(p, curText) {
    const cur = grand.sections(curText || grand.DEFAULT_OUTLINE);
    const secs = Object.entries(p.sections || {}).map(([name, body]) => {
        const old = cur.find(s => s.name === name.trim());
        const prot = name.trim() === '用户的硬性要求';
        const diff = lineDiff(old?.body ?? '', String(body ?? '').trim());
        const left = diff.filter(x => x.t !== 'add').map(x => `<div class="arp-dl ${x.t}">${E(x.s) || '&nbsp;'}</div>`).join('');
        const right = diff.filter(x => x.t !== 'del').map(x => `<div class="arp-dl ${x.t}">${E(x.s) || '&nbsp;'}</div>`).join('');
        return `<div class="arp-diff-sec">
            <div class="arp-diff-name">## ${E(name)} ${old ? '' : badge('新段落', 'arp-st-live')}${prot ? badge('受保护，采纳时不会写入', 'arp-st-fail') : ''}</div>
            <div class="arp-diff">
              <div class="arp-diff-col"><div class="arp-diff-h">现在</div>${old ? left : '<div class="arp-muted">（无）</div>'}</div>
              <div class="arp-diff-col"><div class="arp-diff-h">提案</div>${right}</div>
            </div></div>`;
    }).join('');
    return `<div class="arp-proposal" data-id="${E(p.id)}">
        <div class="arp-proposal-head"><i class="fa-solid fa-code-pull-request"></i><b>${E(p.summary || '修订提案')}</b>
          ${badge(p.source === 'review' ? '拍后复盘' : '对谈室')}<span class="arp-muted">${fmtTime(p.at)}</span></div>
        ${secs}
        <div class="arp-row-end">${btn('reject', '拒绝', { icon: 'fa-xmark', cls: 'ghost', attrs: `data-id="${E(p.id)}"` })}${btn('accept', '采纳', { icon: 'fa-check', cls: 'primary', attrs: `data-id="${E(p.id)}"` })}</div>
      </div>`;
}

async function renderOutline() {
    const chat = currentChatId();
    if (!chat) return { html: pageHead('大纲') + empty('fa-comments', '还没有打开聊天', '大纲和对谈室按聊天保存，先打开一个聊天。') };
    const o = st.outline;
    if (o.chat !== chat) Object.assign(o, { chat, draft: null, dirty: false, room: '', error: '', talking: false, retryText: '' });
    const s = await sdk.settings();
    const doc = grand.getOutline();
    if (!o.dirty) o.draft = doc.text;
    const room = grand.getRoom();
    const pending = (doc.pending || []).filter(p => p.status === 'pending');
    const hist = [...(doc.history || [])].reverse();

    const modeSel = `<label class="arp-inline">模式 <select class="arp-input" data-k="grandMode">${GRAND_MODES.map(([v, l, d]) => `<option value="${v}" title="${E(d)}"${s.grandMode === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`;
    const editor = `
      <div class="arp-card arp-outline-editor">
        <div class="arp-card-head"><b>大纲</b><span class="arp-muted">r${Number(doc.rev) || 0}</span><span class="arp-dirty${o.dirty ? ' on' : ''}" title="有未保存的修改">● 未保存</span><span class="arp-grow"></span>
          ${btn('draft', doc.text ? '重新起草' : '让大导演起草', { icon: 'fa-wand-magic-sparkles', cls: doc.text ? 'ghost' : 'primary' })}
          ${!doc.text && !o.draft ? btn('default', '使用默认骨架', { icon: 'fa-table-list', cls: 'ghost' }) : ''}
          ${o.dirty ? btn('discard', '放弃修改', { cls: 'ghost' }) : ''}
          ${btn('save', '保存', { icon: 'fa-floppy-disk', cls: 'primary', attrs: o.dirty ? '' : 'disabled' })}</div>
        <textarea class="arp-input arp-outline-text" spellcheck="false" placeholder="还没有大纲。不用管它也行：开始玩以后，大导演会根据卡、开场和你的输入自动起草一份，并随剧情自动修订。也可以点「让大导演起草」、自己写，或在右边的对谈室里讨论。">${E(o.draft ?? '')}</textarea>
        <div class="arp-hint">按 <code>## 段落名</code> 分段。「用户的硬性要求」段只有你自己能改，大导演的提案不会写入。小导演只看到「当前阶段」与近处的未来。</div>
      </div>`;
    const props = `
      <div class="arp-card">
        <div class="arp-card-head"><b>待处理提案</b>${pending.length ? badge(String(pending.length), 'arp-st-run') : ''}</div>
        ${pending.length ? pending.map(p => proposalHtml(p, doc.text)).join('') : '<div class="arp-muted arp-pad">暂无提案。</div>'}
      </div>`;
    const histHtml = `
      <div class="arp-card">
        ${details('outline-history', `<b>历史版本</b> <span class="arp-muted">（${hist.length}）</span>`, hist.length ? hist.map(h => `
          <div class="arp-hist">
            <div class="arp-hist-head"><b>r${Number(h.rev) || 0}</b><span class="arp-muted">${fmtTime(h.at)}</span><span class="arp-hist-why">${E(h.why || '')}</span><span class="arp-grow"></span>${btn('restore', '恢复', { icon: 'fa-clock-rotate-left', cls: 'ghost sm', attrs: `data-rev="${Number(h.rev) || 0}"` })}</div>
            ${details(`outline-h-${Number(h.rev) || 0}`, '<span class="arp-muted">查看内容</span>', `<pre class="arp-pre">${E(h.text || '（空）')}</pre>`, 'arp-sub-details')}
          </div>`).join('') : '<div class="arp-muted">还没有历史版本。</div>')}
      </div>`;
    const bubbles = room.messages.map(m => `
      <div class="arp-bubble ${m.role === 'user' ? 'me' : 'them'}">
        <div class="arp-bubble-who">${m.role === 'user' ? '你' : '大导演'}<span class="arp-muted">${m.at ? E(new Date(m.at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })) : ''}</span>${m.proposalId ? badge('附提案', 'arp-st-run') : ''}</div>
        <div class="arp-bubble-text">${E(m.content)}</div>
      </div>`).join('');
    const roomHtml = `
      <div class="arp-card arp-room">
        <div class="arp-card-head"><b>对谈室</b><span class="arp-muted">和大导演讨论走向；修订会以提案出现在左侧</span><span class="arp-grow"></span>${room.messages.length ? btn('clear', '清空', { icon: 'fa-broom', cls: 'ghost sm' }) : ''}</div>
        <div class="arp-room-log">
          ${bubbles || `<div class="arp-room-empty">${empty('fa-comments', '还没有对话', '比如：「帮我起草一份大纲」「接下来三周想让学生会换届成为背景」')}</div>`}
          ${o.talking ? '<div class="arp-bubble them typing"><div class="arp-bubble-who">大导演</div><div class="arp-bubble-text"><i class="fa-solid fa-spinner fa-spin"></i> 思考中…</div></div>' : ''}
          ${o.error ? `<div class="arp-error"><i class="fa-solid fa-triangle-exclamation"></i> ${E(o.error)}${o.retryText && !o.talking ? ` ${btn('retry', '重试', { icon: 'fa-rotate-right', cls: 'ghost sm' })}` : ''}</div>` : ''}
        </div>
        <div class="arp-room-input">
          <textarea class="arp-input" rows="3" placeholder="说点什么…（Ctrl+Enter 发送）"${o.talking ? ' disabled' : ''}>${E(o.room)}</textarea>
          ${btn('send', o.talking ? '等待中' : '发送', { icon: o.talking ? 'fa-spinner fa-spin' : 'fa-paper-plane', cls: 'primary', attrs: o.talking ? 'disabled' : '' })}
        </div>
      </div>`;
    const html = pageHead('大纲', `当前聊天：${E(chat)}`, modeSel) + `
      <div class="arp-grid-2 arp-outline">
        <div class="arp-col">${editor}${props}${histHtml}</div>
        <div class="arp-col">${roomHtml}</div>
      </div>`;
    return {
        html,
        bind(el) {
            const ta = $('.arp-outline-text', el);
            const saveBtn = $('[data-act="save"]', el);
            ta.addEventListener('input', () => {
                o.draft = ta.value; o.dirty = ta.value !== grand.getOutline().text;
                $('.arp-dirty', el).classList.toggle('on', o.dirty);
                saveBtn.disabled = !o.dirty;
            });
            const rta = $('.arp-room-input textarea', el);
            rta.addEventListener('input', () => { o.room = rta.value; });
            rta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('[data-act="send"]', el)?.click(); } });
            const log = $('.arp-room-log', el);
            log.scrollTop = log.scrollHeight;
            $('[data-k="grandMode"]', el).addEventListener('change', async e => { if (!(await saved(() => sdk.saveSettings({ grandMode: e.target.value }), '大导演模式已更新'))) refresh(null, 0); });
            const ask = async (text, run) => {
                const forChat = currentChatId();
                o.talking = true; o.error = ''; o.retryText = ''; o.room = '';
                refresh(null, 0);
                try { await run(); } catch (e) { if (o.chat === forChat) { o.error = `大导演没有回复成功：${e?.message || e}`; o.retryText = text; } }
                finally { if (o.chat === forChat) o.talking = false; refresh(null, 0); }
            };
            onAct(el, {
                save: async () => {
                    if (!(await saved(() => grand.setOutlineText(o.draft ?? ''), '大纲已保存'))) return; // keep the draft on failure
                    o.dirty = false; refresh(null, 0);
                },
                discard: async () => { o.dirty = false; o.draft = null; refresh(null, 0); },
                default: async () => { o.draft = grand.DEFAULT_OUTLINE; o.dirty = true; refresh(null, 0); },
                draft: async () => {
                    if (doc.text && !confirm('重新起草会替换当前大纲（旧版本留在历史里，可以恢复）。继续？')) return;
                    toast('info', '大导演起草中…');
                    const ok = await saved(() => grand.draftOutline({ reason: doc.text ? 'redraft' : 'manual' }).then(r => { if (!r) throw new Error('没有生成大纲'); return r; }), '大纲已起草');
                    if (ok) { o.draft = null; o.dirty = false; refresh(null, 0); }
                },
                accept: async (b) => {
                    if (o.dirty && !confirm('编辑器里有未保存的修改，采纳提案后会被新的大纲替换。继续？')) return;
                    if (!(await saved(() => grand.acceptProposal(b.dataset.id), '已采纳提案'))) return;
                    o.dirty = false; refresh(null, 0);
                },
                reject: async (b) => { await guard(() => grand.rejectProposal(b.dataset.id), '已拒绝提案'); refresh(null, 0); },
                restore: async (b) => {
                    if (!confirm(`把大纲恢复到 r${b.dataset.rev}？（当前版本会留在历史里）`)) return;
                    if (!(await saved(() => grand.restoreOutline(Number(b.dataset.rev)), '已恢复'))) return;
                    o.dirty = false; refresh(null, 0);
                },
                clear: async () => { if (confirm('清空对谈记录？（大纲和提案不受影响）')) { await guard(() => grand.clearRoom()); refresh(null, 0); } },
                send: async () => {
                    const text = o.room.trim();
                    if (!text || o.talking) return;
                    await ask(text, () => grand.talk(text));
                },
                retry: async () => {
                    const text = o.retryText;
                    if (!text || o.talking) return;
                    // grand.talk() stores the user message before calling the model; retryLast() re-asks without duplicating it.
                    await ask(text, typeof grand.retryLast === 'function' ? () => grand.retryLast() : () => grand.talk(text));
                },
            });
        },
    };
}

// ---------------------------------------------------------------- 世界

const CADENCE = { every: '每楼', daily: '每天', weekly: '每周', 'on-event': '有事时' };

async function renderWorld() {
    const ch = currentCard();
    if (!ch.avatar) return { html: pageHead('世界') + empty('fa-id-card', '还没有选择角色卡') };
    const [profile, s] = await Promise.all([sdk.api('/studio/profile?card=' + encodeURIComponent(ch.avatar)).catch(() => null), sdk.settings()]);
    const { index, state } = currentChatId() ? sdk.latestState() : { index: -1, state: {} };
    const w = state.world || null;
    const actions = btn('prep', '重新准备本卡（画像 / 卡生态池 / 格式）', { icon: 'fa-rotate', cls: 'ghost' }) + btn('regen', '重新生成画像', { icon: 'fa-wand-magic-sparkles', cls: 'ghost' });
    const off = !s.modules?.world ? `<div class="arp-note warn"><i class="fa-solid fa-circle-info"></i> 世界推演模块已关闭（设置页可开启）。</div>` : '';
    const profHtml = profile?.modules?.length ? `
        ${profile.digest ? `<div class="arp-lead">${E(profile.digest)}</div>` : ''}
        ${profile.calendar ? `<div class="arp-meta-line"><i class="fa-regular fa-calendar"></i> ${E(profile.calendar.now || '')}${profile.calendar.note ? ` · ${E(profile.calendar.note)}` : ''}</div>` : ''}
        <div class="arp-cards-grid">${profile.modules.map(m => `
          <div class="arp-mini">
            <div class="arp-mini-head"><b>${E(m.name || m.id)}</b>${badge(CADENCE[m.cadence] || m.cadence || '每楼')}</div>
            <div class="arp-mini-body">${E(m.duty || '')}</div>
            ${Array.isArray(m.focus) && m.focus.length ? `<div class="arp-chips">${m.focus.map(f => `<span class="arp-chip">${E(f)}</span>`).join('')}</div>` : ''}
            ${m.projection ? details(`wp-${m.id}`, '<span class="arp-muted">给小导演的口径</span>', textBlock(m.projection), 'arp-sub-details') : ''}
          </div>`).join('')}</div>
        <div class="arp-hint">生成于 ${fmtTime(profile.savedAt)}</div>`
        : `<div class="arp-muted arp-pad">这张卡还没有世界画像。开启世界推演后，下一楼会自动生成；也可以点「重新准备本卡」提前生成。</div>`;
    let stateHtml;
    if (!currentChatId()) stateHtml = empty('fa-comments', '还没有打开聊天');
    else if (!w?.modules || !Object.keys(w.modules).length) stateHtml = `<div class="arp-muted arp-pad">当前聊天还没有世界推演记录。</div>`;
    else {
        stateHtml = `
          <div class="arp-world-top">
            ${w.time ? `<div class="arp-time"><i class="fa-regular fa-clock"></i> ${E(w.time)}</div>` : ''}
            ${w.digest ? `<div class="arp-lead">${E(w.digest)}</div>` : ''}
            <div class="arp-meta-line">来自第 ${Number(index) || 0} 楼${w.floor != null && w.floor !== index ? `（世界最后推进于第 ${Number(w.floor) || 0} 楼）` : ''}</div>
          </div>
          ${Object.values(w.modules).map(m => `
            <div class="arp-module">
              <div class="arp-module-head"><b>${E(m.name || m.id)}</b><span class="arp-muted">${Array.isArray(m.records) ? m.records.length : 0} 条 · 第 ${m.floor != null ? Number(m.floor) || 0 : '?'} 楼</span></div>
              ${(Array.isArray(m.records) ? m.records : []).map(r => `
                <div class="arp-record vis-${E(r.visibility || 'public')}">
                  <div class="arp-record-head"><b>${E(r.label)}</b>${statusBadge(r.status)}${visBadge(r.visibility)}</div>
                  <div class="arp-record-body">${E(r.summary || '')}</div>
                  ${Array.isArray(r.knownBy) && r.knownBy.length ? `<div class="arp-known"><i class="fa-solid fa-eye"></i> 知情：${r.knownBy.map(x => E(x)).join('、')}</div>` : ''}
                </div>`).join('') || '<div class="arp-muted">（无记录）</div>'}
            </div>`).join('')}`;
    }
    const html = pageHead('世界', `当前角色卡：${E(ch.name)} · 世界画像按卡保存，各模块的记录跟着楼层走`, actions) + off + `
      <div class="arp-card"><div class="arp-card-head"><b>世界画像</b><span class="arp-muted">这张卡在主角之外持续运转的系统</span></div>${profHtml}</div>
      <div class="arp-card"><div class="arp-card-head"><b>当前世界</b></div>${stateHtml}</div>`;
    return {
        html,
        bind(el) {
            onAct(el, {
                regen: async () => {
                    if (!confirm('清除这张卡的世界画像？下一楼世界推演时会按卡重新生成（之前的世界记录保留）。')) return;
                    await guard(() => sdk.api('/studio/profile', { method: 'POST', body: { card: ch.avatar, profile: null } }), '已清除画像，下一楼会重新生成');
                    refresh(null, 0);
                },
                prep: async () => {
                    if (!confirm('重新准备这张卡：重新生成世界画像、卡生态池和格式分析（会调用模型，在后台运行）。继续？')) return;
                    const s2 = await sdk.settings();
                    if (!s2.enabled) { toast('warning', '工作室总开关已关闭（设置页），不会运行卡预备。'); return; }
                    toast('info', '已开始，进度见「本轮」页的「卡预备」分组');
                    void sdk.queue('cardprep', () => prepareCard(ch.avatar, { force: true, reason: 'studio' })).then(() => refresh(new Set(['world', 'material', 'format', 'round']), 0));
                    show('round');
                },
            });
        },
    };
}

// ---------------------------------------------------------------- 生态

async function renderEcology() {
    if (!currentChatId()) return { html: pageHead('生态') + empty('fa-comments', '还没有打开聊天') };
    const { index, state } = sdk.latestState();
    const eco = state.ecology;
    if (!eco || (!eco.actors?.length && !eco.events?.length)) return { html: pageHead('生态') + empty('fa-people-group', '当前聊天还没有生态记录', '开启生态模块后，每楼正文结束会在后台更新镜头外的人和事。') };
    const q = st.eco.q.trim();
    const actors = (eco.actors || []).filter(a => (!st.eco.offOnly || !a.onscreen) && (!q || JSON.stringify(a).includes(q)))
        .sort((a, b) => (b.onscreen - a.onscreen) || ((b.updated ?? 0) - (a.updated ?? 0)));
    const actorCard = (a) => `
      <div class="arp-actor${a.onscreen ? ' onscreen' : ''}">
        <div class="arp-actor-head"><b>${E(a.name)}</b>${a.onscreen ? badge('在镜头里', 'arp-st-live') : badge('镜头外', 'arp-st-other')}${a.updated != null ? `<span class="arp-muted">第 ${Number(a.updated) || 0} 楼</span>` : ''}</div>
        <dl class="arp-actor-fields">
          ${a.location ? `<dt><i class="fa-solid fa-location-dot"></i></dt><dd>${E(a.location)}</dd>` : ''}
          ${a.activity ? `<dt>在做</dt><dd>${E(a.activity)}</dd>` : ''}
          ${a.goal ? `<dt>想要</dt><dd>${E(a.goal)}</dd>` : ''}
          ${a.concern ? `<dt>顾虑</dt><dd>${E(a.concern)}</dd>` : ''}
          ${a.next ? `<dt>下一步</dt><dd>${E(a.next)}</dd>` : ''}
        </dl>
        ${Array.isArray(a.knows) && a.knows.length ? details(`eco-k-${a.id}`, `<i class="fa-solid fa-brain"></i> 知道的事（${a.knows.length}）`, `<ul class="arp-knows">${a.knows.map(k => `<li>${E(k.what ?? k)}${k.how ? ` ${badge(k.how, 'arp-how')}` : ''}</li>`).join('')}</ul>`, 'arp-sub-details') : ''}
      </div>`;
    const events = (eco.events || []).slice().sort((a, b) => (String(a.status).includes('结束') - String(b.status).includes('结束')) || ((b.updated ?? 0) - (a.updated ?? 0)));
    const html = pageHead('生态', `来自第 ${Number(index) || 0} 楼${eco.floor != null && eco.floor !== index ? `（最后更新于第 ${Number(eco.floor) || 0} 楼）` : ''} · ${Array.isArray(eco.actors) ? eco.actors.length : 0} 人 · ${Array.isArray(eco.events) ? eco.events.length : 0} 件事`) + `
      ${eco.digest ? `<div class="arp-card arp-lead-card"><div class="arp-lead">${E(eco.digest)}</div></div>` : ''}
      <div class="arp-section-title">人物
        <span class="arp-grow"></span>
        <input class="arp-input arp-search" type="search" placeholder="筛选人物…" value="${E(st.eco.q)}">
        <label class="arp-check"><input type="checkbox" data-k="offOnly"${st.eco.offOnly ? ' checked' : ''}> 只看镜头外</label>
      </div>
      <div class="arp-actors">${actors.map(actorCard).join('') || '<div class="arp-muted arp-pad">没有符合的人物。</div>'}</div>
      <div class="arp-grid-2 arp-eco-bottom">
        <div class="arp-col">
          <div class="arp-section-title">事件</div>
          <div class="arp-card">${events.map(e => `
            <div class="arp-record vis-${E(e.visibility || 'public')}">
              <div class="arp-record-head"><b>${E(e.name)}</b>${statusBadge(e.status)}${visBadge(e.visibility)}${e.where ? `<span class="arp-muted"><i class="fa-solid fa-location-dot"></i> ${E(e.where)}</span>` : ''}</div>
              ${e.progress ? `<div class="arp-record-body">${E(e.progress)}</div>` : ''}
              ${Array.isArray(e.who) && e.who.length ? `<div class="arp-known"><i class="fa-solid fa-user-group"></i> ${e.who.map(x => E(x)).join('、')}</div>` : ''}
              ${Array.isArray(e.knownBy) && e.knownBy.length ? `<div class="arp-known"><i class="fa-solid fa-eye"></i> 知情：${e.knownBy.map(x => E(x)).join('、')}</div>` : ''}
            </div>`).join('') || '<div class="arp-muted">（没有事件）</div>'}</div>
        </div>
        <div class="arp-col">
          <div class="arp-section-title">地点</div>
          <div class="arp-card">${(eco.places || []).map(p => `<div class="arp-place"><b><i class="fa-solid fa-location-dot"></i> ${E(p.name)}</b><div>${E(p.state || '')}</div></div>`).join('') || '<div class="arp-muted">（没有地点）</div>'}</div>
        </div>
      </div>`;
    return {
        html,
        bind(el) {
            const inp = $('.arp-search', el);
            let t = 0;
            inp.addEventListener('input', () => { st.eco.q = inp.value; clearTimeout(t); t = setTimeout(async () => { await show('ecology', { keepScroll: true }); const i2 = $('.arp-search', st.root); i2?.focus(); i2?.setSelectionRange(i2.value.length, i2.value.length); }, 250); });
            $('[data-k="offOnly"]', el).addEventListener('change', e => { st.eco.offOnly = e.target.checked; refresh(null, 0); });
        },
    };
}

// ---------------------------------------------------------------- 素材

function recentCurated(limit = 8) {
    const chat = ctx()?.chat || [];
    const out = [];
    for (let i = chat.length - 1; i >= 0 && out.length < limit; i--) {
        const d = chat[i]?.is_user && chat[i].extra?.agentrp?.director;
        if (d?.curated?.length) out.push({ index: i, at: d.at, picks: d.curated });
    }
    return out;
}

function grammarHtml(list) {
    if (!Array.isArray(list) || !list.length) return '<span class="arp-muted">—</span>';
    return `<ul class="arp-list">${list.map(x => `<li>${typeof x === 'object' ? objectLine(x) : E(x)}</li>`).join('')}</ul>`;
}

async function renderMaterial() {
    const m = st.mat;
    const ch = currentCard();
    const limit = 30;
    const card = m.kind === 'template' && m.onlyCard && ch.avatar ? ch.avatar : '';
    const qs = `kind=${m.kind}&q=${encodeURIComponent(m.q)}&card=${encodeURIComponent(card)}&offset=${m.offset}&limit=${limit}`;
    const [stats, list, pool] = await Promise.all([
        sdk.api('/studio/material/stats').catch(() => null),
        sdk.api('/studio/material/list?' + qs),
        m.kind === 'template' && ch.avatar ? sdk.api('/studio/cardpool?card=' + encodeURIComponent(ch.avatar)).catch(() => null) : null,
    ]);
    const tabs = ['daily', 'template', 'prototype'].map(k => `<button type="button" class="arp-tab${m.kind === k ? ' active' : ''}" data-act="kind" data-kind="${k}">${KIND_LABEL[k]}${stats?.[k] ? `<span class="arp-tab-n">${Number(stats[k].count) || 0}</span>` : ''}</button>`).join('');
    const statLine = stats ? ['daily', 'template', 'prototype'].map(k => `<div class="arp-stat"><b>${Number(stats[k]?.count) || 0}</b><span>${KIND_LABEL[k]}</span><small>已用 ${Number(stats[k]?.used) || 0}</small></div>`).join('') : '';
    const titleOf = (r) => r.title || r.name || r.id;
    const subOf = (r) => (m.kind === 'daily' ? r.setting : m.kind === 'prototype' ? [r.category, r.scale].filter(Boolean).join(' · ') : [r.form, r.cardName].filter(Boolean).join(' · ')) || '';
    const rows = list.rows.map((r, i) => details(`mat-${m.kind}-${r.id}`, `
        <span class="arp-mat-title">${E(titleOf(r))}</span>
        <span class="arp-mat-sub">${E(subOf(r))}</span>
        ${Number(r._uses) ? badge(`用过 ${r._uses}`, 'arp-st-run') : ''}`, fieldsHtml(r, ['title', 'name']), 'arp-mat-row')).join('');
    const pages = Math.max(1, Math.ceil((Number(list.total) || 0) / limit)), pageNo = Math.floor(m.offset / limit) + 1;
    const poolHtml = m.kind !== 'template' ? '' : `
      <div class="arp-card arp-pool">
        <div class="arp-card-head"><b>本卡生态池</b><span class="arp-muted">${E(ch.name || '')}</span>${pool?.source ? badge(pool.source === 'liyuan' ? '导入' : pool.source === 'auto' ? '自动适配' : pool.source) : ''}</div>
        ${pool ? `
          ${pool.digest ? `<div class="arp-lead">${E(pool.digest)}</div>` : ''}
          <div class="arp-grid-2">
            <div>${details('pool-wg', `<b>世界语法</b> <span class="arp-muted">（${Array.isArray(pool.worldGrammar) ? pool.worldGrammar.length : 0}）</span>`, grammarHtml(pool.worldGrammar))}</div>
            <div>${details('pool-ag', `<b>人物语法</b> <span class="arp-muted">（${Array.isArray(pool.actorGrammar) ? pool.actorGrammar.length : 0}）</span>`, grammarHtml(pool.actorGrammar))}</div>
          </div>`
        : `<div class="arp-muted arp-pad">${ch.avatar ? '这张卡还没有生态池。可以在「世界」页点「重新准备本卡」从叙事原型自动适配一份。' : '还没有选择角色卡。'}</div>`}
      </div>`;
    const recent = recentCurated();
    const recentHtml = `
      <div class="arp-card">
        ${details('mat-recent', `<b>最近被导演采用</b> <span class="arp-muted">（${recent.length} 轮）</span>`, recent.length ? recent.map(r => `
          <div class="arp-recent">
            <div class="arp-meta-line">第 ${Number(r.index) || 0} 楼 · ${fmtTime(r.at)}</div>
            ${r.picks.map(p => `<div class="arp-mat"><div class="arp-mat-head"><b>${E(p.title)}</b>${p.kind ? badge(KIND_LABEL[p.kind] || p.kind) : ''}${(p.for === 'others' || p.distance === 'offscreen') ? badge('别人的生活', 'arp-vis-disc') : badge('主角线', 'arp-vis-pub')}</div>${p.adapt ? `<div class="arp-mat-adapt">${E(p.adapt)}</div>` : ''}${p.why ? `<div class="arp-mat-why"><i class="fa-solid fa-lightbulb"></i> ${E(p.why)}</div>` : ''}</div>`).join('')}
          </div>`).join('') : `<div class="arp-muted">${currentChatId() ? '当前聊天还没有导演采用过素材。' : '还没有打开聊天。'}</div>`)}
      </div>`;
    const empty = stats && !['daily', 'template', 'prototype'].some(k => Number(stats[k]?.count));
    const packBar = `
      <div class="arp-card arp-pack">
        <div class="arp-card-head"><b>素材包</b><span class="arp-muted">导入别人分享的素材包，或把自己的素材导出备份</span></div>
        ${empty ? '<div class="arp-lead">素材库还是空的。导入素材包（日常剧情卡）后，素材助手会从里面挑；没有素材时，素材助手会直接根据这张卡的生态池和当前剧情构思，其他功能照常工作。</div>' : ''}
        <div class="arp-row-btns">
          ${btn('pack-import', '导入素材包 / 数据包', { icon: 'fa-file-import', cls: 'primary sm' })}
          ${btn('pack-export-mat', '导出素材', { icon: 'fa-file-export', cls: 'ghost sm' })}
          ${btn('pack-export-full', '导出全部 AgentRP 数据', { icon: 'fa-box-archive', cls: 'ghost sm' })}
          ${empty ? '' : btn('mat-clear', '清空素材库', { icon: 'fa-trash', cls: 'ghost sm danger' })}
        </div>
      </div>`;
    const html = pageHead('素材库', '素材库所有卡共用；「卡生态模板」按卡单独保存') + `
      ${statLine ? `<div class="arp-stats">${statLine}</div>` : ''}
      ${packBar}
      ${recentHtml}
      <div class="arp-tabs">${tabs}</div>
      ${poolHtml}
      <div class="arp-toolbar">
        <input class="arp-input arp-search" type="search" placeholder="搜索${KIND_LABEL[m.kind]}（关键词）" value="${E(m.q)}">
        ${m.kind === 'template' ? `<label class="arp-check"><input type="checkbox" data-k="onlyCard"${m.onlyCard ? ' checked' : ''}> 只看本卡</label>` : ''}
        <span class="arp-grow"></span>
        <span class="arp-muted">共 ${Number(list.total) || 0} 条</span>
      </div>
      <div class="arp-card arp-mat-list">${rows || '<div class="arp-muted arp-pad">没有找到。</div>'}</div>
      ${list.total > limit ? `<div class="arp-pager">${btn('prev', '上一页', { icon: 'fa-chevron-left', cls: 'ghost sm', attrs: m.offset > 0 ? '' : 'disabled' })}<span>${pageNo} / ${pages}</span>${btn('next', '下一页', { icon: 'fa-chevron-right', cls: 'ghost sm', attrs: m.offset + limit < list.total ? '' : 'disabled' })}</div>` : ''}`;
    return {
        html,
        bind(el) {
            const inp = $('.arp-search', el);
            let t = 0;
            inp.addEventListener('input', () => { clearTimeout(t); t = setTimeout(async () => { m.q = inp.value; m.offset = 0; await show('material', { keepScroll: true }); const i2 = $('.arp-search', st.root); i2?.focus(); i2?.setSelectionRange(i2.value.length, i2.value.length); }, 350); });
            $('[data-k="onlyCard"]', el)?.addEventListener('change', e => { m.onlyCard = e.target.checked; m.offset = 0; refresh(null, 0); });
            onAct(el, {
                kind: (b) => { m.kind = b.dataset.kind; m.offset = 0; m.q = ''; refresh(null, 0); },
                'pack-import': () => importPack(),
                'pack-export-mat': () => exportPack('material'),
                'pack-export-full': () => exportPack('full'),
                'mat-clear': async () => { if (!confirm('清空整个素材库？（建议先导出备份）')) return; if (await saved(() => sdk.api('/material/clear', { method: 'POST', body: {} }), '素材库已清空')) refresh(null, 0); },
                prev: () => { m.offset = Math.max(0, m.offset - limit); show('material'); },
                next: () => { m.offset += limit; show('material'); },
            });
        },
    };
}

async function exportPack(what) {
    const pack = await sdk.api('/pack/export', { method: 'POST', body: { what } });
    const blob = new Blob([JSON.stringify(pack)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `agentrp-${what === 'material' ? 'material' : 'backup'}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function importPack() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.addEventListener('change', async () => {
        const f = inp.files?.[0];
        if (!f) return;
        const text = await f.text();
        const replace = confirm('「确定」= 合并到现有数据（同 id 覆盖）；「取消」= 再选择是否完全替换。');
        let mode = 'merge';
        if (!replace) { if (!confirm('完全替换：包里有的部分会整个覆盖现有数据。确定吗？')) return; mode = 'replace'; }
        try {
            const r = await sdk.api('/pack/import', { method: 'POST', body: { pack: text, mode } });
            toast('success', `已导入：${(r.done || []).join('、') || '（空包）'}`);
            sdk.invalidatePrompt?.();
            await sdk.settings(true);
            await theater.loadTheaterSettings?.();
            refresh(null, 0);
        } catch (e) { toast('error', `导入失败：${e?.message || e}`); }
    });
    inp.click();
}

// ---------------------------------------------------------------- 小剧场

const sortTpl = (list) => list.map((t, i) => ({ t, i })).sort((a, b) => (Number(a.t.order ?? a.i) - Number(b.t.order ?? b.i)) || a.i - b.i).map(x => x.t);
const isLead = (t) => t.lead === true;

async function theaterSettings() {
    return theater.getTheaterSettings() || await theater.loadTheaterSettings();
}
async function saveTemplates(list) {
    await theater.saveTheaterSettings({ templates: list.map((t, i) => ({ ...t, order: i })) });
}

async function renderTheater() {
    const s = await theaterSettings();
    const c = ctx();
    const cur = currentCard().avatar;
    const all = sortTpl(s.templates || []);
    const th = st.th;
    const shown = all.filter(t => !th.onlyCard || !t.card || t.card === cur);
    const row = (t) => {
        const other = t.card && t.card !== cur;
        return `<div class="arp-tpl${other ? ' other' : ''}${th.editId === t.id ? ' editing' : ''}${t.enabled === false ? ' off' : ''}" data-id="${E(t.id)}" draggable="true">
          <span class="arp-drag" title="拖动排序"><i class="fa-solid fa-grip-vertical"></i></span>
          <label class="arp-switch" title="启用"><input type="checkbox" data-k="enabled"${t.enabled !== false ? ' checked' : ''}><span></span></label>
          <div class="arp-tpl-main">
            <div class="arp-tpl-name">${E(t.name)}${isLead(t) ? badge('先行', 'arp-st-run') : ''}</div>
            <div class="arp-tpl-meta">${t.card ? `<i class="fa-solid fa-thumbtack"></i> ${E(cardName(t.card))}${other ? '（其他卡）' : ''}` : '通用'} · ${t.mode === 'manual' ? '仅手动' : `每 ${Number(t.interval) || 1} 楼`} · &lt;${E(theater.outputTagOf(t) || '?')}&gt;</div>
          </div>
          <div class="arp-tpl-btns">
            <button type="button" class="arp-icon-btn" data-act="up" title="上移"><i class="fa-solid fa-arrow-up"></i></button>
            <button type="button" class="arp-icon-btn" data-act="down" title="下移"><i class="fa-solid fa-arrow-down"></i></button>
            <button type="button" class="arp-icon-btn" data-act="edit" title="编辑"><i class="fa-solid fa-pen"></i></button>
            <button type="button" class="arp-icon-btn" data-act="dup" title="复制"><i class="fa-regular fa-copy"></i></button>
            <button type="button" class="arp-icon-btn danger" data-act="del" title="删除"><i class="fa-solid fa-trash"></i></button>
          </div>
        </div>`;
    };
    let editor = '';
    if (th.draft) {
        const d = th.draft;
        const cards = new Map((c.characters || []).map(ch => [ch.avatar, ch.name]));
        if (d.card && !cards.has(d.card)) cards.set(d.card, d.card);
        const autoTag = theater.outputTagOf({ ...d, outputTag: '' });
        editor = `
          <div class="arp-card arp-tpl-editor">
            <div class="arp-card-head"><b>${th.editId ? '编辑模板' : '新建模板'}</b><span class="arp-grow"></span>${btn('cancel', '取消', { cls: 'ghost sm' })}${btn('save', '保存', { icon: 'fa-floppy-disk', cls: 'primary sm' })}</div>
            <div class="arp-form">
              <label class="arp-field wide"><span>名称</span><input class="arp-input" data-f="name" value="${E(d.name || '')}" placeholder="例如：校园论坛"></label>
              <label class="arp-field"><span>触发</span><select class="arp-input" data-f="mode"><option value="auto"${d.mode !== 'manual' ? ' selected' : ''}>自动</option><option value="manual"${d.mode === 'manual' ? ' selected' : ''}>仅手动</option></select></label>
              <label class="arp-field"><span>每几楼</span><input class="arp-input" type="number" min="1" max="100" data-f="interval" value="${E(d.interval ?? 1)}"></label>
              <label class="arp-field"><span>输出标签</span><input class="arp-input" data-f="outputTag" value="${E(d.outputTag || '')}" placeholder="${E(autoTag ? '自动：' + autoTag : '自动识别')}"></label>
              <label class="arp-field"><span>绑定角色卡</span><select class="arp-input" data-f="card"><option value="">（通用，所有角色）</option>${[...cards].map(([a, n]) => `<option value="${E(a)}"${d.card === a ? ' selected' : ''}>${E(n)}${cur === a ? '（当前）' : ''}</option>`).join('')}</select></label>
              <label class="arp-check wide"><input type="checkbox" data-f="lead"${isLead(d) ? ' checked' : ''}> 先行（先单独生成，其余模板能看到它的产出，避免撞车）</label>
              <label class="arp-check wide"><input type="checkbox" data-f="cast"${d.cast ? ' checked' : ''}> 提供人物名单（从生态里选出本楼正文里的人和几个不在场的人，附上近况和这个模板上回写到的地方；适合写旁人视角的模板）</label>
              <label class="arp-field wide"><span>指令</span><textarea class="arp-input arp-tpl-instr" data-f="instruction" spellcheck="false" placeholder="小剧场指令（写明输出用哪个标签包裹，例如 <Small_theater>…</Small_theater>）">${E(d.instruction || '')}</textarea></label>
            </div>
          </div>`;
    }
    const html = pageHead('小剧场', '按下面的顺序写进楼层；拖动或用箭头调整', `${btn('add', '新建', { icon: 'fa-plus', cls: 'ghost' })}${btn('import', '导入', { icon: 'fa-file-import', cls: 'ghost' })}${btn('export', '导出', { icon: 'fa-file-export', cls: 'ghost' })}`) + `
      <div class="arp-card arp-th-global">
        <label class="arp-switch-row"><label class="arp-switch"><input type="checkbox" data-g="enabled"${s.enabled ? ' checked' : ''}><span></span></label><span><b>自动生成小剧场</b><small class="arp-muted">不受 agent 模式开关影响；楼层「…」里的 🎭 随时可以手动生成</small></span></label>
        <div class="arp-form">
          <label class="arp-field"><span>模型（连接配置）</span><select class="arp-input" data-g="connectionProfile">${profileOptions(s.connectionProfile)}</select></label>
          <label class="arp-field"><span>最大输出</span><input class="arp-input" type="number" min="256" step="256" data-g="maxTokens" value="${E(s.maxTokens || 4096)}"></label>
        </div>
      </div>
      <div class="arp-grid-2 arp-th${th.draft ? ' with-editor' : ''}">
        <div class="arp-col">
          <div class="arp-section-title">模板 <span class="arp-muted">（${all.length}）</span><span class="arp-grow"></span><label class="arp-check"><input type="checkbox" data-k="onlyCard"${th.onlyCard ? ' checked' : ''}> 只看本卡与通用</label></div>
          <div class="arp-tpl-list">${shown.map(row).join('') || empty('fa-masks-theater', '还没有模板', '点「新建」或「导入」。卡和预设自带的格式不需要做成模板，它们由正文写、补格式兜底。')}</div>
          <div class="arp-hint">拖动或用 ↑↓ 调整顺序（决定写进楼层的先后）。灰色的是绑定到其他卡的模板。</div>
        </div>
        ${editor ? `<div class="arp-col">${editor}</div>` : ''}
      </div>`;
    return {
        html,
        bind(el) {
            const list = () => sortTpl(theater.getTheaterSettings()?.templates || []);
            const idOf = (b) => b.closest('[data-id]')?.dataset.id;
            const move = async (id, toIndex) => {
                const l = list();
                const from = l.findIndex(t => t.id === id);
                if (from < 0) return;
                const [t] = l.splice(from, 1);
                l.splice(Math.max(0, Math.min(l.length, toIndex)), 0, t);
                await guard(() => saveTemplates(l));
                refresh(null, 0);
            };
            el.addEventListener('change', async (e) => {
                const g = e.target.dataset.g;
                if (g) {
                    const v = g === 'enabled' ? e.target.checked : g === 'maxTokens' ? Math.max(256, Number(e.target.value) || 4096) : e.target.value;
                    if (!(await saved(() => theater.saveTheaterSettings({ [g]: v }), '已保存'))) refresh(null, 0);
                    return;
                }
                if (e.target.dataset.k === 'enabled') {
                    const id = idOf(e.target);
                    const l = list().map(t => (t.id === id ? { ...t, enabled: e.target.checked } : t));
                    await guard(() => saveTemplates(l));
                    refresh(null, 0);
                }
                if (e.target.dataset.k === 'onlyCard') { th.onlyCard = e.target.checked; refresh(null, 0); }
                if (e.target.dataset.f) th.dirty = true;
            });
            el.addEventListener('input', (e) => { if (e.target.dataset.f) th.dirty = true; });
            // drag & drop
            const box = $('.arp-tpl-list', el);
            box.addEventListener('dragstart', e => { const r = e.target.closest?.('.arp-tpl'); if (!r) return; th.drag = r.dataset.id; r.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', th.drag); } catch { /* ignore */ } });
            box.addEventListener('dragend', e => { e.target.closest?.('.arp-tpl')?.classList.remove('dragging'); $$('.drop-before,.drop-after', box).forEach(x => x.classList.remove('drop-before', 'drop-after')); });
            box.addEventListener('dragover', e => {
                const r = e.target.closest('.arp-tpl');
                if (!r || !th.drag) return;
                e.preventDefault();
                const after = e.clientY > r.getBoundingClientRect().top + r.offsetHeight / 2;
                $$('.drop-before,.drop-after', box).forEach(x => x.classList.remove('drop-before', 'drop-after'));
                r.classList.add(after ? 'drop-after' : 'drop-before');
            });
            box.addEventListener('drop', async e => {
                const r = e.target.closest('.arp-tpl');
                const id = th.drag; th.drag = null;
                if (!r || !id || r.dataset.id === id) return;
                e.preventDefault();
                const after = e.clientY > r.getBoundingClientRect().top + r.offsetHeight / 2;
                const l = list().filter(t => t.id !== id);
                const target = l.findIndex(t => t.id === r.dataset.id);
                await move(id, target + (after ? 1 : 0));
            });
            const readDraft = () => {
                const d = { ...th.draft };
                for (const f of $$('[data-f]', el)) d[f.dataset.f] = f.type === 'checkbox' ? f.checked : f.value;
                d.interval = Math.max(1, Number(d.interval) || 1);
                d.name = String(d.name || '').trim(); d.outputTag = String(d.outputTag || '').trim();
                return d;
            };
            onAct(el, {
                up: (b) => { const id = idOf(b); const i = list().findIndex(t => t.id === id); if (i > 0) move(id, i - 1); },
                down: (b) => { const id = idOf(b); const l = list(); const i = l.findIndex(t => t.id === id); if (i >= 0 && i < l.length - 1) move(id, i + 1); },
                edit: (b) => { const t = list().find(x => x.id === idOf(b)); if (!t) return; th.editId = t.id; th.draft = { ...t, lead: isLead(t) }; th.dirty = false; show('theater', { keepScroll: true }); },
                add: () => { th.editId = null; th.draft = { name: '', instruction: '', mode: 'auto', interval: 1, card: '', outputTag: '', enabled: true, lead: false, cast: false }; th.dirty = false; show('theater', { keepScroll: true }); },
                dup: async (b) => {
                    const l = list(); const i = l.findIndex(x => x.id === idOf(b)); if (i < 0) return;
                    const { id: _id, ...rest } = l[i];
                    l.splice(i + 1, 0, { ...rest, name: `${rest.name}（副本）` });
                    await guard(() => saveTemplates(l), '已复制');
                    refresh(null, 0);
                },
                del: async (b) => {
                    const t = list().find(x => x.id === idOf(b)); if (!t || !confirm(`删除模板「${t.name}」？`)) return;
                    await guard(() => saveTemplates(list().filter(x => x.id !== t.id)), '已删除');
                    if (th.editId === t.id) { th.editId = null; th.draft = null; }
                    refresh(null, 0);
                },
                cancel: () => { if (th.dirty && !confirm('放弃未保存的修改？')) return; th.editId = null; th.draft = null; th.dirty = false; show('theater', { keepScroll: true }); },
                save: async () => {
                    const d = readDraft();
                    if (!d.name || !String(d.instruction || '').trim()) { toast('warning', '模板需要名称和指令'); return; }
                    const l = list();
                    const i = th.editId ? l.findIndex(x => x.id === th.editId) : -1;
                    if (i >= 0) l[i] = { ...l[i], ...d, id: th.editId }; else l.push(d);
                    const ok = await guard(() => saveTemplates(l).then(() => true), '模板已保存');
                    if (!ok) return;
                    th.editId = null; th.draft = null; th.dirty = false;
                    show('theater', { keepScroll: true });
                },
                export: () => download('agentrp-小剧场模板.json', { type: 'agentrp-theater-templates', version: 1, templates: list() }),
                import: async () => {
                    const f = await pickFile();
                    if (!f) return;
                    await guard(async () => {
                        const j = JSON.parse(await f.text());
                        const incoming = Array.isArray(j) ? j : (j.templates || []);
                        const l = list();
                        let added = 0, updated = 0;
                        for (const t of incoming) {
                            const i = l.findIndex(x => x.id === t.id || x.name === t.name);
                            if (i >= 0) { l[i] = { ...l[i], ...t, id: l[i].id }; updated++; } else { l.push(t); added++; }
                        }
                        await saveTemplates(l);
                        toast('success', `新增 ${added}，更新 ${updated}`);
                    });
                    refresh(null, 0);
                },
            });
        },
    };
}

// ---------------------------------------------------------------- 导演

async function renderDirector() {
    const list = await sdk.api('/directors');
    const s = list.settings || {};
    const sel = list.names.includes(s.director) ? s.director : '';
    const cur = list.items.find(i => i.name === sel);
    const hist = st.dir.history;
    const html = pageHead('小导演', '导演预设使用数据库插件「剧情推进」的格式（例如 Scarlet）') + `
      <div class="arp-card">
        <label class="arp-switch-row"><label class="arp-switch"><input type="checkbox" data-s="enabled"${s.enabled ? ' checked' : ''}><span></span></label><span><b>agent 模式</b><small class="arp-muted">先导演，再按正文预设生成。关闭后正文走原生流程（顶栏的「伴随」模式），拍后照常运行。顶栏可以一键切换三种模式。</small></span></label>
      </div>
      <div class="arp-card">
        <div class="arp-card-head"><b>导演预设</b></div>
        <div class="arp-form">
          <label class="arp-field wide"><span>当前预设</span><select class="arp-input" data-s="director"><option value="">（未选择）</option>${list.items.map(i => `<option value="${E(i.name)}"${i.name === sel ? ' selected' : ''}>${E(i.name)}</option>`).join('')}</select></label>
        </div>
        <div class="arp-meta-line">${cur ? `更新于 ${fmtTime(cur.savedAt)} · 历史 ${Number(cur.versions) || 0} 版` : '先导入一个导演预设（数据库插件「剧情推进」导出的 .json）。'}</div>
        <div class="arp-row-start">
          ${btn('import', '导入 / 更新', { icon: 'fa-file-import', cls: 'ghost', attrs: 'title="同名再导入 = 更新，旧版本自动留档"' })}
          ${sel ? btn('history', hist ? '收起历史' : '历史版本', { icon: 'fa-clock-rotate-left', cls: 'ghost' }) : ''}
          ${sel ? `<a class="arp-btn ghost" href="/api/agentrp/directors/export?name=${encodeURIComponent(sel)}" target="_blank" rel="noopener"><i class="fa-solid fa-file-export"></i><span>导出</span></a>` : ''}
          ${sel ? btn('delete', '删除', { icon: 'fa-trash', cls: 'ghost danger' }) : ''}
        </div>
        ${hist ? `<div class="arp-hist-box">${hist.length ? hist.map(h => `<div class="arp-hist"><div class="arp-hist-head"><b>v${Number(h.version) || 0}</b><span class="arp-muted">${fmtTime(h.savedAt)} · ${((Number(h.size) || 0) / 1024).toFixed(1)} KB</span><span class="arp-grow"></span>${btn('rollback', '回滚到此版', { cls: 'ghost sm', attrs: `data-v="${Number(h.version) || 0}"` })}</div></div>`).join('') : '<div class="arp-muted">还没有历史版本（再导入同名预设时会自动留档）。</div>'}</div>` : ''}
      </div>
      <div class="arp-card">
        <div class="arp-card-head"><b>模型</b></div>
        <div class="arp-form">
          <label class="arp-field"><span>导演模型（连接配置）</span><select class="arp-input" data-s="connectionProfile">${profileOptions(s.connectionProfile)}</select></label>
          <label class="arp-field"><span>最大输出</span><input class="arp-input" type="number" min="256" step="256" data-s="maxTokens" value="${E(s.maxTokens || 8192)}"></label>
        </div>
        <label class="arp-check"><input type="checkbox" data-s="reuseOnSwipe"${s.reuseOnSwipe !== false ? ' checked' : ''}> 重抽正文（swipe）时沿用本轮小导演的结果（不勾 = 每次重新导演）</label>
      </div>
      <div class="arp-note"><i class="fa-solid fa-sliders"></i> 「仅重写正文」「重新导演并重抽」「试挑素材」在右上角「本楼操作」里；楼层按钮里的 🖋 也是「仅重写正文」。</div>`;
    const save = async (patch) => { await guard(() => director.saveSettings(patch), '已保存'); refresh(null, 0); };
    return {
        html,
        bind(el) {
            el.addEventListener('change', e => {
                const k = e.target.dataset.s;
                if (!k) return;
                const v = e.target.type === 'checkbox' ? e.target.checked : k === 'maxTokens' ? Math.max(256, Number(e.target.value) || 8192) : e.target.value;
                if (k === 'director') st.dir.history = null;
                void save({ [k]: v });
            });
            onAct(el, {
                import: async () => {
                    const f = await pickFile();
                    if (!f) return;
                    await guard(async () => {
                        const r = await sdk.api('/directors/import', { method: 'POST', body: { file: await f.text() } });
                        toast('success', r.imported.map(i => `${i.name}${i.updated ? '（已更新，旧版已留档）' : '（新导入）'}`).join('、'));
                        if (!director.getSettings()?.director && r.imported[0]) await director.saveSettings({ director: r.imported[0].name });
                    });
                    st.dir.history = null;
                    refresh(null, 0);
                },
                history: async () => {
                    if (st.dir.history) st.dir.history = null;
                    else st.dir.history = await guard(() => sdk.api('/directors/history?name=' + encodeURIComponent(sel))) || [];
                    refresh(null, 0);
                },
                rollback: async (b) => {
                    if (!confirm(`回滚到 v${b.dataset.v}？（当前版本会留档）`)) return;
                    await guard(() => sdk.api('/directors/rollback', { method: 'POST', body: { name: sel, version: Number(b.dataset.v) } }), `已回滚到 v${b.dataset.v}`);
                    st.dir.history = null;
                    refresh(null, 0);
                },
                delete: async () => {
                    if (!confirm(`删除导演预设「${sel}」？（可在历史版本里找回）`)) return;
                    await guard(() => sdk.api('/directors/delete', { method: 'POST', body: { name: sel } }));
                    await save({ director: '' });
                },
            });
        },
    };
}

// ---------------------------------------------------------------- 提示词

async function renderPrompts() {
    const list = await sdk.api('/studio/prompts');
    const pr = st.pr;
    if (!pr.id || !list.some(p => p.id === pr.id)) { pr.id = list[0]?.id || null; pr.draft = null; pr.dirty = false; }
    const cur = pr.id ? await sdk.api('/studio/prompts/get?id=' + encodeURIComponent(pr.id)) : null;
    if (cur && !pr.dirty) pr.draft = cur.text;
    const items = list.map(p => `
      <button type="button" class="arp-pr-item${p.id === pr.id ? ' active' : ''}" data-act="pick" data-id="${E(p.id)}">
        <span class="arp-pr-title">${E(p.title)}</span>
        <span class="arp-pr-meta">${p.module ? badge(ROLE_LABEL[p.module] || p.module) : ''}${p.custom ? badge('已自定义', 'arp-st-run') : ''}${Number(p.versions) ? `<span class="arp-muted">${Number(p.versions) || 0} 版</span>` : ''}</span>
      </button>`).join('');
    const editor = cur ? `
      <div class="arp-card arp-pr-editor">
        <div class="arp-card-head"><b>${E(cur.title)}</b><code class="arp-muted">${E(cur.id)}.md</code>${cur.custom ? badge('已自定义', 'arp-st-run') : badge('出厂版')}<span class="arp-dirty${pr.dirty ? ' on' : ''}">● 未保存</span><span class="arp-grow"></span>
          ${pr.dirty ? btn('discard', '放弃修改', { cls: 'ghost sm' }) : ''}
          ${cur.custom ? btn('reset', '还原出厂', { icon: 'fa-rotate-left', cls: 'ghost sm' }) : ''}
          ${btn('save', '保存', { icon: 'fa-floppy-disk', cls: 'primary sm', attrs: pr.dirty ? '' : 'disabled' })}</div>
        <div class="arp-hint">每份提示词开头都会自动带上「核心原则」，不用重复写。保存后下一次调用即生效。</div>
        <textarea class="arp-input arp-pr-text" spellcheck="false">${E(pr.draft ?? '')}</textarea>
        ${cur.custom ? details(`pr-factory-${cur.id}`, '<span class="arp-muted">查看出厂版</span>', `<pre class="arp-pre">${E(cur.factory)}</pre>`, 'arp-sub-details') : ''}
        ${details(`pr-hist-${cur.id}`, `<b>历史版本</b> <span class="arp-muted">（${Number(cur.history.length) || 0}）</span>`, cur.history.length ? cur.history.map(h => `<div class="arp-hist"><div class="arp-hist-head"><b>v${Number(h.v) || 0}</b><span class="arp-muted">${fmtTime(h.at)} · ${Number(h.size) || 0} 字</span><span class="arp-grow"></span>${btn('rollback', '回滚到此版', { cls: 'ghost sm', attrs: `data-v="${Number(h.v) || 0}"` })}</div></div>`).join('') : '<div class="arp-muted">还没有历史版本（每次保存 / 还原都会把上一版留档）。</div>')}
      </div>` : empty('fa-file-lines', '没有提示词文件');
    const html = pageHead('提示词') + `
      <div class="arp-pr">
        <div class="arp-pr-list arp-card">${items}</div>
        <div class="arp-col">${editor}</div>
      </div>`;
    return {
        html,
        bind(el) {
            const ta = $('.arp-pr-text', el);
            ta?.addEventListener('input', () => {
                pr.draft = ta.value; pr.dirty = ta.value !== cur.text;
                $('.arp-dirty', el).classList.toggle('on', pr.dirty);
                $('[data-act="save"]', el).disabled = !pr.dirty;
            });
            const after = async (fn, msg) => {
                if (!(await saved(fn, msg))) return; // keep the unsaved draft in the editor
                sdk.invalidatePrompt(pr.id); pr.dirty = false; pr.draft = null; await show('prompts', { keepScroll: true });
            };
            onAct(el, {
                pick: async (b) => {
                    if (b.dataset.id === pr.id) return;
                    if (pr.dirty && !confirm('当前提示词有未保存的修改，放弃并切换？')) return;
                    pr.id = b.dataset.id; pr.dirty = false; pr.draft = null;
                    await show('prompts', { keepScroll: true });
                },
                discard: async () => { pr.dirty = false; pr.draft = null; await show('prompts', { keepScroll: true }); },
                save: () => after(() => sdk.api('/studio/prompts/save', { method: 'POST', body: { id: pr.id, text: pr.draft } }), '提示词已保存'),
                reset: () => { if (confirm('还原为出厂版？（你的版本会留在历史里）')) return after(() => sdk.api('/studio/prompts/reset', { method: 'POST', body: { id: pr.id } }), '已还原出厂'); },
                rollback: (b) => { if (confirm(`回滚到 v${b.dataset.v}？（当前版本会留档）`)) return after(() => sdk.api('/studio/prompts/rollback', { method: 'POST', body: { id: pr.id, v: Number(b.dataset.v) } }), `已回滚到 v${b.dataset.v}`); },
            });
        },
    };
}

// ---------------------------------------------------------------- 格式

async function renderFormat() {
    const ch = currentCard();
    if (!ch.avatar) return { html: pageHead('格式') + empty('fa-id-card', '还没有选择角色卡') };
    const [cached, s] = await Promise.all([sdk.api('/studio/format?card=' + encodeURIComponent(ch.avatar)).catch(() => null), sdk.settings()]);
    const f = st.fmt;
    const ownerSel = (x, i) => `<select class="arp-input arp-input-sm" data-fi="${i}" data-fk="owner">${Object.entries(OWNER).map(([k, l]) => `<option value="${k}"${x.owner === k ? ' selected' : ''}>${E(l)}</option>`).join('')}</select>`;
    const freqSel = (x, i) => x.owner !== 'main' ? '<span class="arp-muted">—</span>' : `<select class="arp-input arp-input-sm" data-fi="${i}" data-fk="freq" title="每轮：缺了就补；有时：这个聊天最近在用才检查；一次性：不检查">${Object.entries(FREQ).map(([k, l]) => `<option value="${k}"${pipeline.formatFreq(x) === k ? ' selected' : ''}>${E(l)}</option>`).join('')}</select>`;
    const rows = (cached?.formats || []).map((x, i) => `<tr><td><code>&lt;${E(x.tag)}&gt;</code></td><td>${E(x.name || '')}</td><td>${ownerSel(x, i)}</td><td>${freqSel(x, i)}</td><td>${x.owner === 'main' ? `<label class="arp-switch" title="正文漏写时自动补"><input type="checkbox" data-fi="${i}" data-fk="fill"${x.fill !== false ? ' checked' : ''}><span></span></label>` : '<span class="arp-muted">—</span>'}</td><td class="arp-muted">${E(x.source || '')}</td><td>${E(x.note || '')}</td></tr>`).join('');
    const html = pageHead('格式', `当前角色卡：${E(ch.name)}`, btn('analyse', f.busy ? '分析中…' : '重新分析', { icon: f.busy ? 'fa-spinner fa-spin' : 'fa-magnifying-glass', cls: 'ghost', attrs: f.busy ? 'disabled' : '' })) + `
      ${!s.modules?.analyst ? '<div class="arp-note warn"><i class="fa-solid fa-circle-info"></i> 格式分析模块已关闭（设置页可开启）。</div>' : ''}
      ${f.error ? `<div class="arp-error"><i class="fa-solid fa-triangle-exclamation"></i> ${E(f.error)}</div>` : ''}
      <div class="arp-card">
        ${cached ? `<div class="arp-meta-line">分析于 ${fmtTime(cached.at || cached.savedAt)}${cached.via === 'prompt' ? '，依据这张卡实际发给正文模型的完整提示词' : ''}。第一次分析后固定，你在这里改的会一直保留；换了预设或开关了世界书条目后可以「重新分析」。</div>
        <div class="arp-hint">由「正文」负责且开了「漏写时补」的格式，按出现频率检查：<b>每轮</b>的缺了就补；<b>有时</b>的只在这个聊天最近用过时才检查；<b>一次性</b>的不检查。由「插件」负责的看插件自己存的结果；「不需要」的不管。</div>` : ''}
        ${rows ? `<div class="arp-table-wrap"><table class="arp-table arp-fmt-table"><thead><tr><th>标签</th><th>名称</th><th>由谁生成</th><th>出现频率</th><th>漏写时补</th><th>来源</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div class="arp-muted arp-pad">还没有分析结果。打开卡时会自动分析，也可以点「重新分析」（会调用模型）。</div>`}
      </div>`;
    return {
        html,
        bind(el) {
            el.querySelectorAll('[data-fi]').forEach(inp => inp.addEventListener('change', async () => {
                const list = (cached?.formats || []).map(x => ({ ...x }));
                const x = list[Number(inp.dataset.fi)];
                if (!x) return;
                if (inp.dataset.fk === 'owner') x.owner = inp.value; else if (inp.dataset.fk === 'freq') x.freq = inp.value; else x.fill = inp.checked;
                const ok = await saved(() => sdk.api('/studio/format', { method: 'POST', body: { card: ch.avatar, analysis: { ...cached, formats: list, edited: true } } }), '已保存');
                if (ok) { window.dispatchEvent(new CustomEvent('agentrp:formats', { detail: { card: ch.avatar } })); await show('format', { keepScroll: true }); }
                else if (inp.dataset.fk === 'owner') inp.value = cached?.formats?.[Number(inp.dataset.fi)]?.owner ?? inp.value; else if (inp.dataset.fk === 'freq') inp.value = pipeline.formatFreq(cached?.formats?.[Number(inp.dataset.fi)]); else inp.checked = !inp.checked;
            }));
            onAct(el, {
                analyse: async () => {
                    if (cached?.edited && !confirm('重新分析会覆盖你在这里做的修改，继续吗？')) return;
                    f.busy = true; f.error = '';
                    await show('format', { keepScroll: true });
                    try {
                        const r = await pipeline.analyseFormats({ force: true });
                        if (!r) f.error = '没有运行：格式分析模块已关闭，或没有选择角色卡。';
                        else toast('success', '格式分析完成');
                    } catch (e) { f.error = `分析失败：${e?.message || e}`; }
                    f.busy = false;
                    if (st.page === 'format') await show('format', { keepScroll: true });
                },
            });
        },
    };
}

// ---------------------------------------------------------------- 设置

async function renderSettings() {
    const s = await sdk.settings(true);
    const ds = director.getSettings() || await director.loadSettings();
    const modRow = (k) => { const [l, d] = MODULE_LABEL[k]; return `
      <label class="arp-switch-row"><label class="arp-switch"><input type="checkbox" data-mod="${k}"${s.modules?.[k] !== false ? ' checked' : ''}><span></span></label><span><b>${E(l)}</b><small class="arp-muted">${E(d)}</small></span></label>`; };
    const mods = MODULE_GROUPS.map(([g, ks]) => `<div class="arp-set-sub">${E(g)}</div>${ks.map(modRow).join('')}`).join('');
    // 小导演 and 小剧场 keep their own connection on their own pages; showing the (unused) roles.* value here
    // would claim a model that never runs.
    const ths = theater.getTheaterSettings() || {};
    const roles = Object.keys(ROLE_LABEL).map(r => {
        const isDir = r === 'director', isTh = r === 'theater';
        const own = isDir ? ds : isTh ? ths : null;
        const prof = own ? own.connectionProfile : s.roles?.[r]?.profile;
        const max = Number(own ? own.maxTokens : s.roles?.[r]?.maxTokens) || 8192;
        const tmo = clampInt(s.roles?.[r]?.timeoutSec, 30, 900, 180);
        const note = isDir ? '<div class="arp-muted arp-small">在「小导演」页改</div>' : isTh ? '<div class="arp-muted arp-small">在「小剧场」页改</div>' : '';
        return `<tr><td><b>${E(ROLE_LABEL[r])}</b>${note}</td>
          <td><select class="arp-input" data-role="${r}" data-rk="profile">${profileOptions(prof)}</select></td>
          <td><input class="arp-input arp-num" type="number" min="256" max="65536" step="256" data-role="${r}" data-rk="maxTokens" value="${max}"></td>
          <td><input class="arp-input arp-num" type="number" min="30" max="900" step="10" data-role="${r}" data-rk="timeoutSec" value="${tmo}"></td></tr>`;
    }).join('');
    const sw = (attr, on, title, desc) => `<label class="arp-switch-row"><label class="arp-switch"><input type="checkbox" ${attr}${on ? ' checked' : ''}><span></span></label><span><b>${title}</b><small class="arp-muted">${desc}</small></span></label>`;
    const html = pageHead('设置', '所有聊天共用') + `
      <div class="arp-card arp-set-master">
        ${sw('data-top="enabled"', s.enabled, '启用 AgentRP', '关掉就等于顶栏的「关闭」模式：所有环节都不运行，酒馆和原来完全一样。想只关掉小导演、保留其他环节，用顶栏的「伴随」模式。')}
      </div>
      <div class="arp-grid-2">
        <div class="arp-col">
          <div class="arp-card"><div class="arp-card-head"><b>各环节开关</b></div>${mods}</div>
        </div>
        <div class="arp-col">
          <div class="arp-card">
            <div class="arp-card-head"><b>节奏</b></div>
            <div class="arp-form">
              <label class="arp-field wide"><span>大导演怎么改大纲</span><select class="arp-input" data-top="grandMode">${GRAND_MODES.map(([v, l, d]) => `<option value="${v}"${s.grandMode === v ? ' selected' : ''}>${l}：${d}</option>`).join('')}</select></label>
              <label class="arp-field"><span>大导演每几楼复盘一次</span><input class="arp-input" type="number" min="1" max="20" data-top="grandEvery" value="${clampInt(s.grandEvery, 1, 20, 3)}"></label>
              <label class="arp-field"><span>每轮给小导演几份素材</span><input class="arp-input" type="number" min="1" max="8" data-top="curatorCount" value="${clampInt(s.curatorCount, 1, 8, 4)}"></label>
              <label class="arp-field wide"><span>素材预筛数量 <small class="arp-muted">先按关键词筛出这么多，再交给模型挑</small></span><input class="arp-input" type="number" min="10" max="120" data-top="curatorPrefilter" value="${clampInt(s.curatorPrefilter, 10, 120, 40)}"></label>
            </div>
          </div>
          <div class="arp-card">
            <div class="arp-card-head"><b>自动处理</b></div>
            ${sw('data-top="autoReroll"', s.autoReroll !== false, '正文坏了自动重抽一次', '最新一楼被输出上限截断、或思考内容露在正文里时，自动新开一个 swipe 重抽（每楼最多一次，原来那版保留）')}
            ${sw('data-top="companionInject"', s.companionInject !== false, '伴随模式：把镜头外的情况告诉正文', '伴随模式下正文走原生流程；开着时会附上一段简短的生态与世界摘要，让正文能接上镜头外的变化')}
          </div>
        </div>
      </div>
      <div class="arp-card">
        <div class="arp-card-head"><b>每个岗位用哪个模型</b><span class="arp-muted">空 = 跟随当前主连接</span></div>
        <div class="arp-table-wrap"><table class="arp-table arp-roles"><thead><tr><th>岗位</th><th>连接配置</th><th>最大输出</th><th>超时（秒）</th></tr></thead><tbody>${roles}</tbody></table></div>
        <div class="arp-hint">「跟随当前主连接」= 用聊天顶上选的那个连接，换连接时这几个岗位会跟着换。超时：单次调用超过这个秒数就放弃并记一条失败（30～900，默认 180）。</div>
      </div>
      <div class="arp-card">
        <div class="arp-card-head"><b>聊天界面上的小部件</b><span class="arp-muted">只影响这台设备上的这个浏览器</span></div>
        ${sw(`data-ui="${UI_KEYS.float}"`, uiEnabled(UI_KEYS.float), '悬浮球', '可拖动的小圆球：显示后台进度，点开能看步骤、重试失败、快捷操作')}
        ${sw(`data-ui="${UI_KEYS.strip}"`, uiEnabled(UI_KEYS.strip), '底部进度条', '输入框上方的细条：正文写完后各环节的实时进度，空闲时自动隐藏')}
        ${sw('data-pins', pinsEnabled(), '底部生态面板', '输入框上方的面板：镜头外的人在哪、在做什么，正在发生的事，世界局势')}
      </div>`;
    return {
        html,
        bind(el) {
            const RANGE = { curatorCount: [1, 8, 4], curatorPrefilter: [10, 120, 40], grandEvery: [1, 20, 3] };
            // On failure re-render so the controls show what is actually stored.
            const commit = async (fn) => { if (!(await saved(fn, '已保存'))) refresh(null, 0); };
            el.addEventListener('change', async (e) => {
                const t = e.target;
                if (t.dataset.ui) { setUiEnabled(t.dataset.ui, t.checked); toast('success', '已保存'); return; }
                if (t.hasAttribute('data-pins')) { setPinsEnabled(t.checked); toast('success', '已保存'); return; }
                if (t.dataset.mod) return commit(() => sdk.saveSettings({ modules: { [t.dataset.mod]: t.checked } }));
                if (t.dataset.top) {
                    const k = t.dataset.top;
                    let v;
                    if (t.type === 'checkbox') v = t.checked;
                    else if (k === 'grandMode') v = t.value;
                    else if (RANGE[k]) { v = clampInt(t.value, ...RANGE[k]); t.value = String(v); }
                    else return;
                    return commit(() => sdk.saveSettings({ [k]: v }));
                }
                if (t.dataset.role) {
                    const r = t.dataset.role, rk = t.dataset.rk;
                    let v = t.value;
                    if (rk === 'maxTokens') { v = clampInt(t.value, 256, 65536, 8192); t.value = String(v); }
                    if (rk === 'timeoutSec') { v = clampInt(t.value, 30, 900, 180); t.value = String(v); }
                    if (r === 'director' && rk !== 'timeoutSec') return commit(() => director.saveSettings(rk === 'profile' ? { connectionProfile: v } : { maxTokens: v }));
                    if (r === 'theater' && rk !== 'timeoutSec') return commit(() => theater.saveTheaterSettings(rk === 'profile' ? { connectionProfile: v } : { maxTokens: v }));
                    return commit(() => sdk.saveSettings({ roles: { [r]: { [rk]: v } } }));
                }
            });
        },
    };
}

// ---------------------------------------------------------------- 本楼操作（右侧栏，所有页面共用）

const SIDE_CONFIRM = {
    redirect: '重新导演最新一楼并重新生成正文？\n会调用模型，当前这一楼的正文会被新生成的替换。',
    reroll: '仅重写正文？\n沿用本轮小导演的安排，只重新生成正文（新开一个 swipe，原来那版保留，可以左右切换），之后补格式、小剧场、世界、生态照常重跑。',
    'theater-all': '重新生成本楼全部小剧场？\n会调用模型，并覆盖本楼现有的小剧场内容。',
    'format-fill': '让模型补上 / 重写本楼所有有问题的格式？\n会调用模型，并改写本楼正文里的这些格式。',
    world: '重跑本楼的世界推演，并接着重跑生态？\n会调用模型，覆盖本楼的世界与生态记录。',
    cardprep: '重新准备本卡（世界画像、卡生态池、格式分析）？\n会调用模型，在后台运行。',
};
const COSTLY = new Set(['format-fill', 'reroll', 'theater-all', 'world', 'ecology', 'grand', 'curate', 'redirect', 'cardprep']);
const CLOSE_FIRST = new Set(['image', 'redirect', 'reroll']); // need the chat visible
// The 格式 card owns these two; keep them out of the generic action list.
const FORMAT_ACTIONS = new Set(['format-check', 'format-fill']);
const SIDE_GROUP_ORDER = ['重写正文', '正文之后的环节', '试一试', '角色卡', '其他插件'];
const ST_TEXT = { ok: '正常', fail: '失败', warn: '需要注意', skip: '跳过', run: '运行中', none: '还没有运行' };
const OWNER_GROUPS = [['main', '正文'], ['theater', '小剧场'], ['plugin', '插件']];
const narrowMQ = typeof matchMedia === 'function' ? matchMedia('(max-width: 1100px)') : { matches: false };
const hm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });

function aiFloors() {
    const out = [];
    (ctx()?.chat || []).forEach((m, i) => { if (m && !m.is_user && !m.is_system) out.push(i); });
    return out;
}
function sideFloor() {
    const f = st.side.floor, m = ctx()?.chat?.[f];
    if (f != null && m && !m.is_user && !m.is_system) return f;
    st.side.floor = null;
    return actions.lastAiFloor();
}

function applySide() {
    if (!st.root) return;
    if (!narrowMQ.matches) st.side.drawer = false;
    st.root.classList.toggle('side-collapsed', !st.side.open);
    st.root.classList.toggle('side-drawer', st.side.drawer);
    $('.arp-side-toggle', st.root)?.setAttribute('aria-pressed', String(narrowMQ.matches ? st.side.drawer : st.side.open));
}
function toggleSide(force) {
    if (narrowMQ.matches) st.side.drawer = force ?? !st.side.drawer;
    else { st.side.open = force ?? !st.side.open; localStorage.setItem('agentrp.side', st.side.open ? '1' : '0'); }
    applySide();
    if (st.side.open || st.side.drawer) renderSide();
}
function refreshSide(delay = 120, { stale = false } = {}) {
    if (stale) st.side.rep.stale = true;
    if (!st.open) return;
    clearTimeout(st.side.timer);
    st.side.timer = setTimeout(renderSide, delay);
}

// ---------- format report (code-only, cheap): loaded per floor, refreshed on events

const repKey = (id) => `${currentChatId()}|${id}`;
function ensureReport(id) {
    const r = st.side.rep;
    const key = repKey(id);
    if (r.key === key && !r.stale) return;
    if (r.loading === key) { r.again = r.stale; return; }
    if (r.key !== key) { r.data = null; r.error = ''; r.key = key; }
    r.stale = false; r.loading = key; r.again = false;
    void (async () => {
        try {
            const card = currentCard().avatar;
            const [data, list] = await Promise.all([
                pipeline.formatReport(id),
                card ? sdk.api('/studio/format?card=' + encodeURIComponent(card)).catch(() => null) : null,
            ]);
            if (r.key !== key) return;
            r.data = data; r.error = '';
            r.listed = new Set((list?.formats || []).map(f => f.tag));
        } catch (e) {
            if (r.key !== key) return;
            console.warn(LOG, 'formatReport', e);
            r.error = e?.message || String(e);
        } finally {
            if (r.loading === key) r.loading = '';
            if (r.again) r.stale = true;
            if (r.key === key) renderSide();
        }
    })();
}

const PROBLEM = new Set(['missing', 'unclosed', 'empty', 'duplicate']);
/** ok | warn | fail | off (main format the formatter is told to leave alone) */
function entryLevel(e) {
    if (e.owner === 'main' && !e.fill) return 'off';
    return e.status === 'ok' ? 'ok' : e.status === 'drift' || e.status === 'pending' || e.status === 'unchanged' ? 'warn' : 'fail';
}

function healthBanner(rep, id) {
    if (!rep?.health || rep.health.ok) return '';
    const latest = id === actions.lastAiFloor();
    const running = actions.isRunning('reroll', id);
    return `<div class="arp-health" role="alert">
        <div class="arp-health-head"><i class="fa-solid fa-triangle-exclamation"></i><b>这一楼正文有问题</b></div>
        <ul class="arp-health-list">${rep.health.problems.map(p => `<li>${E(p.text)}</li>`).join('')}</ul>
        <div class="arp-health-foot">
          <span class="arp-health-hint">${latest ? '这种楼层不该补格式，重抽一次通常就好。' : '只能重抽最新一楼；更早的楼层请手动处理。'}</span>
          <button type="button" class="arp-btn sm arp-health-btn" data-sact="run" data-aid="reroll"${latest && !running ? '' : ' disabled'} title="${latest ? '沿用本轮小导演，只重写正文（新开一个 swipe）' : '只能重写最新一楼'}">${running ? '<i class="fa-solid fa-spinner fa-spin"></i>' : '<i class="fa-solid fa-pen-nib"></i>'}<span>${running ? '重写中' : '仅重写正文'}</span></button>
        </div>
      </div>`;
}

function fmtRow(e, id) {
    const lvl = entryLevel(e);
    const fix = actions.customStatus('fix:' + e.tag, id);
    const busy = fix?.status === 'run';
    const label = actions.STATUS_LABEL[e.status] || e.status;
    const name = e.name || e.tag;
    const canFix = e.owner === 'main' || e.owner === 'theater';
    const tip = `${name} <${e.tag}>：${label}${lvl === 'off' ? '（不自动补）' : ''}${e.note ? `\n${e.note}` : ''}`;
    const sub = e.owner === 'plugin' ? '<div class="arp-frow-sub">由插件生成</div>'
        : e.detail && e.status !== 'ok' ? `<div class="arp-frow-sub" title="${E(e.detail)}">${E(e.detail)}</div>` : '';
    const out = !busy && fix && fix.status !== 'run' && fix.detail
        ? `<div class="arp-frow-out st-${fix.status === 'ok' ? 'ok' : 'fail'}"><i class="fa-solid ${fix.status === 'ok' ? 'fa-check' : 'fa-xmark'}"></i><span>${E(fix.detail)}</span></div>` : '';
    const btns = e.owner === 'plugin' ? '' : `<div class="arp-frow-btns">
        ${canFix ? `<button type="button" class="arp-fbtn" data-sact="ffix" data-tag="${E(e.tag)}"${busy ? ' disabled' : ''} title="${e.owner === 'theater' ? '重新生成这个小剧场' : '让模型只重写这一项'}（会调用模型）" aria-label="修补 ${E(name)}">${busy ? '<i class="fa-solid fa-spinner fa-spin"></i>' : '<i class="fa-solid fa-wrench"></i>'}<span>修补</span></button>` : ''}
        ${e.owner === 'main' ? `<button type="button" class="arp-fbtn tog${e.fill ? ' on' : ''}" data-sact="ffill1" data-tag="${E(e.tag)}" aria-pressed="${e.fill}" title="${e.fill ? '正文漏写时自动补（点击关闭）' : '不自动补（点击开启）'}">自动补</button>` : ''}
      </div>`;
    return `<div class="arp-frow lv-${lvl}${busy ? ' busy' : ''}${e.owner === 'plugin' ? ' plugin' : ''}" title="${E(tip)}">
        <span class="arp-fdot" aria-hidden="true"></span>
        <div class="arp-frow-main">
          <div class="arp-frow-name"><span class="arp-frow-label">${E(name)}</span></div>
          <code class="arp-frow-tag">&lt;${E(e.tag)}&gt;</code>
        </div>
        <span class="arp-frow-st">${busy ? '修补中…' : E(lvl === 'off' && e.status !== 'ok' ? `${label} · 不补` : label)}</span>
        ${btns}
        ${sub}${out}
      </div>`;
}

function formatCard(id) {
    const r = st.side.rep;
    const rep = r.data;
    const checking = actions.isRunning('format-check', id) || (!!r.loading && !rep);
    const filling = actions.isRunning('format-fill', id);
    const entries = rep?.entries || [];
    const bad = entries.filter(e => { const l = entryLevel(e); return (l === 'fail' || l === 'warn') && e.status !== 'pending'; });
    const nFail = bad.filter(e => entryLevel(e) === 'fail').length;
    const pill = !rep ? '' : !entries.length ? '<span class="arp-pill">没有清单</span>'
        : `<span class="arp-pill st-${nFail ? 'fail' : bad.length ? 'warn' : 'ok'}" title="${bad.length ? E(bad.map(e => `<${e.tag}> ${actions.STATUS_LABEL[e.status]}`).join('、')) : '全部正常'}">${entries.length} 项 · ${bad.length ? `${bad.length} 个问题` : '全部正常'}</span>`;
    const fill = actions.floorStatus(id)['format-fill'];
    const fillRes = st.side.results.get(`format-fill:${id}`);
    const fillLine = filling ? '<div class="arp-fcard-out st-run"><i class="fa-solid fa-spinner fa-spin"></i><span>正在修补全部有问题的格式…</span></div>'
        : fillRes && (!fill?.at || fillRes.at >= fill.at) ? `<div class="arp-fcard-out st-${fillRes.ok ? 'ok' : 'fail'}"><i class="fa-solid ${fillRes.ok ? 'fa-check' : 'fa-xmark'}"></i><span>${E(fillRes.ok ? (fillRes.summary || '完成') : fillRes.error)}</span></div>`
            : fill?.status === 'fail' && fill.detail ? `<div class="arp-fcard-out st-fail"><i class="fa-solid fa-xmark"></i><span>自动补格式失败：${E(fill.detail)}</span></div>` : '';
    let body;
    if (r.error && !rep) body = `<div class="arp-fcard-empty st-fail">读取失败：${E(r.error)}</div>`;
    else if (!rep) body = '<div class="arp-fcard-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在检查…</div>';
    else if (!entries.length) body = '<div class="arp-fcard-empty">这张卡还没有格式清单。到「格式」页分析一次，或「本卡」里重新准备。</div>';
    else body = OWNER_GROUPS.map(([o, label]) => {
        const list = entries.filter(e => e.owner === o);
        if (!list.length) return '';
        const n = list.filter(e => { const l = entryLevel(e); return l === 'fail' || l === 'warn'; }).length;
        return `<div class="arp-fgroup"><div class="arp-fgroup-title"><span>${label}</span><span class="arp-fgroup-n${n ? ' bad' : ''}">${n ? `${n} 个问题 · ` : ''}${list.length} 项</span></div>${list.map(e => fmtRow(e, id)).join('')}</div>`;
    }).join('');
    return `<section class="arp-fcard" aria-label="格式">
        <div class="arp-fcard-head">
          <b>格式</b>${pill}<span class="arp-grow"></span>
          <button type="button" class="arp-icon-btn sm" data-sact="fcheck"${checking ? ' disabled' : ''} title="重新检查（只用代码，不调用模型）" aria-label="检查格式">${checking ? '<i class="fa-solid fa-spinner fa-spin"></i>' : '<i class="fa-solid fa-arrows-rotate"></i>'}</button>
          <button type="button" class="arp-btn xs" data-sact="run" data-aid="format-fill"${filling || !entries.length ? ' disabled' : ''} title="让模型补上缺失的、重写有问题的格式（会调用模型）"><i class="fa-solid fa-wand-magic-sparkles"></i><span>全部修补</span></button>
        </div>
        ${fillLine}
        <div class="arp-fcard-body">${body}</div>
      </section>`;
}

function actRow(a, id, fs) {
    const running = actions.isRunning(a.id, id);
    const s = running ? { status: 'run', detail: '运行中…' } : fs[a.id];
    const status = s?.status || 'none';
    const res = st.side.results.get(`${a.id}:${id}`);
    const fresh = !running && res && (!s?.at || res.at >= s.at);
    let extra = '';
    if (fresh) {
        const lvl = !res.ok ? 'fail' : (res.level || 'ok');
        extra = `<div class="arp-act-out st-${lvl}">${E(res.ok ? (res.summary || '完成') : res.error)}</div>`;
    } else if (s && (status === 'fail' || status === 'warn') && s.detail) {
        extra = `<div class="arp-act-out st-${status}">${E(s.detail)}</div>`;
    }
    const tip = `${ST_TEXT[status] || status}${s?.detail && status !== 'run' ? '：' + s.detail : ''}`;
    return `<div class="arp-act st-${status}" data-aid="${E(a.id)}">
        <span class="arp-sdot st-${status}" title="${E(tip)}"></span>
        <div class="arp-act-main">
          <div class="arp-act-label"><span>${E(a.label)}</span>${COSTLY.has(a.id) ? '<i class="fa-solid fa-bolt arp-cost" title="会调用模型"></i>' : ''}${s?.at && status !== 'run' ? `<span class="arp-act-time">${E(hm(s.at))}</span>` : ''}</div>
          <div class="arp-act-desc">${E(a.desc)}</div>
          ${extra}
        </div>
        <button type="button" class="arp-run" data-sact="run" data-aid="${E(a.id)}"${running ? ' disabled' : ''} title="${running ? '运行中' : '运行：' + E(a.label)}" aria-label="${running ? '运行中' : '运行' + E(a.label)}">${running ? '<i class="fa-solid fa-spinner fa-spin"></i>' : '<i class="fa-solid fa-play"></i>'}</button>
      </div>`;
}

function renderSide() {
    if (!st.root) return;
    const box = $('.arp-side-body', st.root);
    const chatOpen = !!currentChatId();
    const id = chatOpen ? sideFloor() : -1;
    let html, failN = 0;
    if (!chatOpen) html = empty('fa-comments', '还没有打开聊天', '打开聊天后，可以在这里对任意 AI 楼层手动重跑各个环节。');
    else if (id < 0) html = empty('fa-message', '还没有 AI 楼层', '正文落楼后，这里会列出可以对它执行的操作。');
    else {
        ensureReport(id);
        const rep = st.side.rep.key === repKey(id) ? st.side.rep.data : null;
        const floors = aiFloors();
        const pos = floors.indexOf(id);
        const latest = pos === floors.length - 1;
        const preview = sdk.narrativeOf(ctx().chat[id]?.mes).replace(/\s+/g, ' ').trim().slice(0, 120);
        const fs = actions.floorStatus(id);
        failN = Object.entries(fs).filter(([k, x]) => k !== 'format-check' && x?.status === 'fail').length
            + (rep?.health && !rep.health.ok ? 1 : 0)
            + (rep?.entries || []).filter(e => entryLevel(e) === 'fail').length;
        const groups = new Map(SIDE_GROUP_ORDER.map(g => [g, []]));
        for (const a of actions.ACTIONS) {
            if (FORMAT_ACTIONS.has(a.id)) continue;
            if (!groups.has(a.group)) groups.set(a.group, []);
            groups.get(a.group).push(a);
        }
        html = `
          ${healthBanner(rep, id)}
          <div class="arp-floor">
            <button type="button" class="arp-icon-btn" data-sact="prev"${pos > 0 ? '' : ' disabled'} title="上一个 AI 楼层" aria-label="上一个 AI 楼层"><i class="fa-solid fa-chevron-left"></i></button>
            <div class="arp-floor-main">
              <div class="arp-floor-no"><b>第 ${Number(id) || 0} 楼</b>${latest ? '<span class="arp-pill st-accent">最新</span>' : '<button type="button" class="arp-link" data-sact="latest">回到最新</button>'}${failN ? `<span class="arp-pill st-fail">${failN} 项待处理</span>` : ''}</div>
              <div class="arp-floor-preview" title="${E(preview)}">${E(preview || '（这一楼没有正文）')}</div>
            </div>
            <button type="button" class="arp-icon-btn" data-sact="next"${!latest && pos >= 0 ? '' : ' disabled'} title="下一个 AI 楼层" aria-label="下一个 AI 楼层"><i class="fa-solid fa-chevron-right"></i></button>
          </div>
          ${formatCard(id)}
          ${[...groups].filter(([, list]) => list.length).map(([g, list]) => `<div class="arp-sgroup"><div class="arp-sgroup-title">${E(g)}</div>${list.map(a => actRow(a, id, fs)).join('')}</div>`).join('')}
          <div class="arp-side-foot"><i class="fa-solid fa-bolt"></i> 带闪电的会调用模型 · 结果记在「本轮进度」和「运行日志」</div>`;
    }
    const sc = box.scrollTop;
    box.innerHTML = html;
    box.scrollTop = sc;
    $('.arp-side-toggle', st.root)?.classList.toggle('has-fail', failN > 0);
}

async function sideRun(aid) {
    const a = actions.ACTIONS.find(x => x.id === aid);
    const id = sideFloor();
    if (!a || id < 0 || actions.isRunning(aid, id)) return;
    if (SIDE_CONFIRM[aid] && !confirm(`第 ${id} 楼：${SIDE_CONFIRM[aid]}`)) return;
    if (CLOSE_FIRST.has(aid)) closeStudio();
    const p = actions.runAction(aid, id);
    renderSide();
    const r = await p;
    st.side.results.set(`${aid}:${id}`, { ...r, at: Date.now() });
    if (aid === 'format-check' && r.ok && r.report && st.side.rep.key === repKey(id)) { st.side.rep.data = r.report; st.side.rep.stale = false; }
    else st.side.rep.stale = true;
    const kind = !r.ok || r.level === 'fail' ? 'error' : r.level === 'warn' ? 'warning' : 'success';
    if (aid !== 'format-check' || !r.ok) toast(kind, `${a.label}：${r.ok ? (r.summary || '完成') : r.error}`);
    renderSide();
}

async function fixEntry(id, tag) {
    const e = st.side.rep.data?.entries?.find(x => x.tag === tag);
    if (!e || actions.customStatus('fix:' + tag, id)?.status === 'run') return;
    const what = e.owner === 'theater' ? `重新生成小剧场「${e.template?.name || e.name || tag}」` : `让模型只重写 <${tag}>${e.name ? `（${e.name}）` : ''}`;
    if (!confirm(`第 ${id} 楼：${what}？\n会调用模型，并替换本楼正文里的这一段。`)) return;
    const p = actions.fixFormatEntry(id, tag);
    renderSide();
    const r = await p;
    toast(r.ok ? 'success' : 'error', `修补 <${tag}>：${r.ok ? (r.summary || '完成') : r.error}`);
    st.side.rep.stale = true;
    renderSide();
}

async function setFlag(tag, key) {
    const e = st.side.rep.data?.entries?.find(x => x.tag === tag);
    if (!e) return;
    const v = !e[key];
    e[key] = v; // optimistic
    renderSide();
    try {
        await pipeline.setFormatFlag(tag, { [key]: v });
        if (key === 'pin') window.dispatchEvent(new CustomEvent('agentrp:pins'));
        toast('success', key === 'pin' ? (v ? `已固定 <${tag}> 到输入框上方` : `已取消固定 <${tag}>`) : (v ? `<${tag}> 漏写时会自动补` : `<${tag}> 不再自动补`));
    } catch (err) {
        e[key] = !v;
        toast('error', err?.message || String(err));
    }
    st.side.rep.stale = true;
    renderSide();
}

function bindSide(aside) {
    aside.addEventListener('click', (e) => {
        const t = e.target.closest?.('[data-sact]');
        if (!t || t.disabled) return;
        const floors = aiFloors();
        const cur = sideFloor();
        switch (t.dataset.sact) {
            case 'prev': { const p = floors.filter(i => i < cur).pop(); if (p != null) { st.side.floor = p; renderSide(); } break; }
            case 'next': { const n = floors.find(i => i > cur); if (n != null) { st.side.floor = n === floors[floors.length - 1] ? null : n; renderSide(); } break; }
            case 'latest': st.side.floor = null; renderSide(); break;
            case 'run': void sideRun(t.dataset.aid); break;
            case 'fcheck': void sideRun('format-check'); break;
            case 'ffix': void fixEntry(cur, t.dataset.tag); break;
            case 'ffill1': void setFlag(t.dataset.tag, 'fill'); break;
        }
    });
    narrowMQ.addEventListener?.('change', applySide);
}


// ---------------------------------------------------------------- 日志

const LOG_LV = { info: ['信息', 'st-ok'], warn: ['警告', 'st-warn'], error: ['错误', 'st-fail'] };
const LOG_SRC = { step: '流水线', model: '模型调用', gen: '正文生成', toast: '提示弹窗', console: '控制台' };
const LOG_ROLE = { ...ROLE_LABEL, director: '小导演', theater: '小剧场' };
if (!st.log) st.log = { lv: '', src: '', q: '', limit: 300 };
function logLine(e) {
    const d = new Date(e.t);
    const time = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${d.toLocaleTimeString('zh-CN', { hour12: false })}`;
    const bits = [];
    if (e.floor != null) bits.push(`第 ${e.floor} 楼`);
    if (e.role) bits.push(LOG_ROLE[e.role] || e.role);
    if (e.profile) bits.push(e.profile);
    if (e.ms != null) bits.push(e.ms >= 1000 ? `${(e.ms / 1000).toFixed(1)} s` : `${e.ms} ms`);
    if (e.promptChars) bits.push(`提示 ${e.promptChars} 字`);
    if (e.replyChars != null && e.src === 'model') bits.push(`回复 ${e.replyChars} 字`);
    if (e.chars) bits.push(`${e.chars} 字`);
    if (e.finish) bits.push(`结束：${e.finish}`);
    if (e.model) bits.push(e.model);
    const [lvText, lvCls] = LOG_LV[e.lv] || [e.lv, ''];
    return `<div class="arp-log-row lv-${E(e.lv)}">
      <span class="arp-log-time">${E(time)}</span>
      <span class="arp-pill ${lvCls}">${E(lvText)}</span>
      <span class="arp-pill">${E(LOG_SRC[e.src] || e.src)}</span>
      <span class="arp-log-main"><b>${E(e.msg)}</b>${bits.length ? `<span class="arp-muted"> · ${E(bits.join(' · '))}</span>` : ''}${e.detail ? `<div class="arp-log-detail">${E(e.detail)}</div>` : ''}${e.char || e.chat ? `<div class="arp-log-where arp-muted">${E([e.char, e.chat].filter(Boolean).join(' / '))}</div>` : ''}</span>
    </div>`;
}
function logText(list) {
    return list.map(e => {
        const extra = ['floor', 'role', 'profile', 'ms', 'promptChars', 'replyChars', 'chars', 'finish', 'model'].filter(k => e[k] != null).map(k => `${k}=${e[k]}`).join(' ');
        return `${new Date(e.t).toLocaleString('zh-CN', { hour12: false })} [${e.lv}] [${e.src}] ${e.msg}${extra ? ` (${extra})` : ''}${e.detail ? `\n    ${String(e.detail).replace(/\n/g, '\n    ')}` : ''}${e.chat ? `\n    @ ${e.char || ''} / ${e.chat}` : ''}`;
    }).join('\n');
}
async function renderLog() {
    const f = st.log;
    const all = await logs.getLog();
    const q = f.q.trim().toLowerCase();
    const list = all.filter(e => (!f.lv || (f.lv === 'problem' ? e.lv !== 'info' : e.lv === f.lv)) && (!f.src || e.src === f.src)
        && (!q || JSON.stringify(e).toLowerCase().includes(q))).reverse();
    const nErr = all.filter(e => e.lv === 'error').length, nWarn = all.filter(e => e.lv === 'warn').length;
    const opt = (v, l, cur) => `<option value="${v}"${cur === v ? ' selected' : ''}>${E(l)}</option>`;
    const html = pageHead('日志', `只保留最近 ${logs.MAX_DAYS} 天、最多 ${logs.MAX_ENTRIES} 条，更早的自动删除；所有设备共享同一份。`,
        btn('copy', '复制', { icon: 'fa-copy' }) + btn('export', '导出', { icon: 'fa-download' }) + btn('clear', '清空', { icon: 'fa-trash', cls: 'danger' })) + `
      <div class="arp-card">
        <div class="arp-log-bar">
          <select class="arp-input arp-input-sm" data-lf="lv">${opt('', '全部级别', f.lv)}${opt('problem', '只看警告和错误', f.lv)}${opt('error', '只看错误', f.lv)}${opt('warn', '只看警告', f.lv)}${opt('info', '只看信息', f.lv)}</select>
          <select class="arp-input arp-input-sm" data-lf="src">${opt('', '全部来源', f.src)}${Object.entries(LOG_SRC).map(([k, l]) => opt(k, l, f.src)).join('')}</select>
          <input class="arp-input arp-input-sm arp-log-q" data-lf="q" placeholder="搜索（步骤、错误原因、聊天名…）" value="${E(f.q)}">
          <span class="arp-grow"></span>
          <span class="arp-muted">共 ${all.length} 条${nErr ? ` · <b class="arp-c-bad">${nErr} 错误</b>` : ''}${nWarn ? ` · ${nWarn} 警告` : ''}${list.length !== all.length ? ` · 筛出 ${list.length}` : ''}</span>
        </div>
        <div class="arp-log-list">${list.length ? list.slice(0, f.limit).map(logLine).join('') : '<div class="arp-muted arp-log-empty">没有记录。</div>'}</div>
        ${list.length > f.limit ? `<div class="arp-log-more">${btn('more', `再显示 ${Math.min(300, list.length - f.limit)} 条（还有 ${list.length - f.limit} 条）`)}</div>` : ''}
      </div>`;
    return {
        html,
        bind(el) {
            el.addEventListener('change', (e) => { const k = e.target.dataset.lf; if (k && k !== 'q') { f[k] = e.target.value; f.limit = 300; void show('log'); } });
            let qt = null;
            el.addEventListener('input', (e) => { if (e.target.dataset.lf !== 'q') return; clearTimeout(qt); qt = setTimeout(() => { f.q = e.target.value; f.limit = 300; void show('log', { keepScroll: true }).then(() => { const i = $('[data-lf="q"]', st.root); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }); }, 300); });
            onAct(el, {
                more: () => { f.limit += 300; void show('log', { keepScroll: true }); },
                copy: async () => { await guard(() => navigator.clipboard.writeText(logText(list.slice().reverse())), `已复制 ${list.length} 条`); },
                export: () => { const blob = new Blob([logText(all)], { type: 'text/plain' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `agentrp-log-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.txt`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); },
                clear: async () => { if (!confirm('清空全部日志？')) return; await guard(() => logs.clearLog(), '日志已清空'); void show('log'); },
            });
        },
    };
}

const RENDER = { round: renderRound, outline: renderOutline, world: renderWorld, ecology: renderEcology, material: renderMaterial, theater: renderTheater, director: renderDirector, prompts: renderPrompts, format: renderFormat, log: renderLog, settings: renderSettings };

// ---------------------------------------------------------------- init

function addTopButton() {
    if (document.getElementById('agentrp-studio-button')) return;
    const holder = document.getElementById('top-settings-holder');
    if (!holder) return;
    const el = document.createElement('div');
    el.id = 'agentrp-studio-button';
    el.className = 'drawer';
    el.innerHTML = '<div class="drawer-header arp-top-toggle"><div class="drawer-icon fa-solid fa-clapperboard fa-fw closedIcon" title="AgentRP 工作室" role="button" tabindex="0" aria-label="AgentRP 工作室"></div></div>';
    const anchor = document.getElementById('extensions-settings-button');
    if (anchor?.parentElement === holder) holder.insertBefore(el, anchor); else holder.appendChild(el);
    const open = (e) => { e.preventDefault(); e.stopPropagation(); void openStudio(); };
    el.addEventListener('click', open);
    el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') open(e); });
}

let inited = false;
export function initStudio() {
    if (inited) return;
    inited = true;
    addTopButton();
    const status = slot('top');
    if (status) {
        status.classList.add('arp-clickable');
        status.title = '打开 AgentRP 工作室';
        status.addEventListener('click', () => void openStudio('round'));
    }
    const c = ctx();
    c?.eventSource?.on?.(c.eventTypes.CHAT_CHANGED, () => {
        st.outline.chat = null;
        st.side.floor = null; st.side.results.clear(); st.side.rep.key = ''; st.side.rep.data = null;
        if (st.open) { updateHeader(); refresh(CARD_PAGES, 50); refreshSide(60); }
    });
    for (const k of ['MESSAGE_RECEIVED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED']) {
        if (c?.eventTypes?.[k]) c.eventSource.on(c.eventTypes[k], () => refreshSide(120, { stale: true }));
    }
    // Any manual action may have rewritten the floor (fix / fill / theater / reroll): re-check its formats when it ends.
    window.addEventListener('agentrp:action', (e) => refreshSide(60, { stale: e?.detail?.status !== 'run' }));
    window.addEventListener('agentrp:formats', () => refreshSide(60, { stale: true }));
    window.addEventListener('agentrp:health', () => refreshSide(60, { stale: true }));
    window.addEventListener('agentrp:log', () => refreshSide());
    window.addEventListener('agentrp:state', () => refreshSide());
    window.addEventListener('agentrp:state', () => refresh(LIVE));
    window.addEventListener('agentrp:chatdoc', () => refresh(new Set(['outline', 'round'])));
    window.addEventListener('agentrp:settings', () => refresh(new Set(['outline', 'world', 'format'])));
    window.addEventListener('agentrp:formats', () => refresh(new Set(['format'])));
    window.addEventListener('agentrp:logentry', () => { if (st.open && st.page === 'log' && !document.activeElement?.matches?.('[data-lf="q"]')) refresh(new Set(['log']), 800); });
    window.addEventListener('agentrp:queue', () => { if (st.open) { updateHeader(); if (st.page === 'round') refresh(null, 200); } });
    window.addEventListener('agentrp:log', () => {
        if (!st.open || st.page !== 'round') return;
        clearTimeout(st.logTimer);
        st.logTimer = setTimeout(() => show('round', { keepScroll: true }), 200);
    });
    globalThis.AgentRP = { ...(globalThis.AgentRP || {}), openStudio, closeStudio, sdk };
}
