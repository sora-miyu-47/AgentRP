// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 底座（浏览器）：所有模块共用。PLAN.md §9.1。
//
//   prompt(id)            → 当前提示词文本（用户版优先，否则出厂版）
//   callRole(role, msgs)  → 用该岗位的连接配置调用模型，返回文本；记入请求检查器（dshrp_caller）
//   callRoleJson(...)     → 同上，解析出 JSON（容忍代码围栏 / 前后杂字），失败时用同岗位修复一次
//   stateAt(index)        → 从 index 楼往前找最近一份 extra.agentrp.state（世界/生态/大纲进度…）
//   putState(index, patch)→ 合并写入 index 楼的 state 并保存
//   queue(name, fn)       → 后台串行队列（拍后任务按顺序执行，不阻塞发送）
//   settings()/saveSettings(patch)
//   CORE_PRINCIPLE        → 核心思想（每份提示词开头都会自动带上）

import { log as writeLog } from './log.js';

const LOG = '[AgentRP]';
export const ctx = () => globalThis.SillyTavern?.getContext?.();

/** Fallback only; the editable text lives in prompts/core.md (prompt id 'core'). */
export const CORE_PRINCIPLE = `【核心原则·最高优先级】
这是 {{user}} 的故事：用户扮演主角，镜头跟着主角走，故事主要呈现主角的经历。
但主角只是这个世界里一个普通的人，不是世界的中心：别的人有自己的日子，不会惦记、等待主角，也不会为他让路；主角没有主角光环，他会遇到的事来自他自己的处境、选择和世界本身的运转，而不是世界为他量身定做；不替主角说话、行动、决定或承诺。
人物只知道自己亲历、被告知、看到证据或收到消息的事；公开不等于每个人都已知道。`;

/** Current core principle text (user-editable prompt 'core'). */
export async function corePrinciple() {
    try { return (await prompt('core')).trim() || CORE_PRINCIPLE; } catch { return CORE_PRINCIPLE; }
}

/** AgentRP data API. Served locally by backend.js (extension settings + user files) — no server plugin needed. */
export async function api(path, { method = 'GET', body } = {}) {
    const { route } = await import('./backend.js');
    return route(method, path, body);
}

// ---------------------------------------------------------------- settings

let cachedSettings = null;
export async function settings(force = false) {
    if (!cachedSettings || force) cachedSettings = await api('/studio/settings');
    return cachedSettings;
}
export async function saveSettings(patch) {
    cachedSettings = await api('/studio/settings', { method: 'POST', body: { patch } });
    window.dispatchEvent(new CustomEvent('agentrp:settings', { detail: cachedSettings }));
    return cachedSettings;
}

// ---------------------------------------------------------------- prompts

const promptCache = new Map();
/** Current text of prompt `id` (user override → factory file). Cached per page; `invalidatePrompt` on edit. */
export async function prompt(id) {
    if (promptCache.has(id)) return promptCache.get(id);
    const j = await api('/studio/prompts/get?id=' + encodeURIComponent(id));
    promptCache.set(id, j.text);
    return j.text;
}
export function invalidatePrompt(id) { if (id) promptCache.delete(id); else promptCache.clear(); }

/** System prompt = core principle + module prompt, with ST macros substituted. */
export async function systemPrompt(id, extra = '') {
    const c = ctx();
    const body = await prompt(id);
    const text = `${await corePrinciple()}\n\n${body}${extra ? '\n\n' + extra : ''}`;
    return c.substituteParams ? c.substituteParams(text) : text;
}

// ---------------------------------------------------------------- model calls

/** Full error text: Luker/ST wrap the real failure as `new Error('API request failed', { cause })`; unwrap it. */
export function errText(e) {
    const parts = [];
    for (let x = e, n = 0; x && n < 5; x = x.cause, n++) {
        const m = x?.name === 'TimeoutError' ? '模型超时' : String(x?.message || x || '').trim();
        if (m && !parts.includes(m)) parts.push(m);
        if (typeof x !== 'object') break;
    }
    return parts.join(' ← ') || String(e);
}
/** Transient network failure (connection reset / relay hiccup / 5xx gateway / generic wrapped request failure), worth one retry. */
export function isTransient(e) {
    for (let x = e, n = 0; x && n < 5; x = x.cause, n++) if (x?.name === 'AbortError' || x?.name === 'TimeoutError') return false;
    const m = errText(e);
    return /API request failed|request to .* failed|fetch failed|network|ECONNRESET|socket hang up|ETIMEDOUT|EAI_AGAIN|Bad Gateway|Gateway Time|Service Unavailable|overloaded|rate limit|\b(429|50[0234])\b|empty (response|result)|prohibited_content|content_filter/i.test(m);
}
/** Run `fn` once more after a short pause when it fails with a transient network error. */
export async function withRetry(fn, { signal, tries = 2, delayMs = 2500 } = {}) {
    for (let i = 0; ; i++) {
        try { return await fn(); } catch (e) {
            if (i + 1 >= tries || !isTransient(e) || signal?.aborted) throw e;
            await new Promise(r => setTimeout(r, delayMs * (i + 1)));
        }
    }
}

