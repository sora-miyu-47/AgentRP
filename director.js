// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 导演 · 浏览器运行时（PLAN.md §7.3）。
//
// 开启 agent 模式后，在 GENERATION_AFTER_COMMANDS 拦截正常发送：
//   1. 用当前导演预设（数据库插件 plot-preset 原样）拼独立请求，调用户选定的连接配置；
//   2. 取标签，按 finalSystemDirective 生成「最终指令」，改写本轮用户楼层 mes（原文另存）；
//   3. 存档写 qrf_plot / qrf_plot_tasks / qrf_plot_preset（与数据库插件、Luker 互通）；
//   4. 正文预设原流程照常装配发送，一字不改。
// 重抽（swipe/regenerate）默认复用本楼导演结果；楼层按钮「重新导演」可强制重跑。
// 关闭 agent 模式时本模块不做任何事 → 与 Luker 一致。
import * as core from './director-core.js';
import { directorMaterials } from './pipeline.js';
import { slot } from './slots.js';

const LOG = '[AgentRP·导演]';
const state = { settings: null, presetCache: new Map(), busy: false, forceReuse: false };

const ctx = () => globalThis.SillyTavern?.getContext?.();
const headers = () => ctx().getRequestHeaders();

async function api(path, { method = 'GET', body } = {}) {
    const { route } = await import('./backend.js');
    return route(method, path, body);
}

export async function loadSettings() {
    state.settings = await api('/settings');
    return state.settings;
}
export function getSettings() { return state.settings; }
export async function saveSettings(patch) {
    state.settings = await api('/settings', { method: 'POST', body: { patch } });
    return state.settings;
}

async function loadPreset(name) {
    const d = await api('/directors/get?name=' + encodeURIComponent(name));
    // Cache by savedAt so a re-import (update) is picked up on the next turn.
    const hit = state.presetCache.get(name);
    if (hit && hit.savedAt === d.savedAt) return hit.preset;
    const preset = core.normalizePreset(d.preset);
    state.presetCache.set(name, { savedAt: d.savedAt, preset });
    return preset;
}

// ---------------------------------------------------------------- host data

/** Character + chat world books the plugin scans in 'character' source mode. */
async function characterBooks(c) {
    const names = new Set();
    const ch = c.characters?.[c.characterId];
    const primary = ch?.data?.extensions?.world;
    if (primary) names.add(primary);
    try {
        const fn = c.getCharaFilename?.(c.characterId) ?? ch?.avatar?.replace(/\.[^.]+$/, '');
        for (const b of c.getCharaAuxWorlds?.(fn) ?? []) names.add(b);
    } catch { /* aux worlds optional */ }
    const chatBook = c.chatMetadata?.world_info;
    if (chatBook) names.add(chatBook);
    return [...names];
}

async function readBooks(c, names) {
    const out = {};
    for (const n of names) {
        try { const w = await c.loadWorldInfo(n); out[n] = w?.entries ? Object.values(w.entries) : []; } catch { out[n] = []; }
    }
    return out;
}

/** $5: the 纪要索引 world-book export if present, else the database plugin's tables. */
async function summaryIndex(c, books) {
    for (const entries of Object.values(books)) {
        const hit = entries.find(e => { const cm = String(e?.comment || '').trim(); return cm.endsWith('TavernDB-ACU-CustomExport-纪要索引'); });
        if (hit?.content) return hit.content;
    }
    const tables = globalThis.AutoCardUpdaterAPI?.exportTableAsJson?.() ?? globalThis.parent?.AutoCardUpdaterAPI?.exportTableAsJson?.();
    if (tables && typeof tables === 'object' && Object.keys(tables).length) {
        return core.summaryIndexFromTables(tables) ?? core.outlineFromTables(tables);
    }
    return '纪要索引：当前未加载到数据库数据。';
}

