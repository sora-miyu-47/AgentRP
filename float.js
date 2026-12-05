// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 悬浮球 + 底部进度条（聊天界面上的实时状态）。
//   initFloat()          创建悬浮球（可拖动、贴边）和输入框上方的进度条
//   uiEnabled(key) / setUiEnabled(key, on)   localStorage 开关（'agentrp.float' / 'agentrp.strip'，默认开）
// 只读运行日志 / actions.js；需要重跑时调用 actions.runAction。
import * as sdk from './sdk.js';
import * as actions from './actions.js';
import { slot } from './slots.js';

const E = sdk.esc;
export const UI_KEYS = { float: 'agentrp.float', strip: 'agentrp.strip' };
const POS_KEY = 'agentrp.float.pos';
const IDLE_MS = 10 * 60 * 1000;
const BALL = 48;
const GAP = 12;

export function uiEnabled(key) { try { return localStorage.getItem(key) !== '0'; } catch { return true; } }
export function setUiEnabled(key, on) {
    try { localStorage.setItem(key, on ? '1' : '0'); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent('agentrp:ui', { detail: { key, on } }));
}

const ctx = () => sdk.ctx();
const chatOpen = () => { const c = ctx(); return !!(c?.getCurrentChatId?.() || c?.chatId); };
const toast = (kind, msg) => { try { globalThis.toastr?.[kind]?.(E(msg), 'AgentRP'); } catch { /* ignore */ } };
const openStudio = (page) => globalThis.AgentRP?.openStudio?.(page);
const fmtMs = (ms) => (ms == null ? '' : ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)} s` : `${Math.round(ms)} ms`);

// ---------------------------------------------------------------- run-log model

/** Same mapping idea as actions.floorStatus: which action can redo a logged step. */
const STEP_TO_ACTION = [
    [/^补格式|^手动·重写</, 'format-fill'], [/^正文检查/, 'reroll'], [/^小剧场·/, 'theater-all'], [/^世界推演/, 'world'], [/^生态/, 'ecology'], [/^大导演复盘/, 'grand'], [/^素材挑选/, 'curate'],
];
function actionOf(step) {
    const s = String(step || '');
    const hit = STEP_TO_ACTION.find(([re]) => re.test(s));
    if (hit) return hit[1];
    const m = s.match(/^手动·(.+)$/);
    return m ? actions.ACTIONS.find(a => a.label === m[1])?.id || null : null;
}
const CONFIRM = {
    'format-fill': '让模型补上 / 重写本楼有问题的格式？会调用模型。',
    'theater-all': '重新生成本楼全部小剧场？会调用模型，并覆盖现有小剧场。',
    world: '重跑本楼的世界推演（并接着重跑生态）？会调用模型。',
    ecology: '重跑本楼的生态？会调用模型。',
    grand: '让大导演现在复盘一次？会调用模型。',
    curate: '用上一条输入试挑一次素材？会调用模型。',
    redirect: '重新导演最新一楼并重新生成正文？会调用模型。',
    reroll: '仅重写正文？沿用本轮小导演的安排，只重新生成正文（新开一个 swipe，原来那版保留），之后的流程照常重跑。',
    cardprep: '重新准备本卡？会调用模型。',
};

/** Log entries of the newest AI floor (plus its user floor's 素材挑选), latest last. */
function floorEntries() {
    const floor = actions.lastAiFloor();
    const log = sdk.getRunLog();
    return { floor, entries: floor < 0 ? [] : log.filter(e => e.floor === floor || (e.floor === floor - 1 && /^素材挑选/.test(e.step))) };
}

/** Current failures: latest entry per redo-able action (or per step name) that is still 'fail'. */
function currentFailures(entries) {
    const last = new Map();
    for (const e of entries) last.set(actionOf(e.step) || e.step, e);
    // A theater template failure keeps the group failed until a whole-group rerun succeeds.
    const th = entries.filter(e => /^小剧场·/.test(e.step));
    const latestPerTpl = new Map(th.map(e => [e.step, e]));
    const out = [...last.values()].filter(e => e.status === 'fail');
    const thAll = last.get('theater-all');
    if (thAll && thAll.status !== 'fail' && /^小剧场·/.test(thAll.step)) {
        const bad = [...latestPerTpl.values()].find(e => e.status === 'fail');
        if (bad) out.push(bad);
    }
    return out;
}

function model() {
    const { floor, entries } = floorEntries();
    const running = sdk.getRunLog().filter(e => e.status === 'run');
    const failed = currentFailures(entries);
    const queue = sdk.queuePending();
    const lastAt = entries.reduce((m, e) => Math.max(m, e.at || 0), 0);
    return { floor, entries, running, failed, queue, lastAt };
}

// ---------------------------------------------------------------- strip groups

const GROUPS = [
    { id: 'formatter', label: '补格式', re: /^补格式|^手动·补 \/ 修格式|^手动·重写</, action: 'format-fill' },
    { id: 'theater', label: '小剧场', re: /^小剧场·|^手动·重生成全部小剧场/, action: 'theater-all' },
    { id: 'world', label: '世界推演', re: /^世界推演|^手动·重跑世界推演/, action: 'world' },
    { id: 'ecology', label: '生态', re: /^生态|^手动·重跑生态/, action: 'ecology' },
    { id: 'grand', label: '大导演', re: /^大导演复盘|^手动·立即复盘/, action: 'grand' },
];

function groupState(g, entries) {
    const list = entries.filter(e => g.re.test(e.step));
    if (!list.length) return { status: 'none' };
    if (g.id === 'theater') {
        const per = new Map();
        for (const e of list) if (/^小剧场·/.test(e.step)) per.set(e.step, e);
        const tpl = [...per.values()];
        const manualLast = list.filter(e => /^手动·/.test(e.step)).pop();
        const total = tpl.length;
        const done = tpl.filter(e => e.status === 'ok' || e.status === 'skip').length;
        const anyRun = tpl.some(e => e.status === 'run') || manualLast?.status === 'run';
        const fail = tpl.find(e => e.status === 'fail');
        const status = anyRun ? 'run' : fail ? 'fail' : total && tpl.every(e => e.status === 'skip') ? 'skip' : 'ok';
        return { status, count: total ? `${done}/${total}` : '', detail: fail ? `${fail.step.replace(/^小剧场·/, '')}：${fail.detail || '失败'}` : '', ms: tpl.reduce((s, e) => s + (Number(e.ms) || 0), 0) };
    }
    const e = list[list.length - 1];
    return { status: e.status, detail: e.detail || '', ms: e.ms };
}

const ICON = { run: '<i class="fa-solid fa-circle-notch fa-spin"></i>', ok: '<i class="fa-solid fa-check"></i>', fail: '<i class="fa-solid fa-xmark"></i>', skip: '<i class="fa-solid fa-minus"></i>', warn: '<i class="fa-solid fa-exclamation"></i>', none: '<span class="arp-dash">–</span>' };
const ST_TEXT = { run: '运行中', ok: '完成', fail: '失败', skip: '跳过', warn: '需要注意', none: '本楼还没有运行' };

// ---------------------------------------------------------------- shared run helper

async function run(actionId, floor, { ask = true } = {}) {
    const a = actions.ACTIONS.find(x => x.id === actionId);
    if (!a) return;
    if (floor < 0) { toast('warning', '还没有 AI 楼层'); return; }
    if (actions.isRunning(actionId, floor)) { toast('info', `${a.label} 正在运行`); return; }
    if (ask && CONFIRM[actionId] && !confirm(`第 ${floor} 楼：${CONFIRM[actionId]}`)) return;
    const r = await actions.runAction(actionId, floor);
    const kind = !r.ok || r.level === 'fail' ? 'error' : r.level === 'warn' ? 'warning' : 'success';
    toast(kind, `${a.label}：${r.ok ? (r.summary || '完成') : r.error}`);
    return r;
}

// ---------------------------------------------------------------- floating ball

const fl = { ball: null, pop: null, open: false, drag: null, pos: null, lastFmt: null, safe: { t: 0, r: 0, b: 0, l: 0 } };

function readSafe() {
    const p = document.createElement('div');
    p.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(p);
    const cs = getComputedStyle(p);
    fl.safe = { t: parseFloat(cs.paddingTop) || 0, r: parseFloat(cs.paddingRight) || 0, b: parseFloat(cs.paddingBottom) || 0, l: parseFloat(cs.paddingLeft) || 0 };
    p.remove();
}

/** Lowest y the ball may reach: above the input form and the docked strip (never over the send button). */
function bottomLimit() {
    const vh = window.innerHeight;
    let lim = vh - fl.safe.b - GAP;
    for (const sel of ['#form_sheld', '#agentrp-slot-bottom', '#agentrp-pins']) {
        const el = document.querySelector(sel);
        if (!el || !el.offsetParent) continue;
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.top > vh * 0.3) lim = Math.min(lim, r.top - GAP);
    }
    return lim - BALL;
}
function topLimit() {
    const tb = document.getElementById('top-bar') || document.getElementById('top-settings-holder');
    const t = tb?.getBoundingClientRect?.().bottom || 0;
    return Math.max(fl.safe.t, t) + GAP;
}

function loadPos() {
    try { const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null'); if (p && (p.side === 'left' || p.side === 'right') && Number.isFinite(p.y)) return p; } catch { /* ignore */ }
    return null;
}
function place() {
    if (!fl.ball) return;
    const p = fl.pos || { side: 'right', y: null };
    const lo = topLimit(), hi = Math.max(lo, bottomLimit());
    // default: right edge, a little above the input (leaves room for other plugins' corner widgets)
    const def = hi - (window.innerWidth <= 768 ? 88 : 24);
    const y = Math.max(lo, Math.min(hi, p.y == null ? def : p.y * window.innerHeight));
    const x = p.side === 'left' ? fl.safe.l + GAP : window.innerWidth - fl.safe.r - GAP - BALL;
    fl.ball.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    fl.ball.dataset.side = p.side;
    if (fl.open) placePop();
}

function bindDrag(ball) {
    ball.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const r = ball.getBoundingClientRect();
        fl.drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: e.clientX - r.left, oy: e.clientY - r.top, moved: false };
    });
    ball.addEventListener('pointermove', (e) => {
        const d = fl.drag;
        if (!d || d.id !== e.pointerId) return;
        if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 6) return;
        if (!d.moved) { d.moved = true; ball.setPointerCapture?.(e.pointerId); ball.classList.add('dragging'); closePop(); }
        const x = Math.max(0, Math.min(window.innerWidth - BALL, e.clientX - d.ox));
        const y = Math.max(0, Math.min(window.innerHeight - BALL, e.clientY - d.oy));
        ball.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    });
    const end = (e) => {
        const d = fl.drag;
        if (!d || d.id !== e.pointerId) return;
        fl.drag = null;
        if (!d.moved) return;
        ball.classList.remove('dragging');
        ball.dataset.justDragged = '1';
        setTimeout(() => { delete ball.dataset.justDragged; }, 50);
        const r = ball.getBoundingClientRect();
        fl.pos = { side: r.left + BALL / 2 < window.innerWidth / 2 ? 'left' : 'right', y: r.top / window.innerHeight };
        try { localStorage.setItem(POS_KEY, JSON.stringify(fl.pos)); } catch { /* ignore */ }
        place();
    };
    ball.addEventListener('pointerup', end);
    ball.addEventListener('pointercancel', end);
}

function buildBall() {
    const ball = document.createElement('button');
    ball.type = 'button';
    ball.className = 'arp-fl arp-fl-ball';
    ball.setAttribute('aria-label', 'AgentRP 后台状态');
    ball.setAttribute('aria-haspopup', 'dialog');
    ball.innerHTML = `
      <svg class="arp-fl-ring" viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="22.5"></circle></svg>
      <i class="fa-solid fa-clapperboard arp-fl-icon"></i>
      <span class="arp-fl-count"></span>
      <span class="arp-fl-dot"></span>`;
    bindDrag(ball);
    ball.addEventListener('click', () => { if (ball.dataset.justDragged) return; fl.open ? closePop() : openPop(); });
    document.body.appendChild(ball);
    const pop = document.createElement('div');
    pop.className = 'arp-fl arp-fl-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'AgentRP 后台状态');
    pop.addEventListener('click', onPopClick);
    document.body.appendChild(pop);
    fl.ball = ball; fl.pop = pop;
    fl.pos = loadPos();
    readSafe();
    place();
}

function renderBall(m) {
    if (!fl.ball) return;
    const n = m.running.length;
    const state = n || m.queue ? 'run' : m.failed.length ? 'fail' : 'idle';
    fl.ball.dataset.state = state;
    fl.ball.classList.toggle('has-fail', m.failed.length > 0);
    fl.ball.querySelector('.arp-fl-count').textContent = n ? String(n) : '';
    const t = state === 'run' ? `后台运行中：${m.running.map(e => e.step).join('、') || `队列 ${m.queue}`}` : m.failed.length ? `${m.failed.length} 项失败（点开查看并重试）` : 'AgentRP：空闲（点开查看）';
    fl.ball.title = t;
    fl.ball.setAttribute('aria-label', t);
}

function popHtml(m) {
    const steps = m.entries.slice().reverse().slice(0, 30);
    const head = `<div class="arp-fl-head">
        <span class="arp-fl-title">${m.floor >= 0 ? `第 ${Number(m.floor)} 楼` : '还没有 AI 楼层'}</span>
        ${m.running.length || m.queue ? `<span class="arp-fl-pill run"><i class="fa-solid fa-circle-notch fa-spin"></i>运行 ${m.running.length}${m.queue ? ` · 队列 ${m.queue}` : ''}</span>` : m.failed.length ? `<span class="arp-fl-pill fail">${m.failed.length} 项失败</span>` : '<span class="arp-fl-pill">空闲</span>'}
        <span class="arp-fl-grow"></span>
        <button type="button" class="arp-fl-x" data-fa="close" aria-label="关闭" title="关闭（Esc）"><i class="fa-solid fa-xmark"></i></button>
      </div>`;
    const fails = m.failed.length ? `<div class="arp-fl-sec">
        <div class="arp-fl-label">失败</div>
        ${m.failed.map(e => { const aid = actionOf(e.step); return `<div class="arp-fl-fail">
            <div class="arp-fl-fail-main"><b>${E(e.step)}</b><span>${E(e.detail || '失败')}</span></div>
            ${aid ? `<button type="button" class="arp-fl-btn danger" data-fa="retry" data-aid="${E(aid)}"${actions.isRunning(aid, m.floor) ? ' disabled' : ''}><i class="fa-solid fa-rotate-right"></i>重试</button>` : ''}
          </div>`; }).join('')}
      </div>` : '';
    const list = steps.length ? steps.map(e => `<div class="arp-fl-step st-${E(e.status)}">
        <span class="arp-fl-si">${ICON[e.status] || ICON.none}</span>
        <span class="arp-fl-sn" title="${E(e.detail ? `${e.step}：${e.detail}` : e.step)}">${E(e.step)}</span>
        <span class="arp-fl-ms">${e.status === 'run' ? E(fmtMs(Date.now() - e.at)) : E(fmtMs(e.ms))}</span>
      </div>`).join('') : '<div class="arp-fl-empty">本楼还没有运行记录<br><small>完整记录见工作室 →「日志」</small></div>';
    const fmt = fl.lastFmt && fl.lastFmt.floor === m.floor ? `<div class="arp-fl-out st-${E(fl.lastFmt.level)}">${E(fl.lastFmt.text)}</div>` : '';
    const q = (aid, icon, label) => `<button type="button" class="arp-fl-btn" data-fa="act" data-aid="${aid}"${m.floor < 0 || actions.isRunning(aid, m.floor) ? ' disabled' : ''}><i class="fa-solid ${actions.isRunning(aid, m.floor) ? 'fa-circle-notch fa-spin' : icon}"></i>${label}</button>`;
    return `${head}${fails}
      <div class="arp-fl-sec arp-fl-steps-sec"><div class="arp-fl-label">流水线 <span>最新在上</span></div><div class="arp-fl-steps">${list}</div></div>
      <div class="arp-fl-sec arp-fl-quick">
        ${fmt}
        <div class="arp-fl-grid">${q('format-check', 'fa-list-check', '检查格式')}${q('format-fill', 'fa-wand-magic-sparkles', '补 / 修格式')}${q('theater-all', 'fa-masks-theater', '重生成小剧场')}${q('ecology', 'fa-people-group', '重跑生态')}</div>
        <div class="arp-fl-grid">
          <button type="button" class="arp-fl-btn" data-fa="log"><i class="fa-solid fa-list-ul"></i>运行日志</button>
          <button type="button" class="arp-fl-btn primary" data-fa="studio"><i class="fa-solid fa-clapperboard"></i>打开工作室</button>
        </div>
      </div>`;
}

function renderPop(m) {
    if (!fl.open || !fl.pop) return;
    const sc = fl.pop.querySelector('.arp-fl-steps')?.scrollTop || 0;
    fl.pop.innerHTML = popHtml(m);
    const s = fl.pop.querySelector('.arp-fl-steps');
    if (s) s.scrollTop = sc;
    placePop();
}

function placePop() {
    const pop = fl.pop, ball = fl.ball;
    if (!pop || !ball) return;
    // The host gives <html> a transform, so fixed `bottom` is unreliable: always position by left/top.
    if (window.innerWidth <= 768) { pop.classList.add('sheet'); pop.style.left = '0px'; pop.style.top = `${Math.round(window.innerHeight - pop.offsetHeight)}px`; return; }
    pop.classList.remove('sheet');
    const b = ball.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    const left = ball.dataset.side === 'left' ? b.right + GAP : b.left - GAP - w;
    let top = b.top + BALL - h;
    top = Math.max(fl.safe.t + 8, Math.min(window.innerHeight - fl.safe.b - h - 8, top));
    pop.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, left)))}px`;
    pop.style.top = `${Math.round(top)}px`;
}