/** Profile id → name (for the log). */
export function profileName(id) {
    if (!id) return '主连接';
    try { return ctx()?.extensionSettings?.connectionManager?.profiles?.find(p => p.id === id)?.name || id; } catch { return id; }
}
/** Wrap one model request with a log entry: role, connection, duration, prompt / reply size, error. */
export async function loggedCall(role, profileId, messages, fn) {
    const t0 = Date.now();
    const promptChars = (messages || []).reduce((n, m) => n + String(m?.content ?? '').length, 0);
    try {
        const out = await fn();
        const text = typeof out === 'string' ? out : (out?.content ?? '');
        writeLog(text.trim() ? 'info' : 'warn', 'model', `${role}：${text.trim() ? '成功' : '空回复'}`, { role, profile: profileName(profileId), ms: Date.now() - t0, promptChars, replyChars: text.length, detail: text.trim() ? undefined : '模型返回了空内容' });
        return out;
    } catch (e) {
        writeLog('error', 'model', `${role}：失败`, { role, profile: profileName(profileId), ms: Date.now() - t0, promptChars, detail: errText(e) });
        throw e;
    }
}

/** Calls the connection profile configured for `role` (or the main connection). Returns plain text. */
export async function callRole(role, messages, opts = {}) {
    return withRetry(() => callRoleOnce(role, messages, opts), { signal: opts.signal });
}
async function callRoleOnce(role, messages, opts = {}) {
    const s = await settings();
    return loggedCall(role, s.roles?.[role]?.profile || '', messages, () => callRoleRaw(role, messages, opts));
}
async function callRoleRaw(role, messages, { maxTokens, signal, json = false } = {}) {
    const c = ctx();
    const s = await settings();
    const profileId = s.roles?.[role]?.profile || '';
    const max = Number(maxTokens || s.roles?.[role]?.maxTokens) || 8192;
    const caller = `agentrp:${role}`;
    // Hard timeout so one hung request can't block the serial post-floor queue forever.
    const timeoutMs = Math.max(30, Math.min(900, Number(s.roles?.[role]?.timeoutSec) || 180)) * 1000;
    signal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)].filter(Boolean));
    if (profileId) {
        const { ConnectionManagerRequestService } = await (await import('./base.js')).stShared();
        const r = await ConnectionManagerRequestService.sendRequest(profileId, messages, max, { stream: false, signal, extractData: true, includePreset: false }, { dshrp_caller: caller });
        return typeof r === 'string' ? r : (r?.content ?? '');
    }
    const cs = c.chatCompletionSettings;
    const r = await c.ChatCompletionService.processRequest({
        stream: false, messages, max_tokens: max,
        model: c.getChatCompletionModel?.() ?? cs.custom_model,
        chat_completion_source: cs.chat_completion_source,
        custom_url: cs.custom_url, reverse_proxy: cs.reverse_proxy, proxy_password: cs.proxy_password,
        custom_include_headers: cs.custom_include_headers, custom_include_body: cs.custom_include_body, custom_exclude_body: cs.custom_exclude_body,
        temperature: cs.temp_openai, dshrp_caller: caller,
        ...(json && /openai|custom|deepseek/.test(cs.chat_completion_source) ? {} : {}),
    }, {}, true, signal);
    return typeof r === 'string' ? r : (r?.content ?? '');
}

/** Extract the first complete JSON object/array from model text. */
export function parseJsonLoose(text) {
    const src = String(text ?? '').trim();
    const fenced = src.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1] : src;
    try { return JSON.parse(body); } catch { /* fall through */ }
    const start = body.search(/[[{]/);
    if (start < 0) throw new Error('模型没有返回 JSON');
    const open = body[start], close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < body.length; i++) {
        const ch = body[i];
        if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === open) depth++;
        else if (ch === close && --depth === 0) return JSON.parse(body.slice(start, i + 1));
    }
    throw new Error('模型返回的 JSON 不完整');
}