async function renderEjs(text) {
    const E = globalThis.EjsTemplate;
    if (!E?.evalTemplate) return text;
    try {
        const env = await E.prepareContext();
        try { const m = globalThis.Mvu?.getMvuData?.({ type: 'message', message_id: 'latest' }); if (m?.stat_data) env.mvu = m.stat_data; } catch { /* optional */ }
        return await E.evalTemplate(text, env);
    } catch (e) { console.warn(LOG, 'EJS 渲染失败，使用原文', e); return text; }
}

// ---------------------------------------------------------------- model call

/** Calls the user's chosen connection profile (or the current main connection when unset). */
async function callModel(messages, signal) {
    const { withRetry, loggedCall } = await import('./sdk.js');
    return withRetry(() => loggedCall('director', state.settings?.connectionProfile || '', messages, () => callModelOnce(messages, signal)), { signal });
}
async function callModelOnce(messages, signal) {
    const c = ctx();
    const profileId = state.settings?.connectionProfile;
    const maxTokens = Number(state.settings?.maxTokens) || 8192;
    const marker = { agentrp_caller: 'director' };
    if (profileId) {
        const { ConnectionManagerRequestService } = await (await import('./base.js')).stShared();
        const r = await ConnectionManagerRequestService.sendRequest(profileId, messages, maxTokens, { stream: false, signal, extractData: true, includePreset: false }, { dshrp_caller: 'director', ...marker });
        return typeof r === 'string' ? r : (r?.content ?? '');
    }
    // Main connection: same source/url/model/secret as the chat, but our own messages.
    const s = c.chatCompletionSettings;
    const r = await c.ChatCompletionService.processRequest({
        stream: false, messages, max_tokens: maxTokens,
        model: c.getChatCompletionModel?.() ?? s.custom_model,
        chat_completion_source: s.chat_completion_source,
        custom_url: s.custom_url, reverse_proxy: s.reverse_proxy, proxy_password: s.proxy_password,
        custom_include_headers: s.custom_include_headers, custom_include_body: s.custom_include_body, custom_exclude_body: s.custom_exclude_body,
        temperature: s.temp_openai, dshrp_caller: 'director',
    }, {}, true, signal);
    return typeof r === 'string' ? r : (r?.content ?? '');
}

// ---------------------------------------------------------------- run

/**
 * Run the director for `userInput`. Returns { finalMessage, raw, results } or null when skipped/failed.
 * `anchorIndex` = index of the user message being directed (history lookup stops before it).
 */
