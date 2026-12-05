// SPDX-License-Identifier: AGPL-3.0-or-later
// 前端界面兜底：楼层里的 HTML 前端（状态栏、日记…由 TavernHelper / JS-Slash-Runner 渲染成 iframe）有时会变回
// 一大段代码，只能手动刷新。原因：有插件（包括 AgentRP 补格式 / 小剧场、MVU 等）重画了楼层内容，但 TavernHelper
// 没收到「这楼更新了」的通知，于是不会重新渲染。
//
// 这里监视聊天区：生成结束后，最近几楼里如果有还没渲染的前端代码块，就替这一楼发一次 MESSAGE_UPDATED，
// 让 TavernHelper 自己重新渲染。每楼同一内容最多补 2 次，避免在 TavernHelper 关闭渲染时反复触发。

import { log } from './log.js';

const ctx = () => globalThis.SillyTavern?.getContext?.();
const isFrontend = (t) => ['html>', '<head>', '<body'].some(tag => t.includes(tag));
const RECENT = 6;
const tries = new Map(); // `${id}:${len}` → count
let timer = null;

function pendingFloors() {
    const c = ctx();
    if (!c?.chat?.length) return [];
    const out = [];
    const min = Math.max(0, c.chat.length - RECENT);
    for (const mes of document.querySelectorAll('#chat > .mes')) {
        const id = Number(mes.getAttribute('mesid'));
        if (!Number.isFinite(id) || id < min) continue;
        const raw = [...mes.querySelectorAll('.mes_text pre')].some(pre => {
            if (!isFrontend(pre.textContent || '')) return false;
            const box = pre.closest('.TH-render');
            // Not wrapped yet, or wrapped but its iframe was thrown away by a redraw.
            return !box || !box.querySelector('iframe');
        });
        if (raw) out.push(id);
    }
    return out;
}

function check() {
    timer = null;
    if (document.body.dataset.generating) { schedule(1500); return; }
    if (document.querySelector('#chat .mes .edit_textarea')) return; // user is editing
    const c = ctx();
    if (!c?.eventTypes?.MESSAGE_UPDATED) return;
    for (const id of pendingFloors()) {
        const key = `${c.getCurrentChatId?.() || ''}:${id}:${String(c.chat[id]?.mes || '').length}`;
        const n = tries.get(key) || 0;
        if (n >= 2) continue;
        tries.set(key, n + 1);
        if (tries.size > 200) tries.delete(tries.keys().next().value);
        log('info', 'gen', `第 ${id} 楼的前端变回了代码块，已请求重新渲染`, { floor: id, detail: `第 ${n + 1} 次` });
        // TavernHelper 自带的「这一楼的 DOM 被换掉了，请重渲染」事件；它比 MESSAGE_UPDATED 更直接，
        // 也不会让其他插件误以为这一楼的内容真的改了。两个都发，谁在听都能收到。
        void c.eventSource.emit('TH_REQUEST_RENDER_MESSAGE', id);
        void c.eventSource.emit(c.eventTypes.MESSAGE_UPDATED, id);
    }
}

function schedule(ms = 1200) {
    clearTimeout(timer);
    timer = setTimeout(check, ms);
}

let inited = false;
export function initFrontendGuard() {
    if (inited) return;
    inited = true;
    const chat = document.getElementById('chat');
    if (!chat) return;
    // Marker so "is the guard actually running on this page?" is answerable without guessing.
    globalThis.AgentRP = { ...(globalThis.AgentRP || {}), frontendGuard: { pendingFloors, check: () => check(), version: 2 } };
    // Any change inside the chat (floor redrawn, text replaced) → re-check shortly after things settle.
    new MutationObserver(() => schedule()).observe(chat, { childList: true, subtree: true });
    const c = ctx();
    for (const k of ['GENERATION_ENDED', 'MESSAGE_RECEIVED', 'CHAT_CHANGED', 'MESSAGE_SWIPED']) {
        if (c?.eventTypes?.[k]) c.eventSource.on(c.eventTypes[k], () => schedule(2000));
    }
    new MutationObserver(() => { if (!document.body.dataset.generating) schedule(1500); }).observe(document.body, { attributes: true, attributeFilter: ['data-generating'] });
}