function openPop() {
    fl.open = true;
    fl.pop.classList.add('open');
    fl.ball.setAttribute('aria-expanded', 'true');
    renderPop(model());
    fl.pop.querySelector('.arp-fl-x')?.focus({ preventScroll: true });
}
function closePop() {
    if (!fl.open) return;
    fl.open = false;
    fl.pop.classList.remove('open');
    fl.ball.setAttribute('aria-expanded', 'false');
}

async function onPopClick(e) {
    const b = e.target.closest?.('[data-fa]');
    if (!b || b.disabled) return;
    const floor = actions.lastAiFloor();
    switch (b.dataset.fa) {
        case 'close': closePop(); break;
        case 'studio': closePop(); void openStudio('round'); break;
        case 'log': closePop(); void openStudio('log'); break;
        case 'retry': void run(b.dataset.aid, floor); break;
        case 'act': {
            const r = await run(b.dataset.aid, floor);
            if (r && b.dataset.aid === 'format-check') { fl.lastFmt = { floor, text: r.ok ? r.summary : r.error, level: !r.ok ? 'fail' : r.level || 'ok' }; update(); }
            break;
        }
    }
}

// ---------------------------------------------------------------- docked strip

const sp = { el: null, slot: null };

function mountStrip() {
    if (sp.el?.isConnected) return;
    const el = document.createElement('div');
    el.className = 'arp-strip';
    el.setAttribute('role', 'status');
    el.addEventListener('click', (e) => {
        const chip = e.target.closest?.('[data-sa]');
        if (chip) { e.stopPropagation(); void run(chip.dataset.sa, actions.lastAiFloor()); return; }
        void openStudio('round');
    });
    el.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === el) { e.preventDefault(); void openStudio('round'); } });
    el.tabIndex = 0;
    const host = slot('bottom');
    if (host) { host.appendChild(el); sp.slot = host; } else {
        const form = document.getElementById('send_form');
        form?.parentElement?.insertBefore(el, form);
    }
    sp.el = el;
}

function renderStrip(m) {
    if (!sp.el) return;
    const active = m.running.length > 0 || m.queue > 0;
    const recent = m.lastAt && Date.now() - m.lastAt < IDLE_MS;
    const show = uiEnabled(UI_KEYS.strip) && chatOpen() && m.floor >= 0 && (active || recent || m.failed.length > 0);
    sp.el.classList.toggle('hidden', !show);
    sp.slot?.classList.toggle('arp-strip-host', true);
    if (!show) { sp.el.innerHTML = ''; return; }
    const chips = GROUPS.map(g => {
        const s = groupState(g, m.entries);
        const fail = s.status === 'fail';
        const tip = `${g.label}：${ST_TEXT[s.status] || s.status}${s.detail ? ` · ${s.detail}` : ''}${s.ms ? ` · ${fmtMs(s.ms)}` : ''}${fail ? '（点击重跑）' : ''}`;
        const inner = `<span class="arp-si">${ICON[s.status] || ICON.none}</span><span class="arp-sl">${g.label}</span>${s.count ? `<span class="arp-sc">${E(s.count)}</span>` : ''}`;
        return fail
            ? `<button type="button" class="arp-schip st-fail" data-sa="${g.action}" title="${E(tip)}">${inner}</button>`
            : `<span class="arp-schip st-${s.status}" title="${E(tip)}">${inner}</span>`;
    }).join('');
    const state = active ? 'run' : m.failed.length ? 'fail' : 'idle';
    sp.el.dataset.state = state;
    sp.el.title = '打开 AgentRP 工作室「本轮」';
    sp.el.innerHTML = `
      <span class="arp-strip-lead"><span class="arp-strip-pulse"></span><b>第 ${Number(m.floor)} 楼</b></span>
      <span class="arp-strip-sep">拍后</span>
      <span class="arp-strip-chips">${chips}</span>
      <span class="arp-strip-end">${active ? `${m.queue ? `队列 ${m.queue}` : '运行中'}` : m.failed.length ? `${m.failed.length} 项失败` : '已完成'}<i class="fa-solid fa-chevron-right"></i></span>`;
}