export async function runDirector(userInput, { anchorIndex = null, signal } = {}) {
    const s = state.settings;
    if (!s?.director) throw new Error('未选择导演预设');
    const c = ctx();
    const preset = await loadPreset(s.director);
    const chat = c.chat;
    const view = anchorIndex === null ? chat : chat.slice(0, anchorIndex + 1);
    const books = preset.worldbookEnabled
        ? await readBooks(c, preset.worldbookSource === 'manual' ? preset.manualWorldbooks : await characterBooks(c))
        : {};
    const shared = core.buildSharedContext(preset, {
        chat: view, userInput, summaryIndex: await summaryIndex(c, books),
        persona: c.powerUserSettings?.persona_description || '',
        charDesc: c.characters?.[c.characterId]?.data?.description || c.characters?.[c.characterId]?.description || '',
        presetName: preset.name, hasExistingUserMessage: anchorIndex !== null,
    });
    // $1 scan text: last contextTurnCount messages (+ user input + {{tag}} trigger text), like the plugin.
    const turns = Number.isFinite(preset.contextTurnCount) ? Math.max(1, Math.trunc(preset.contextTurnCount)) : 3;
    const recent = view.filter(m => !m?._qrf_plot_pending_placeholder).slice(-turns).map(m => m.mes || '').join('\n');

    const history = core.tagMapFromText(shared.lastPlotContent);
    // AgentRP studio materials (outline / world / ecology / curated cards). Placeholders win; otherwise the block is
    // inserted right after the segment holding the 模组信息 (worldbook) context, else before the last segment.
    let studio = { text: '', curated: null };
    try { studio = await directorMaterials(userInput, { floor: anchorIndex ?? chat.length, signal }); } catch (e) { if (signal?.aborted) throw e; console.warn(LOG, '工作室材料准备失败', e); }
    const results = [];
    let relay = new Map();
    const stages = [...new Set(preset.tasks.map(t => t.stage))].sort((a, b) => a - b);
    for (const stage of stages) {
        const tasks = preset.tasks.filter(t => t.stage === stage);
        const done = await Promise.all(tasks.map(async (task) => {
            const trigger = core.taskTriggerText(task, shared.lastPlotContent, relay);
            let wb = core.worldbookContent(books, { scanText: [`${recent}\n${userInput || ''}`, trigger].filter(Boolean).join('\n'), enabledEntries: preset.enabledEntries });
            if (wb) wb = core.applyRandomTags(await renderEjs(wb));
            const messages = injectStudio(await core.renderTaskMessages(task, shared, { ejs: renderEjs, worldbook: wb, relay, history }), studio.text);
            if (!messages.length) return { taskId: task.id, taskName: task.name, success: false, error: '任务未生成任何有效提示词消息。', stage, order: task.order };
            let lastErr = '';
            for (let attempt = 0; attempt < task.maxRetries; attempt++) {
                signal?.throwIfAborted?.();
                try {
                    const text = String(await callModel(messages, signal) ?? '');
                    if (task.minLength > 0 && text.length < task.minLength) console.warn(LOG, `任务「${task.name}」回复长度不足（${text.length} < ${task.minLength}），保留并继续`);
                    const tags = core.extractTags(text, task.extractTags, task.extractInjectTags);
                    return { taskId: task.id, taskName: task.name, success: true, rawResponse: text, ...tags, stage, order: task.order };
                } catch (e) {
                    if (signal?.aborted) throw e;
                    lastErr = e?.message || String(e);
                    console.warn(LOG, `第 ${attempt + 1} 次调用失败：`, lastErr);
                    if (attempt < task.maxRetries - 1) await new Promise(r => setTimeout(r, 5000));
                }
            }
            return { taskId: task.id, taskName: task.name, success: false, error: lastErr || 'API 调用失败且已耗尽重试次数。', apiRetriesExhausted: true, stage, order: task.order };
        }));
        results.push(...done);
        if (done.some(r => r.apiRetriesExhausted)) return { failed: true, error: done.find(r => r.apiRetriesExhausted).error, results };
        relay = core.aggregateTags(results.filter(r => r.success)).aggregated;
    }
    const ok = results.filter(r => r.success);
    if (!ok.length) return { failed: true, error: results[0]?.error || '没有成功的导演任务', results };
    const { aggregated, injectOnlyTagNames } = core.aggregateTags(ok);
    let directive = preset.finalSystemDirective;
    directive = core.applyRandomTags(shared.performReplacements(await renderEjs(directive)));
    const finalMessage = core.buildFinalMessage(directive, ok, aggregated, injectOnlyTagNames);
    return { finalMessage, raw: core.rawFallbackText(ok), results: ok, presetName: preset.name, tags: Object.fromEntries(aggregated), curated: studio.curated };
}

/** Put the studio block into the director request: {{大纲}}/{{生态}}/{{素材}}/{{agentrp}} placeholders, else after 模组信息. */
export function injectStudio(messages, text) {
    if (!text) return messages.map(m => ({ ...m, content: m.content.replace(/\{\{(大纲|生态|世界|素材|agentrp)\}\}/g, '') }));
    let placed = false;
    const out = messages.map(m => {
        if (!/\{\{(大纲|生态|世界|素材|agentrp)\}\}/.test(m.content)) return m;
        const content = m.content.replace(/\{\{(大纲|生态|世界|素材|agentrp)\}\}/, () => (placed ? '' : (placed = true, text))).replace(/\{\{(大纲|生态|世界|素材|agentrp)\}\}/g, '');
        return { ...m, content };
    });
    if (placed) return out;
    let at = out.findIndex(m => /模组信息已结束|<\/Information>|worldbook_context/.test(m.content));
    if (at < 0) at = Math.max(0, out.length - 2);
    out.splice(at + 1, 0, { role: 'system', content: text });
    return out;
}