/** callRole + JSON parse; one repair round on parse/validate failure. `validate(obj)` may throw. */
export async function callRoleJson(role, messages, { validate, ...opts } = {}) {
    // Reasoning models spend part of max_tokens on thinking; JSON roles get headroom so the object isn't cut off.
    const s = await settings();
    opts.maxTokens = Math.max(Number(opts.maxTokens) || 0, Number(s.roles?.[role]?.maxTokens) || 8192, 16000);
    const first = await callRole(role, messages, { ...opts, json: true });
    try {
        const obj = parseJsonLoose(first);
        validate?.(obj);
        return obj;
    } catch (e) {
        console.warn(LOG, role, 'JSON 解析/校验失败，修复一次：', e.message);
        const truncated = /不完整/.test(e.message);
        const ask = truncated
            ? '上面的 JSON 被截断了。请重新输出一个完整、合法的 JSON 对象：内容更精简（每个字段写短句、只保留最重要的条目），不要任何解释或代码围栏，不要长时间思考。'
            : `上面的输出无法使用：${e.message}。只重新输出一个完整、合法的 JSON 对象，不要任何解释或代码围栏。`;
        // Don't resend a huge broken answer; its head is enough context.
        const repaired = await callRole(role, [...messages, { role: 'assistant', content: String(first).slice(0, 4000) }, { role: 'user', content: ask }], { ...opts, json: true });
        const obj = parseJsonLoose(repaired);
        validate?.(obj);
        return obj;
    }
}

// ---------------------------------------------------------------- per-floor state

/** Nearest committed AgentRP state at or before message `index` (AI floors only). */
export function stateAt(index) {
    const chat = ctx().chat;
    for (let i = Math.min(index, chat.length - 1); i >= 0; i--) {
        const st = chat[i]?.extra?.agentrp?.state;
        if (st && typeof st === 'object') return { index: i, state: st };
    }
    return { index: -1, state: {} };
}
export function latestState() { return stateAt(ctx().chat.length - 1); }

/**
 * Trim what is persisted per floor (state is stored on every AI floor and mirrored per swipe):
 * cap knowledge lists, drop empty strings and bookkeeping that the prompts never read.
 */
export function compactState(st) {
    const out = { ...st };
    const clean = (o) => { for (const k of Object.keys(o)) if (o[k] === '' || o[k] === null || (Array.isArray(o[k]) && !o[k].length)) delete o[k]; return o; };
    if (out.ecology) {
        out.ecology = {
            ...out.ecology,
            actors: (out.ecology.actors || []).slice(0, 40).map(a => clean({ ...a, knows: (a.knows || []).slice(-6) })),
            events: (out.ecology.events || []).slice(-30).map(e => clean({ ...e })),
            places: (out.ecology.places || []).slice(0, 15),
        };
    }
    if (out.world?.modules) {
        const modules = {};
        for (const [k, m] of Object.entries(out.world.modules)) modules[k] = { ...m, records: (m.records || []).slice(0, 14).map(r => clean({ ...r, knownBy: (r.knownBy || []).slice(0, 6) })) };
        out.world = { ...out.world, modules };
    }
    return out;
}

/** Cheap stable hash of a floor's narrative (detects edits / continue / a different swipe text). */
export function textHash(s) {
    let h = 2166136261;
    const t = String(s || '');
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
}

/**
 * Identity of "this floor, this swipe, this text, in this chat". Captured when post-floor work starts and checked
 * before every write, so late results never land on another chat / swipe / a deleted-and-replaced floor.
 */
export function floorToken(id) {
    const c = ctx();
    const msg = c.chat[id];
    return { id, msg, chatId: c.getCurrentChatId?.() ?? '', swipeId: msg?.swipe_id ?? 0, hash: textHash(narrativeOf(msg?.mes)) };
}
export function tokenValid(tok) {
    if (!tok) return true;
    const c = ctx();
    const msg = c.chat[tok.id];
    return !!msg && msg === tok.msg && (c.getCurrentChatId?.() ?? '') === tok.chatId && (msg.swipe_id ?? 0) === tok.swipeId;
}
export class StaleFloorError extends Error { constructor() { super('楼层已切换/重抽/删除，放弃写入'); this.name = 'StaleFloorError'; } }
export function assertToken(tok) { if (!tokenValid(tok)) throw new StaleFloorError(); }

