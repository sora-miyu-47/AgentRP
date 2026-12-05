// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 底部生态面板：固定在输入框上方，随时看「镜头外的人在干嘛、哪里正在发生什么、世界局势」，不用点进工作室。
// 数据来自最新一楼的 extra.agentrp.state（生态 / 世界），每次拍后更新时实时刷新。
//   标签：人物（镜头外优先） · 事件（进行中 / 预定） · 世界（各模块要点）
//   收起时只留一条窄栏，显示一句生态概况。
import * as sdk from './sdk.js';
import { slot } from './slots.js';

const ctx = sdk.ctx;
const KEY_OPEN = 'agentrp.dock.open';
const KEY_TAB = 'agentrp.dock.tab';
const st = {
    root: null, timer: 0,
    open: localStorage.getItem(KEY_OPEN) === '1',
    tab: localStorage.getItem(KEY_TAB) || 'people',
    q: '', expanded: new Set(),
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const VIS = { public: '公开', discoverable: '可发现', secret: '秘密' };

export function pinsEnabled() { return localStorage.getItem('agentrp.pinsOn') !== '0'; }
export function setPinsEnabled(v) { localStorage.setItem('agentrp.pinsOn', v ? '1' : '0'); schedule(0); }

function mount() {
    if (st.root?.isConnected) return st.root;
    const host = slot('bottom');
    const el = document.createElement('section');
    el.id = 'agentrp-pins';
    el.className = 'arp-pins arp-dock';
    el.setAttribute('aria-label', 'AgentRP 生态面板');
    if (host?.parentElement) host.parentElement.insertBefore(el, host); else document.getElementById('send_form')?.before(el);
    st.root = el;
    el.addEventListener('click', (e) => {
        const t = e.target.closest('[data-dock]');
        if (!t) return;
        const act = t.dataset.dock;
        if (act === 'toggle') setOpen(!st.open);
        else if (act === 'tab') { st.tab = t.dataset.tab; localStorage.setItem(KEY_TAB, st.tab); if (!st.open) setOpen(true); else render(); }
        else if (act === 'card') { const id = t.dataset.id; st.expanded.has(id) ? st.expanded.delete(id) : st.expanded.add(id); render(); }
        else if (act === 'studio') void window.AgentRP?.openStudio?.(t.dataset.page || 'ecology');
    });
    el.addEventListener('input', (e) => {
        if (!e.target.matches('.arp-dock-q')) return;
        st.q = e.target.value;
        clearTimeout(st.qt);
        st.qt = setTimeout(() => { render(); const i = st.root?.querySelector('.arp-dock-q'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }, 200);
    });
    return el;
}

function setOpen(v) { st.open = v; localStorage.setItem(KEY_OPEN, v ? '1' : '0'); render(); }

function peopleHtml(eco) {
    const q = st.q.trim();
    const list = (eco.actors || [])
        .filter(a => !q || `${a.name}${a.location}${a.activity}${a.goal}`.includes(q))
        .sort((a, b) => (Number(!!a.onscreen) - Number(!!b.onscreen)) || ((b.updated ?? 0) - (a.updated ?? 0)));
    if (!list.length) return `<div class="arp-dock-empty">${q ? '没有符合的人物' : '还没有人物记录'}</div>`;
    return `<div class="arp-dock-grid">${list.map(a => {
        const id = `a:${a.id || a.name}`;
        const open = st.expanded.has(id);
        return `
        <article class="arp-dock-card${a.onscreen ? ' on' : ''}${open ? ' open' : ''}" data-dock="card" data-id="${esc(id)}" tabindex="0">
          <header>
            <span class="arp-dock-dot" title="${a.onscreen ? '在镜头里' : '镜头外'}"></span>
            <b class="arp-dock-name">${esc(a.name)}</b>
            ${a.location ? `<span class="arp-dock-loc"><i class="fa-solid fa-location-dot"></i>${esc(a.location)}</span>` : ''}
          </header>
          ${a.activity ? `<p class="arp-dock-line">${esc(a.activity)}</p>` : ''}
          ${open ? `
            <dl class="arp-dock-dl">
              ${a.goal ? `<dt>想要</dt><dd>${esc(a.goal)}</dd>` : ''}
              ${a.concern ? `<dt>顾虑</dt><dd>${esc(a.concern)}</dd>` : ''}
              ${a.next ? `<dt>接下来</dt><dd>${esc(a.next)}</dd>` : ''}
              ${Array.isArray(a.knows) && a.knows.length ? `<dt>知道</dt><dd><ul>${a.knows.slice(-4).map(k => `<li>${esc(k.what ?? k)}${k.how ? `<em>${esc(k.how)}</em>` : ''}</li>`).join('')}</ul></dd>` : ''}
            </dl>` : (a.goal ? `<p class="arp-dock-sub">想要：${esc(a.goal)}</p>` : '')}
        </article>`;
    }).join('')}</div>`;
}

function eventsHtml(eco) {
    const q = st.q.trim();
    const list = (eco.events || [])
        .filter(e => !q || `${e.name}${e.where}${e.progress}`.includes(q))
        .sort((a, b) => (String(a.status).includes('结束') - String(b.status).includes('结束')) || ((b.updated ?? 0) - (a.updated ?? 0)));
    if (!list.length) return `<div class="arp-dock-empty">${q ? '没有符合的事件' : '暂时没有正在发生的事'}</div>`;
    return `<div class="arp-dock-list">${list.map(e => `
        <article class="arp-dock-ev${String(e.status).includes('结束') ? ' done' : ''}">
          <header>
            <b>${esc(e.name)}</b>
            <span class="arp-dock-tag st">${esc(e.status || '进行中')}</span>
            ${e.visibility && e.visibility !== 'public' ? `<span class="arp-dock-tag ${e.visibility === 'secret' ? 'sec' : 'disc'}">${esc(VIS[e.visibility] || e.visibility)}</span>` : ''}
            ${e.where ? `<span class="arp-dock-loc"><i class="fa-solid fa-location-dot"></i>${esc(e.where)}</span>` : ''}
          </header>
          ${e.progress ? `<p class="arp-dock-line">${esc(e.progress)}</p>` : ''}
          ${Array.isArray(e.who) && e.who.length ? `<p class="arp-dock-sub"><i class="fa-solid fa-user-group"></i> ${e.who.map(esc).join('、')}</p>` : ''}
        </article>`).join('')}</div>`;
}

function worldHtml(world) {
    const mods = Object.values(world?.modules || {}).filter(m => (m.records || []).length);
    if (!mods.length) return '<div class="arp-dock-empty">还没有世界记录</div>';
    const q = st.q.trim();
    return `<div class="arp-dock-world">${world.digest ? `<p class="arp-dock-digest">${esc(world.digest)}</p>` : ''}${mods.map(m => {
        const recs = (m.records || []).filter(r => r.visibility !== 'secret' && (!q || `${r.label}${r.summary}`.includes(q)));
        if (!recs.length) return '';
        return `
        <section class="arp-dock-mod">
          <h4>${esc(m.name || m.id)}<span>${recs.length}</span></h4>
          ${recs.slice(0, 6).map(r => `<div class="arp-dock-rec"><b>${esc(r.label)}</b><span class="arp-dock-tag st">${esc(r.status || '')}</span><p>${esc(r.summary || '')}</p></div>`).join('')}
        </section>`;
    }).join('')}</div>`;
}

function render() {
    if (!pinsEnabled() || !ctx()?.getCurrentChatId?.()) { st.root?.remove(); st.root = null; return; }
    const { index, state } = sdk.latestState();
    const eco = state?.ecology || {};
    const world = state?.world || {};
    const nPeople = (eco.actors || []).length, nEv = (eco.events || []).filter(e => !String(e.status).includes('结束')).length;
    const nWorld = Object.values(world.modules || {}).reduce((n, m) => n + (m.records || []).length, 0);
    if (!nPeople && !nEv && !nWorld) { st.root?.remove(); st.root = null; return; }
    const el = mount();
    const tabs = [['people', '人物', nPeople, 'fa-people-group'], ['events', '事件', nEv, 'fa-bolt'], ['world', '世界', nWorld, 'fa-earth-asia']];
    const body = st.tab === 'events' ? eventsHtml(eco) : st.tab === 'world' ? worldHtml(world) : peopleHtml(eco);
    const keepScroll = el.querySelector('.arp-dock-body')?.scrollTop || 0;
    el.classList.toggle('collapsed', !st.open);
    el.innerHTML = `
      <div class="arp-dock-bar">
        <button type="button" class="arp-dock-title" data-dock="toggle" title="${st.open ? '收起' : '展开'}生态面板">
          <i class="fa-solid fa-seedling"></i><span>生态</span>
        </button>
        <nav class="arp-dock-tabs">${tabs.map(([k, label, n, icon]) => `
          <button type="button" class="arp-dock-tab${st.tab === k && st.open ? ' on' : ''}" data-dock="tab" data-tab="${k}">
            <i class="fa-solid ${icon}"></i>${label}<span class="arp-dock-n">${Number(n) || 0}</span>
          </button>`).join('')}</nav>
        ${!st.open && eco.digest ? `<span class="arp-dock-peek" data-dock="toggle" title="${esc(eco.digest)}">${esc(eco.digest)}</span>` : '<span class="arp-dock-grow"></span>'}
        ${st.open ? `<input class="arp-dock-q" type="search" placeholder="筛选…" value="${esc(st.q)}">` : ''}
        <span class="arp-dock-floor" title="数据来自第 ${Number(index) || 0} 楼">#${Number(index) || 0}</span>
        <button type="button" class="arp-dock-btn" data-dock="studio" data-page="${st.tab === 'world' ? 'world' : 'ecology'}" title="在工作室里打开"><i class="fa-solid fa-up-right-from-square"></i></button>
        <button type="button" class="arp-dock-btn" data-dock="toggle" title="${st.open ? '收起' : '展开'}"><i class="fa-solid fa-chevron-${st.open ? 'down' : 'up'}"></i></button>
      </div>
      ${st.open ? `<div class="arp-dock-body">${st.tab === 'people' && eco.digest ? `<p class="arp-dock-digest">${esc(eco.digest)}</p>` : ''}${body}</div>` : ''}`;
    const b = el.querySelector('.arp-dock-body');
    if (b) b.scrollTop = keepScroll;
}

const schedule = (ms = 150) => { clearTimeout(st.timer); st.timer = setTimeout(render, ms); };

export async function initPins() {
    const c = ctx();
    if (!c?.eventSource) return;
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => { st.expanded.clear(); st.q = ''; schedule(60); });
    for (const ev of ['MESSAGE_RECEIVED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED']) if (c.eventTypes[ev]) c.eventSource.on(c.eventTypes[ev], () => schedule());
    window.addEventListener('agentrp:state', () => schedule(80));
    window.addEventListener('agentrp:pins', () => schedule(0));
    schedule(400);
}