/** Write the director result onto the user message exactly like the database plugin does. */
function applyToUserMessage(msg, input, out) {
    msg.qrf_plot = out.raw;
    msg.qrf_plot_preset = out.presetName;
    msg.qrf_plot_tasks = msg.qrf_plot_tasks && typeof msg.qrf_plot_tasks === 'object' ? msg.qrf_plot_tasks : {};
    for (const r of out.results) if (r.taskId && r.rawResponse?.trim()) msg.qrf_plot_tasks[r.taskId] = r.rawResponse.trim();
    msg.extra = msg.extra || {};
    msg.extra.agentrp = { ...(msg.extra.agentrp || {}), director: { input, preset: out.presetName, at: Date.now(), tags: out.tags, curated: out.curated?.picks || [] } };
    msg.mes = out.finalMessage;
    msg._plot_processed = true;
}

// ---------------------------------------------------------------- generation hook

function toast(kind, text) { try { globalThis.toastr?.[kind]?.(text, 'AgentRP 导演'); } catch { /* ignore */ } }

async function onAfterCommands(type, params, dryRun) {
    if (dryRun || !state.settings?.enabled || !state.settings?.director) return;
    if (type === 'quiet' || type === 'impersonate' || type === 'continue' || params?.automatic_trigger || params?.quiet_prompt) return;
    const c = ctx();
    if (c.groupId) return; // v1: single-character chats only
    if (state.busy) return;
    const chat = c.chat;
    const isRetry = type === 'regenerate' || type === 'swipe';
    let input, target = null;
    if (isRetry) {
        // The user message that this AI turn answers.
        let i = chat.length - 1;
        if (type === 'swipe' && !chat[i]?.is_user) i -= 1;
        while (i >= 0 && !chat[i]?.is_user) i--;
        if (i < 0) return;
        target = i;
        const prev = chat[i].extra?.agentrp?.director;
        // 「仅重写正文」: one-shot reuse of this turn's director result, whatever the reuse setting says.
        if (state.forceReuse) { state.forceReuse = false; if (!chat[i].extra?.agentrp?.redirect) return; }
        if (prev && state.settings.reuseOnSwipe !== false && !chat[i].extra?.agentrp?.redirect) return; // reuse: mes already holds the directive
        input = prev?.input ?? chat[i].mes;
    } else {
        input = String(document.getElementById('send_textarea')?.value ?? '');
        if (!input.trim()) return;
    }
    state.busy = true;
    const stopEl = document.getElementById('mes_stop');
    const prevStop = stopEl?.style.display;
    if (stopEl) stopEl.style.display = 'flex';
    showStatus('导演中…');
    const t0 = Date.now();
    // Stop button (forced visible above) must cancel the director too.
    const ac = new AbortController();
    const onStop = () => ac.abort(new DOMException('用户停止', 'AbortError'));
    c.eventSource.on(c.eventTypes.GENERATION_STOPPED, onStop);
    const signal = params?.signal ? AbortSignal.any([params.signal, ac.signal]) : ac.signal;
    try {
        const out = await runDirector(input, { anchorIndex: target, signal });
        if (!out || out.failed) { toast('warning', `导演未完成（${out?.error || '未知原因'}），按原输入继续发送。`); return; }
        if (target === null) {
            // Fresh send: the host creates the user message from the original textarea text (regex/macros
            // applied as usual); MESSAGE_SENT then swaps mes for the directive verbatim — same as the
            // database plugin, which writes message.mes directly and never routes it through the textarea.
            pendingApply = { input, out, at: Date.now(), chatId: c.getCurrentChatId?.() ?? '' };
        } else {
            const msg = chat[target];
            applyToUserMessage(msg, input, out);
            if (msg.extra?.agentrp) delete msg.extra.agentrp.redirect;
            await c.saveChat();
            (await import('./sdk.js')).rerenderFloor(target, msg);
        }
        console.info(LOG, `完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        showStatus(out.tags);
    } catch (e) {
        if (e?.name === 'AbortError') throw e;
        console.error(LOG, e);
        toast('error', `导演出错：${e?.message || e}，按原输入继续发送。`);
    } finally {
        state.busy = false;
        c.eventSource.removeListener?.(c.eventTypes.GENERATION_STOPPED, onStop);
        if (stopEl) stopEl.style.display = prevStop ?? '';
    }
}

let pendingApply = null;
async function onMessageSent(id) {
    if (!pendingApply) return;
    const c = ctx();
    const msg = c.chat[id];
    if (!msg?.is_user) return;
    const { input, out, at, chatId } = pendingApply;
    pendingApply = null;
    // Only the message this directive was made for: same chat, same text, sent right after the director ran.
    if ((c.getCurrentChatId?.() ?? '') !== chatId || Date.now() - at > 120000) return;
    const norm = (t) => String(t || '').replace(/\s+/g, '');
    const a = norm(msg.mes), b = norm(input);
    if (b && a !== b && !a.includes(b.slice(0, 40)) && !b.includes(a.slice(0, 40))) return;
    applyToUserMessage(msg, input, out);
    (await import('./sdk.js')).rerenderFloor(id, msg);
    await c.saveChat();
}

// ---------------------------------------------------------------- status bar (#dshrp-status-top)

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch])); }
function showStatus(tagsOrText) {
    const el = slot('top');
    if (!el) return;
    if (typeof tagsOrText === 'string') { el.innerHTML = `<span class="dshrp-chip">🎬 ${esc(tagsOrText)}</span>`; return; }
    const sceneRaw = [].concat(tagsOrText?.scene ?? []).join('\n');
    const pick = (k) => (sceneRaw.match(new RegExp(`${k}[：:]\\s*([^\\n]+)`)) || [])[1]?.trim();
    const chips = [];
    const day = pick('Day'), place = pick('地点'), weather = pick('天气');
    if (day) chips.push(`🕰 ${day}`);
    if (place) chips.push(`📍 ${place}`);
    if (weather) chips.push(`🌤 ${weather}`);
    el.innerHTML = chips.length ? chips.map(c => `<span class="dshrp-chip" title="${esc(sceneRaw)}">${esc(c)}</span>`).join('') : '';
}

function refreshStatusFromChat() {
    const c = ctx();
    if (!state.settings?.enabled) { const el = slot('top'); if (el) el.innerHTML = ''; return; }
    for (let i = c.chat.length - 1; i >= 0; i--) {
        const d = c.chat[i]?.extra?.agentrp?.director;
        if (d?.tags) { showStatus(d.tags); return; }
        if (c.chat[i]?.qrf_plot) { showStatus(Object.fromEntries(core.tagMapFromText(c.chat[i].qrf_plot))); return; }
    }
    showStatus('');
}

// ---------------------------------------------------------------- per-message "重新导演"

export async function redirectAndRegenerate() {
    const c = ctx();
    let i = c.chat.length - 1;
    while (i >= 0 && !c.chat[i]?.is_user) i--;
    if (i < 0) return;
    const m = c.chat[i];
    m.extra = m.extra || {};
    m.extra.agentrp = { ...(m.extra.agentrp || {}), redirect: true };
    await c.saveChat();
    await c.generate('regenerate');
}

/** Resolve once the host is no longer generating (or after `maxMs`). */
function waitForGeneration(maxMs = 30 * 60 * 1000) {
    const c = ctx();
    const busy = () => !!document.body.dataset.generating;
    return new Promise((resolve) => {
        const t0 = Date.now();
        const done = () => { clearInterval(iv); c.eventSource.removeListener?.(c.eventTypes.GENERATION_ENDED, done); resolve(); };
        const iv = setInterval(() => { if ((!busy() && Date.now() - t0 > 1500) || Date.now() - t0 > maxMs) done(); }, 500);
        try { c.eventSource.on(c.eventTypes.GENERATION_ENDED, () => setTimeout(done, 1200)); } catch { /* polling is enough */ }
    });
}

/**
 * 仅重写正文: keep this turn's director plan (already stored in the user message) and only regenerate the reply
 * as a new swipe; the post-floor pipeline (formats, theaters, world, ecology, grand) then runs on the new text as
 * usual. The previous reply stays in the left swipe.
 */
export async function rewriteReplyOnly() {
    const c = ctx();
    const id = c.chat.length - 1;
    const msg = c.chat[id];
    if (!msg || msg.is_user || msg.is_system) throw new Error('最新一楼不是 AI 回复');
    if (document.body.dataset.generating) throw new Error('正在生成中，等这一轮结束再试');
    let u = id - 1;
    while (u >= 0 && !c.chat[u]?.is_user) u--;
    const hasPlan = u >= 0 && !!c.chat[u].extra?.agentrp?.director;
    state.forceReuse = true;
    setTimeout(() => { state.forceReuse = false; }, 15000);
    if (typeof c.swipe?.right === 'function') await c.swipe.right(null, { message: msg });
    else {
        const el = document.querySelector(`#chat .mes[mesid="${id}"] .swipe_right`);
        if (!el) { state.forceReuse = false; throw new Error('找不到这一楼的 swipe 按钮'); }
        el.click();
    }
    // Wait for the generation to actually finish, then report whether text came back. Reporting "完成" for an
    // empty reply (relay timed out, upstream refused) is what made a failed rewrite look successful.
    await waitForGeneration();
    const after = c.chat[c.chat.length - 1];
    const text = String(after?.mes ?? '').replace(/[.。·…\s]/g, '');
    if (!text) throw new Error('模型没有返回正文（接口超时、被拒绝或返回空）。原来那版仍保留在左边的 swipe 里；日志里有接口给出的原因');
    return { hasPlan, chars: String(after.mes).length };
}

function injectRewriteButton() {
    const make = () => {
        const b = document.createElement('div');
        b.className = 'mes_button mes_agentrp_rewrite fa-solid fa-pen-nib';
        b.title = 'AgentRP：仅重写正文（沿用本轮小导演，新开一个 swipe；原文保留）';
        return b;
    };
    const tpl = document.querySelector('#message_template .extraMesButtons');
    if (tpl && !tpl.querySelector('.mes_agentrp_rewrite')) tpl.prepend(make());
    document.querySelectorAll('#chat .mes .extraMesButtons').forEach(row => { if (!row.querySelector('.mes_agentrp_rewrite')) row.prepend(make()); });
}

// ---------------------------------------------------------------- init

export async function init() {
    const c = ctx();
    try { await loadSettings(); } catch (e) { console.warn(LOG, '读取设置失败', e); state.settings = { enabled: false }; }
    // First among AFTER_COMMANDS listeners so the host sees our rewritten textarea.
    c.eventSource.makeFirst(c.eventTypes.GENERATION_AFTER_COMMANDS, onAfterCommands);
    c.eventSource.makeFirst(c.eventTypes.MESSAGE_SENT, onMessageSent);
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => { pendingApply = null; refreshStatusFromChat(); injectRewriteButton(); });
    injectRewriteButton();
    document.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('.mes_agentrp_rewrite') : null;
        if (!btn) return;
        e.stopPropagation();
        const mes = btn.closest('.mes');
        const id = Number(mes?.getAttribute('mesid'));
        const c2 = ctx();
        if (mes?.getAttribute('is_user') === 'true' || id !== c2.chat.length - 1) { toast('info', '只能对最新一楼的 AI 回复使用'); return; }
        toast('info', '正文重写中…');
        rewriteReplyOnly().then(r => toast('success', `正文已重写（${r.chars} 字）`)).catch(err => toast('error', err.message || String(err)));
    }, true);
    globalThis.AgentRP = { ...(globalThis.AgentRP || {}), runDirector, redirectAndRegenerate, rewriteReplyOnly, loadSettings, saveSettings, getSettings, core };
    refreshStatusFromChat();
}