/** Merge `patch` into message `index`'s state (top-level keys replace). Saves the chat. */
export async function putState(index, patch, { save = true, token } = {}) {
    assertToken(token);
    const c = ctx();
    const msg = c.chat[index];
    if (!msg) throw new Error('楼层不存在');
    msg.extra = msg.extra || {};
    msg.extra.agentrp = msg.extra.agentrp || {};
    const base = msg.extra.agentrp.state || stateAt(index - 1).state || {};
    msg.extra.agentrp.state = compactState({ ...base, ...patch, rev: (Number(base.rev) || 0) + 1, at: Date.now() });
    mirrorToSwipe(msg);
    if (save) await c.saveChat();
    window.dispatchEvent(new CustomEvent('agentrp:state', { detail: { index } }));
    return msg.extra.agentrp.state;
}

/**
 * ST restores `extra` from `swipe_info[swipe_id].extra` when switching swipes; keep our data on the active swipe
 * so each swipe carries its own world/ecology/theater record (reroll → own state, swipe back → old state).
 */
export function mirrorToSwipe(msg) {
    const info = Array.isArray(msg?.swipe_info) && Number.isInteger(msg.swipe_id) ? msg.swipe_info[msg.swipe_id] : null;
    if (!info || typeof info !== 'object') return;
    info.extra = info.extra && typeof info.extra === 'object' ? info.extra : {};
    info.extra.agentrp = structuredClone(msg.extra?.agentrp ?? {});
}

/** Serialise read-modify-write of a floor's `mes` (formatter, theaters). */
const floorLocks = new Map();
export function withFloorLock(id, fn) {
    const prev = floorLocks.get(id) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    floorLocks.set(id, tail);
    tail.then(() => { if (floorLocks.get(id) === tail) floorLocks.delete(id); });
    return run;
}

// ---------------------------------------------------------------- chat-scoped docs (outline, room)

export function chatDoc(key) {
    const md = ctx().chatMetadata || {};
    return md[key];
}
export async function putChatDoc(key, value, { chatId } = {}) {
    const c = ctx();
    if (chatId !== undefined && (c.getCurrentChatId?.() ?? '') !== chatId) throw new StaleFloorError();
    c.chatMetadata[key] = value;
    await (c.saveMetadata?.() ?? c.saveChat());
    window.dispatchEvent(new CustomEvent('agentrp:chatdoc', { detail: { key } }));
}

// ---------------------------------------------------------------- re-render a floor

/**
 * Redraw floor `id` after AgentRP changed its text, then tell other plugins it changed. updateMessageBlock replaces
 * the message DOM, which throws away iframes that front-end plugins (TavernHelper / JS-Slash-Runner status panels,
 * diaries…) had rendered into it; they only re-render on MESSAGE_UPDATED, so without it the raw HTML code block
 * stays on screen until the page is refreshed.
 */