// ---------------------------------------------------------------- wiring

let raf = 0, ticker = 0;
function update() {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
        const m = model();
        const ballOn = uiEnabled(UI_KEYS.float) && chatOpen();
        if (ballOn && !fl.ball) buildBall();
        if (fl.ball) {
            fl.ball.classList.toggle('hidden', !ballOn);
            if (!ballOn) closePop();
            renderBall(m);
            renderPop(m);
        }
        if (uiEnabled(UI_KEYS.strip)) mountStrip();
        renderStrip(m);
        if (fl.ball && ballOn) place();
        // tick while running (elapsed times) or until the strip's idle timeout passes
        clearTimeout(ticker);
        const live = m.running.length || m.queue;
        if (live || (m.lastAt && Date.now() - m.lastAt < IDLE_MS)) ticker = setTimeout(update, live ? 1000 : 30000);
    });
}

let inited = false;
export function initFloat() {
    if (inited) return;
    inited = true;
    for (const ev of ['agentrp:log', 'agentrp:action', 'agentrp:queue', 'agentrp:state', 'agentrp:ui']) window.addEventListener(ev, update);
    const c = ctx();
    for (const k of ['CHAT_CHANGED', 'MESSAGE_RECEIVED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'APP_READY']) {
        if (c?.eventTypes?.[k]) c.eventSource.on(c.eventTypes[k], () => { closePop(); fl.lastFmt = null; update(); });
    }
    window.addEventListener('resize', () => { readSafe(); place(); });
    window.addEventListener('agentrp:pins', () => setTimeout(place, 60));
    document.addEventListener('pointerdown', (e) => {
        if (!fl.open) return;
        if (fl.pop?.contains(e.target) || fl.ball?.contains(e.target)) return;
        closePop();
    }, true);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && fl.open) { e.stopPropagation(); closePop(); fl.ball?.focus({ preventScroll: true }); }
    }, true);
    // The input form changes height (multi-line input, attachments): keep the ball above it.
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => place());
        // #chat shrinks whenever something docks above the input (pinned status panel, strip).
        for (const sel of ['#form_sheld', '#agentrp-slot-bottom', '#chat']) { const el = document.querySelector(sel); if (el) ro.observe(el); }
    }
    update();
    globalThis.AgentRP = { ...(globalThis.AgentRP || {}), float: { update, open: openPop, close: closePop } };
}