export function rerenderFloor(id, msg) {
    const c = ctx();
    try { c.updateMessageBlock?.(id, msg ?? c.chat[id]); } catch { /* render best effort */ }
    try { if (c.eventTypes?.MESSAGE_UPDATED) void c.eventSource.emit(c.eventTypes.MESSAGE_UPDATED, id); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- pipeline log (本轮 page)

const runLog = [];
/** Record a pipeline step for the 本轮 page. `entry` = { step, status: 'run'|'ok'|'skip'|'fail', detail?, ms?, floor? } */
export function logStep(entry) {
    const e = { at: Date.now(), ...entry };
    const i = runLog.findIndex(x => x.step === e.step && x.floor === e.floor && x.status === 'run');
    if (i >= 0 && e.status !== 'run') runLog[i] = { ...runLog[i], ...e, ms: e.ms ?? (e.at - runLog[i].at) };
    else runLog.push(e);
    if (runLog.length > 300) runLog.splice(0, runLog.length - 300);
    // Card prep is cached and runs on every chat open: only log real work or failures.
    // Card prep runs on every chat open and is normally served from cache: log only failures (real model work
    // shows up as model-call entries anyway).
    const quietPrep = /^卡预备/.test(e.step) && e.status !== 'fail';
    if (e.status !== 'run' && !quietPrep) writeLog(e.status === 'fail' ? 'error' : 'info', 'step', `${e.step}：${{ ok: '完成', skip: '跳过', fail: '失败' }[e.status] || e.status}`, { floor: e.floor, ms: e.ms ?? (i >= 0 ? runLog[i].ms : undefined), detail: e.detail });
    window.dispatchEvent(new CustomEvent('agentrp:log', { detail: e }));
}
export function getRunLog() { return runLog.slice(); }

/** Wrap an async step with run/ok/fail logging. Never throws when `soft`. */
export async function step(name, floor, fn, { soft = true } = {}) {
    logStep({ step: name, floor, status: 'run' });
    const t0 = Date.now();
    try {
        const out = await fn();
        logStep({ step: name, floor, status: out === undefined || out === null ? 'skip' : 'ok', ms: Date.now() - t0, detail: typeof out === 'object' && out?.summary ? out.summary : undefined });
        return out;
    } catch (e) {
        if (e?.name === 'StaleFloorError' || (e?.name === 'AbortError' && !/timed out|timeout/i.test(e?.message || '')) || /aborted a request/i.test(e?.message || '')) {
            logStep({ step: name, floor, status: 'skip', ms: Date.now() - t0, detail: e.message });
            return null;
        }
        logStep({ step: name, floor, status: 'fail', ms: Date.now() - t0, detail: errText(e) });
        console.warn(LOG, name, e);
        if (!soft) throw e;
        return null;
    }
}

// ---------------------------------------------------------------- background queue

// Lanes: post-floor work runs in order on 'floor'; per-card preparation runs on its own lane so a slow card prep
// never delays world/ecology of the floors being played.
const lanes = new Map();
let pending = 0;
const laneOf = (name) => (String(name).startsWith('cardprep') ? 'card' : 'floor');
/** Serial background queue (per lane). Returns the task promise. */
export function queue(name, fn) {
    const lane = laneOf(name);
    pending++;
    window.dispatchEvent(new CustomEvent('agentrp:queue', { detail: { pending } }));
    const run = (lanes.get(lane) || Promise.resolve()).then(fn).catch(e => console.warn(LOG, 'queue', name, e)).finally(() => {
        pending--;
        window.dispatchEvent(new CustomEvent('agentrp:queue', { detail: { pending } }));
    });
    lanes.set(lane, run);
    return run;
}
export const queuePending = () => pending;
export const queueIdle = () => Promise.all([...lanes.values()]);

// ---------------------------------------------------------------- text helpers

/**
 * Output tags of the user's theater templates (set by theater.js whenever its settings load or change), so their
 * blocks never count as story text, whatever the templates are called.
 */
const theaterTags = new Set();
export function setTheaterTags(tags) { theaterTags.clear(); for (const t of tags || []) if (/^[\w-]+$/.test(t)) theaterTags.add(t); }

/** Plain narrative of a message: strips think/planning blocks, HTML, theater blocks and common status / plugin tags. */
export function narrativeOf(mes, { keepTags = [] } = {}) {
    let t = String(mes || '');
    t = t.replace(/<(think|thinking|[a-z_]*planning~?|tucao|dm_set|disclaimer|UpdateVariable|JSONPatch|StatusPlaceHolderImpl|Analysis)[^>]*>[\s\S]*?<\/\1[^>]*>/gi, '');
    const extra = [...theaterTags].join('|');
    t = t.replace(new RegExp(`<(action_options|options|Small_theater|calendar|image|imageTag${extra ? '|' + extra : ''})>[\\s\\S]*?<\\/\\1>`, 'gi'), (m, tag) => keepTags.includes(tag) ? m : '');
    const content = t.match(/<content>([\s\S]*?)<\/content>/i);
    if (content) t = content[1];
    return t.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** Last `n` floors as compact text for prompts. */
export function recentStory(n = 4, { upTo, maxChars = 12000 } = {}) {
    const c = ctx();
    const end = upTo ?? c.chat.length - 1;
    const out = [];
    for (let i = end; i >= 0 && out.length < n * 2; i--) {
        const m = c.chat[i];
        if (!m || m.is_system) continue;
        const text = m.is_user ? (m.extra?.agentrp?.director?.input ?? m.mes) : narrativeOf(m.mes);
        if (!text.trim()) continue;
        out.unshift(`【${m.is_user ? '用户' : '正文'}·第${i}楼】\n${text.trim()}`);
    }
    let s = out.join('\n\n');
    if (s.length > maxChars) s = '…' + s.slice(-maxChars);
    return s;
}

export function charInfo() {
    const c = ctx();
    const ch = c.characters?.[c.characterId];
    return { avatar: ch?.avatar || '', name: ch?.name || c.name2 || '', description: ch?.data?.description || ch?.description || '', user: c.name1 || '', persona: String(c.powerUserSettings?.persona_description || '').slice(0, 3000) };
}

export function esc(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }
