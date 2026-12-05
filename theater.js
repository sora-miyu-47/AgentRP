// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 小剧场模块（PLAN.md §8）。取代千夜浮梦：用户自己的小剧场模板（通用 + 绑卡）
// 在正文落楼后异步生成，产出以模板自己的标签追加到楼层正文末尾，由用户已有的正则 / 卡正则渲染。
// 不受 agent 模式开关影响；失败不影响正文。
//
// 请求 = 本楼正文请求的完整 messages（共享前缀：完整预设 + 世界书 + 聊天）+ 本楼正文 + 模板指令。
// 与正文同一个模型时可命中前缀缓存。
import { applyRandomTags } from './director-core.js';
import { corePrinciple, errText, rerenderFloor, stateAt, narrativeOf, logStep, mirrorToSwipe, step, withFloorLock, floorToken, tokenValid, assertToken, recentStory, setTheaterTags } from './sdk.js';
import { afterFloor, runFormatter } from './pipeline.js';

const LOG = '[AgentRP·小剧场]';
const ctx = () => globalThis.SillyTavern?.getContext?.();
const st = { settings: null, lastPrompt: null, lastPromptAt: 0, lastPromptFloor: -1, running: new Set(), mainActive: false };

async function api(path, { method = 'GET', body } = {}) {
    const { route } = await import('./backend.js');
    return route(method, path, body);
}

export async function loadTheaterSettings() { st.settings = await api('/theater'); syncTags(); return st.settings; }
export function getTheaterSettings() { return st.settings; }
export async function saveTheaterSettings(patch) { st.settings = await api('/theater', { method: 'POST', body: { patch } }); syncTags(); return st.settings; }
function syncTags() { setTheaterTags((st.settings?.templates || []).map(outputTagOf).filter(Boolean)); }

// ---------------------------------------------------------------- pure helpers (exported for tests)

/** First XML-ish tag the template asks the model to output (<resident_world>, <Small_theater>, <options>…). */
export function outputTagOf(template) {
    if (template.outputTag) return template.outputTag;
    const text = String(template.instruction || '');
    // Prefer an explicit "只输出一对<x>...</x>" / "<x>\n...\n</x>" pair.
    const pairs = [...text.matchAll(/<([A-Za-z_][\w-]*)>[\s\S]{0,4000}?<\/\1>/g)].map(m => m[1]);
    const skip = new Set(['option_format', 'output', 'format', 'example', 'think', 'thinking']);
    return pairs.find(t => !skip.has(t)) || '';
}

/** Extract the template's block from a response (last complete <tag>…</tag>); falls back to whole text. */
export function extractBlock(text, tag) {
    const src = String(text || '').trim();
    if (!tag) return src;
    const re = new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'gi');
    const all = src.match(re);
    if (all?.length) return all[all.length - 1].trim();
    // Model forgot the closing tag: keep from the opening tag on.
    const i = src.toLowerCase().lastIndexOf(`<${tag.toLowerCase()}>`);
    if (i >= 0) return `${src.slice(i).trim()}\n</${tag}>`;
    return `<${tag}>\n${src}\n</${tag}>`;
}

/** Replace the template's previous block in `mes` (same tag) or append it. Mirrors 千夜浮梦 replace_name. */
export function upsertBlock(mes, tag, block) {
    const src = String(mes || '');
    if (tag) {
        const re = new RegExp(`\\n*<${tag}>[\\s\\S]*?<\\/${tag}>`, 'gi');
        if (re.test(src)) return src.replace(re, '').replace(/\s+$/, '') + '\n\n' + block;
    }
    return src.replace(/\s+$/, '') + '\n\n' + block;
}

/** Templates that apply to a character, in the user's output order (`order`, then list position). */
export function templatesFor(settings, avatar) {
    const all = Array.isArray(settings?.templates) ? settings.templates : [];
    return all.map((t, i) => ({ t, i })).filter(({ t }) => t.enabled !== false && (!t.card || t.card === avatar))
        .sort((a, b) => (Number(a.t.order ?? a.i) - Number(b.t.order ?? b.i)) || a.i - b.i).map(({ t }) => t);
}

/** Order blocks in `mes` by template order: strips every template block and re-appends them in order. */
export function orderBlocks(mes, templates) {
    let base = String(mes || '');
    const blocks = [];
    for (const t of templates) {
        const tag = outputTagOf(t);
        if (!tag) continue;
        const re = new RegExp(`\\n*<${tag}>[\\s\\S]*?<\\/${tag}>`, 'gi');
        const found = base.match(re);
        if (found) { blocks.push(found[found.length - 1].trim()); base = base.replace(re, ''); }
    }
    return blocks.length ? base.replace(/\s+$/, '') + '\n\n' + blocks.join('\n\n') : String(mes || '');
}

/** Due on this AI floor? `aiFloor` = count of AI messages so far (1-based). */
export function isDue(template, aiFloor) {
    const n = Math.max(1, Math.trunc(Number(template.interval) || 1));
    return template.mode === 'auto' && aiFloor % n === 0;
}

// ---------------------------------------------------------------- request

/** Captures the final messages of the main chat request so theaters share its exact prefix. */
function onAfterCommands(type, params, dryRun) {
    st.mainActive = !dryRun && !['quiet', 'impersonate'].includes(type) && !params?.quiet_prompt;
    if (st.mainActive) st.mainType = type;
}
function onSettingsReady(data) {
    try {
        const msgs = data?.messages;
        if (!st.mainActive || !Array.isArray(msgs) || !msgs.length || data?.dshrp_caller || data?.agentrp_caller) return;
        st.mainActive = false; // first request of this turn only (tool rounds / plugins come later)
        st.lastPrompt = JSON.parse(JSON.stringify(msgs));
        st.lastPromptAt = Date.now();
        // The reply this prompt produces lands at chat.length (new floor) or replaces the last AI floor (swipe/regenerate).
        const ch = ctx().chat, last = ch.at(-1);
        st.lastPromptFloor = last && !last.is_user && st.mainType && /swipe|regenerate|continue/.test(st.mainType) ? ch.length - 1 : ch.length;
    } catch { /* ignore */ }
}

function buildMessages(template, mes, prefix, { already = [], extra = '', principle: core = '' } = {}) {
    const c = ctx();
    const instruction = applyRandomTags(c.substituteParams ? c.substituteParams(template.instruction) : template.instruction);
    const head = Array.isArray(prefix) && prefix.length ? prefix : [{ role: 'system', content: c.characters?.[c.characterId]?.description || '' }];
    const principle = c.substituteParams ? c.substituteParams(core) : core;
    const seen = already.length
        ? `\n\n【本轮其他小剧场已经写了这些，不要重复同一个人做同一件事、同一处同一场面；可以自然呼应】\n${already.map(a => `〔${a.name}〕\n${a.text.replace(/<[^>]+>/g, '').slice(0, 2500)}`).join('\n\n')}`
        : '';
    return [
        ...head,
        { role: 'assistant', content: mes },
        { role: 'user', content: `【小剧场任务：${template.name}】\n以上是最新一楼正文。本次不续写正文，只按下面的要求单独制作这一项。\n\n${principle}${seen}${extra ? '\n\n' + extra : ''}\n\n${instruction}` },
    ];
}

// ---------------------------------------------------------------- 选人（模板可选：代码选人，不交给模型）

const FEMALE_HINT = /她|少女|女生|女孩|小姐|学姐|学妹|姐姐|妹妹|女士|女性/;

/** Known names: people the ecology is tracking. */
function knownPeople(id) {
    const { state } = stateAt(id);
    const names = new Map();
    for (const a of state.ecology?.actors || []) if (a?.name) names.set(a.name, { name: a.name, notes: [a.location, a.activity, a.goal].filter(Boolean).join('；') });
    return names;
}

/**
 * Cast for a template with `cast: true`: one person from this floor's narrative (most mentioned, female preferred),
 * then others weighted down if this template wrote about them recently. For each, the tail of what this template
 * last wrote about them, so a running thread continues instead of restarting.
 */
export function pickCast(id, template, { count = 4, cooldown = 3, random = Math.random } = {}) {
    const c = ctx();
    const people = knownPeople(id);
    const userName = c.name1 || '';
    const narrative = narrativeOf(c.chat[id]?.mes || '');
    const tag = outputTagOf(template);
    const blockRe = tag ? new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`) : null;
    const blockAt = (i) => { const m = c.chat[i]; return m && !m.is_user && blockRe ? (String(m.mes || '').match(blockRe)?.[1] || '') : ''; };
    const recent = new Set();
    for (let i = id - 1, n = 0; i >= 0 && n < cooldown; i--) {
        const m = c.chat[i]; if (!m || m.is_user) continue; n++;
        const b = blockAt(i);
        for (const name of people.keys()) if (b.includes(name)) recent.add(name);
    }
    const previousOf = (name) => {
        for (let i = id - 1; i >= 0; i--) {
            const b = blockAt(i);
            const at = b.lastIndexOf(name);
            if (at >= 0) return b.slice(at, at + 500).replace(/<[^>]+>/g, '').trim();
        }
        return '';
    };
    const counts = [...people.keys()].filter(n => n && n !== userName && n.length >= 2).map(n => {
        const k = narrative.split(n).length - 1;
        const around = k ? narrative.slice(Math.max(0, narrative.indexOf(n) - 40), narrative.indexOf(n) + 60) : '';
        return { n, k, female: FEMALE_HINT.test(around) };
    }).filter(x => x.k > 0).sort((a, b) => (b.female - a.female) || (b.k - a.k));
    const chosen = [];
    if (counts[0]) chosen.push({ name: counts[0].n, role: '正文里的人' });
    const onscreen = new Set(counts.map(x => x.n));
    let rest = [...people.keys()].filter(n => n !== userName && !onscreen.has(n));
    while (chosen.length < count && rest.length) {
        const w = rest.map(n => (recent.has(n) ? 0.3 : 1));
        let r = random() * w.reduce((a, b) => a + b, 0), idx = rest.length - 1;
        for (let i = 0; i < rest.length; i++) { r -= w[i]; if (r <= 0) { idx = i; break; } }
        chosen.push({ name: rest[idx], role: '不在场的人' });
        rest = rest.filter((_, i) => i !== idx);
    }
    return chosen.map(x => ({ ...x, notes: people.get(x.name)?.notes || '', previous: previousOf(x.name) }));
}

function castExtra(targets) {
    if (!targets.length) return '';
    return ['【本轮可写的人物（系统从生态里选出，姓名逐字一致）】',
        ...targets.map((t, i) => `${i + 1}. ${t.name}（${t.role}）${t.notes ? `\n   近况：${t.notes}` : ''}${t.previous ? `\n   上回写到（接着往下写，不要重起头）：${t.previous}` : ''}`),
        '名单只是参考：不合适的可以不写，人数可以少写，但不要另找名单外的重要人物凑数。'].join('\n');
}
const extraFor = (id, t) => (t.cast ? castExtra(pickCast(id, t)) : '');

async function callModel(messages, signal, { maxTokens } = {}) {
    const { withRetry, loggedCall } = await import('./sdk.js');
    return withRetry(() => loggedCall('theater', st.settings?.connectionProfile || '', messages, () => callModelOnce(messages, signal, maxTokens)), { signal });
}
async function callModelOnce(messages, signal, maxOverride) {
    const c = ctx();
    const profileId = st.settings?.connectionProfile;
    // Reasoning models think before writing; leave room so the block itself isn't cut off.
    const maxTokens = Math.max(Number(st.settings?.maxTokens) || 0, 12000, Number(maxOverride) || 0);
    if (profileId) {
        const { ConnectionManagerRequestService } = await (await import('./base.js')).stShared();
        const r = await ConnectionManagerRequestService.sendRequest(profileId, messages, maxTokens, { stream: false, signal, extractData: true, includePreset: false }, { dshrp_caller: 'theater' });
        return typeof r === 'string' ? r : (r?.content ?? '');
    }
    const s = c.chatCompletionSettings;
    const r = await c.ChatCompletionService.processRequest({
        stream: false, messages, max_tokens: maxTokens,
        model: c.getChatCompletionModel?.() ?? s.custom_model,
        chat_completion_source: s.chat_completion_source,
        custom_url: s.custom_url, reverse_proxy: s.reverse_proxy, proxy_password: s.proxy_password,
        custom_include_headers: s.custom_include_headers, custom_include_body: s.custom_include_body, custom_exclude_body: s.custom_exclude_body,
        temperature: s.temp_openai, dshrp_caller: 'theater',
    }, {}, true, signal);
    return typeof r === 'string' ? r : (r?.content ?? '');
}

function stripTheaterBlocks(text) {
    const c = ctx();
    const tags = templatesFor(st.settings, c.characters?.[c.characterId]?.avatar).map(outputTagOf).filter(Boolean);
    let base = String(text || '');
    for (const t of tags) base = base.replace(new RegExp(`\\n*<${t}>[\\s\\S]*?<\\/${t}>`, 'gi'), '');
    return base.trim();
}

/** Model call for one template; returns { tag, block }. Does not touch the chat. */
function prefixFor(id) {
    if (st.lastPrompt && id === st.lastPromptFloor && Date.now() - st.lastPromptAt < 30 * 60 * 1000) return st.lastPrompt;
    // Manual run on an older floor: only what happened up to that floor (no future leaks).
    const c = ctx();
    const ch = c.characters?.[c.characterId];
    return [
        { role: 'system', content: String(ch?.data?.description || ch?.description || '').slice(0, 12000) },
        { role: 'user', content: `【此前的故事】\n${recentStory(4, { upTo: id - 1, maxChars: 12000 })}` },
    ];
}

async function generateBlock(msg, template, prefix, opts = {}) {
    opts = { ...opts, principle: opts.principle ?? await corePrinciple() };
    const messages = buildMessages(template, stripTheaterBlocks(msg.mes), prefix ?? prefixFor(opts.id ?? -1), opts);
    let raw = await callModel(messages, undefined);
    // Reasoning models occasionally spend the whole answer on thinking and return nothing: one retry.
    if (!String(raw).trim()) raw = await callModel(messages, undefined);
    if (!String(raw).trim()) throw new Error('模型返回为空');
    const tag = outputTagOf(template);
    return { tag, block: extractBlock(raw, tag) };
}

async function applyBlock(id, msg, template, r, token) {
    return withFloorLock(id, () => applyBlockNow(id, msg, template, r, token));
}
async function applyBlockNow(id, msg, template, { tag, block }, token) {
    const c = ctx();
    if (c.chat[id] !== msg) throw new Error('楼层已变化，放弃写入');
    assertToken(token);
    msg.mes = orderBlocks(upsertBlock(msg.mes, tag, block), templatesFor(st.settings, c.characters?.[c.characterId]?.avatar));
    if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id)) msg.swipes[msg.swipe_id] = msg.mes;
    msg.extra = msg.extra || {};
    msg.extra.agentrp = msg.extra.agentrp || {};
    msg.extra.agentrp.theaters = { ...(msg.extra.agentrp.theaters || {}), [template.id]: { name: template.name, tag, at: Date.now() } };
    mirrorToSwipe(msg);
    rerenderFloor(id, msg);
    // Several theaters land within seconds of each other: coalesce into one save.
    if (c.saveChatDebounced) c.saveChatDebounced(); else await c.saveChat();
    console.info(LOG, `「${template.name}」完成（${block.length} 字）`);
}

/**
 * Generate templates for floor `id`. Lead templates (`lead: true`) run first; the rest run in
 * parallel and see what the lead wrote (anti-collision). Writes keep the user's template order.
 */
/**
 * Several templates in ONE model call: each template's instruction is a numbered task, the model answers with all
 * the blocks one after another. Returns [{ template, tag, block }] for the blocks it actually produced.
 */
async function generateBatch(msg, list, prefix, { already = [], id } = {}) {
    const c = ctx();
    const core = await corePrinciple();
    const principle = c.substituteParams ? c.substituteParams(core) : core;
    const head = Array.isArray(prefix) && prefix.length ? prefix : prefixFor(id);
    const seen = already.length
        ? `\n\n【本轮其他小剧场已经写了这些，不要重复同一个人做同一件事、同一处同一场面；可以自然呼应】\n${already.map(a => `〔${a.name}〕\n${a.text.replace(/<[^>]+>/g, '').slice(0, 2500)}`).join('\n\n')}`
        : '';
    const tasks = list.map((t, i) => {
        const tag = outputTagOf(t);
        const extra = extraFor(id, t);
        const instruction = applyRandomTags(c.substituteParams ? c.substituteParams(t.instruction) : t.instruction);
        return `═════ 任务 ${i + 1}：${t.name}${tag ? `（输出用 <${tag}>…</${tag}> 包裹）` : ''} ═════\n${extra ? extra + '\n\n' : ''}${instruction}`;
    });
    const tags = list.map(outputTagOf);
    const ask = `【小剧场任务 × ${list.length}】\n以上是最新一楼正文。本次不续写正文，只按下面 ${list.length} 个任务分别制作，**一次全部完成**：按任务顺序依次输出，每个任务的结果用它自己的标签完整包裹${tags.every(Boolean) ? `（${tags.map(t => `<${t}>`).join('、')}）` : ''}，后面的任务要看到前面任务已经写了什么，不要重复同一个人做同一件事、同一处同一场面，可以自然呼应。不要输出任务以外的内容。\n\n${principle}${seen}\n\n${tasks.join('\n\n')}`;
    const messages = [...head, { role: 'assistant', content: stripTheaterBlocks(msg.mes) }, { role: 'user', content: ask }];
    const raw = String(await callModel(messages, undefined, { maxTokens: 6000 * list.length }) || '');
    const out = [];
    for (const t of list) {
        const tag = outputTagOf(t);
        if (!tag) continue; // a template without its own tag can't be split out of a batch
        const all = [...raw.matchAll(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'g'))];
        if (all.length) out.push({ template: t, tag, block: all.at(-1)[0] });
    }
    return out;
}

/**
 * Generate templates for floor `id` in ONE model call (lead templates first in the task list).
 * Templates without an explicit output tag, and any block the model dropped, fall back to their own call.
 */
export async function runTheaters(id, templates, { prefix, token = floorToken(id) } = {}) {
    const c = ctx();
    const msg = c.chat[id];
    if (!msg || msg.is_user) throw new Error('只能在 AI 楼层生成小剧场');
    prefix = prefix ?? prefixFor(id);
    const todo = templates.filter(t => !st.running.has(`${id}:${t.id}`));
    if (!todo.length) return;
    todo.forEach(t => st.running.add(`${id}:${t.id}`));
    setBadge(id, `🎭 ${todo.map(t => t.name).join('、')} 生成中…`);
    const already = [];
    const step = (t, status, extra = {}) => logStep({ step: `小剧场·${t.name}`, floor: id, status, ...extra });
    const fail = (t, e, ms) => {
        const stale = e?.name === 'StaleFloorError';
        step(t, stale ? 'skip' : 'fail', { ms, detail: errText(e) });
        if (!stale) { console.warn(LOG, t.name, e); globalThis.toastr?.warning(`「${t.name}」未生成：${e?.message || e}`, 'AgentRP 小剧场'); }
    };
    const runOne = async (t) => {
        const extra = extraFor(id, t);
        step(t, 'run');
        const t0 = Date.now();
        try {
            const r = await generateBlock(msg, t, prefix, { already: already.slice(), extra, id });
            await applyBlock(id, msg, t, r, token);
            step(t, 'ok', { ms: Date.now() - t0 });
            return { name: t.name, text: r.block };
        } catch (e) { fail(t, e, Date.now() - t0); return null; }
    };
    const runGroup = async (list) => {
        if (!list.length || !tokenValid(token)) return;
        if (list.length === 1) { const r = await runOne(list[0]); if (r) already.push(r); return; }
        const batchable = list.filter(t => outputTagOf(t));
        const solo = list.filter(t => !outputTagOf(t));
        const t0 = Date.now();
        batchable.forEach(t => step(t, 'run', { detail: `合并为一次调用（${batchable.length} 项）` }));
        let got = [];
        try { got = await generateBatch(msg, batchable, prefix, { already: already.slice(), id }); }
        catch (e) { batchable.forEach(t => fail(t, e, Date.now() - t0)); got = null; }
        if (got) {
            for (const r of got) {
                try { await applyBlock(id, msg, r.template, { tag: r.tag, block: r.block }, token); step(r.template, 'ok', { ms: Date.now() - t0, detail: '合并调用' }); already.push({ name: r.template.name, text: r.block }); }
                catch (e) { fail(r.template, e, Date.now() - t0); }
            }
            // Blocks the model dropped from the batch: one retry each (rare).
            const missed = batchable.filter(t => !got.some(r => r.template === t));
            for (const t of missed) { const r = await runOne(t); if (r) already.push(r); }
        }
        for (const t of solo) { const r = await runOne(t); if (r) already.push(r); }
    };
    try {
        // One call for everything: lead templates go first in the task list, so the model writes them first
        // and the later tasks are written knowing what they say (same anti-collision as a separate lead call).
        const isLead = (t) => t.lead === true;
        await runGroup([...todo.filter(isLead), ...todo.filter(t => !isLead(t))]);
    } finally {
        todo.forEach(t => st.running.delete(`${id}:${t.id}`));
        setBadge(id, '');
    }
}
export const runTheater = (id, template, opts) => runTheaters(id, [template], opts);

// ---------------------------------------------------------------- triggers

async function onMessageReceived(id, type) {
    const s = st.settings;
    if (type === 'impersonate' || type === 'quiet' || type === 'first_message') return;
    const c = ctx();
    if (c.groupId) return;
    const msg = c.chat[id];
    if (!msg || msg.is_user || msg.is_system) return;
    // Errored / aborted partial replies are not staged.
    if (msg.extra?.error || /aborted|error/i.test(String(msg.extra?.finish_reason || ''))) return;
    // A new swipe / regenerate inherits the previous swipe's AgentRP records; drop them right away so nothing
    // (director, studio) sees the old swipe's theaters/state as this text's.
    if (msg.extra?.agentrp && (type === 'swipe' || type === 'regenerate' || msg.extra.agentrp.done?.swipeId !== msg.swipe_id)) {
        for (const k of ['state', 'theaters', 'formatted', 'done', 'health']) delete msg.extra.agentrp[k];
        mirrorToSwipe(msg);
    }
    // A broken reply (cut off by the token limit / chain-of-thought leaked / no story body) must be regenerated, not
    // decorated: skip the post-floor work and tell the user.
    {
        const { floorHealth, expectsContent } = await import('./pipeline.js');
        const h = floorHealth(msg, { expectContent: expectsContent(id) });
        msg.extra = msg.extra || {};
        msg.extra.agentrp = { ...(msg.extra.agentrp || {}), health: h.ok ? undefined : { problems: h.problems, at: Date.now() } };
        if (!h.ok) {
            mirrorToSwipe(msg);
            logStep({ step: '正文检查', floor: id, status: 'fail', detail: h.problems.map(p => p.text).join('；') });
            window.dispatchEvent(new CustomEvent('agentrp:health', { detail: { id, problems: h.problems } }));
            // One automatic re-roll per floor (as a new swipe, so the broken text stays available) for a reply that
            // was cut off / leaked its chain of thought. Never loops: the flag lives on the floor.
            const retried = msg.extra.agentrp.autoRerolled;
            const s2 = await (await import('./sdk.js')).settings().catch(() => ({}));
            const noReply = h.problems.some(p => p.code === 'no-reply');
            if (!retried && !noReply && s2.autoReroll !== false && id === c.chat.length - 1 && h.problems.some(p => p.code !== 'no-content')) {
                msg.extra.agentrp.autoRerolled = Date.now();
                mirrorToSwipe(msg);
                await c.saveChat();
                globalThis.toastr?.warning(`${h.problems.map(p => p.text).join('；')}。已自动重抽一次（原来那版保留在左边的 swipe 里）。`, 'AgentRP', { timeOut: 12000 });
                setTimeout(() => document.querySelector(`#chat .mes[mesid="${id}"] .swipe_right`)?.click(), 300);
                return;
            }
            globalThis.toastr?.[noReply ? 'error' : 'warning'](`${h.problems.map(p => p.text).join('；')}${noReply ? '' : '。建议重抽这一楼（拍后流程已跳过）'}`, 'AgentRP', { timeOut: noReply ? 20000 : 12000 });
            return;
        }
    }
    // Nothing to stage anything on (e.g. the model put everything into reasoning).
    if (!stripTheaterBlocks(msg.mes).replace(/<[^>]+>/g, '').trim()) { console.warn(LOG, '本楼正文为空，跳过拍后流程'); return; }
    const token = floorToken(id);
    // Same swipe and same text already fully processed (e.g. a duplicate event) → nothing to do.
    if (msg.extra?.agentrp?.done?.hash === token.hash && msg.extra.agentrp.done.swipeId === token.swipeId) return;
    const prefix = id === st.lastPromptFloor && Date.now() - st.lastPromptAt < 30 * 60 * 1000 ? st.lastPrompt : null;
    const aiFloor = c.chat.slice(0, id + 1).filter(m => !m.is_user && !m.is_system).length;
    // Continue/append only extends the text: fill formats again, but don't regenerate every theater.
    const extending = type === 'continue' || type === 'append' || type === 'appendFinal';
    const due = s?.enabled && !extending ? templatesFor(s, c.characters?.[c.characterId]?.avatar).filter(t => isDue(t, aiFloor)) : [];
    // Post-floor, in parallel with the image plugin and the database: 补格式 ‖ 小剧场; then world → ecology → grand.
    // The world/ecology queue slot is reserved now so floors are processed in order.
    const ready = Promise.all([
        step('补格式', id, () => runFormatter(id, token)),
        due.length ? runTheaters(id, due, { prefix, token }).catch(e => console.warn(LOG, e)) : null,
    ]);
    afterFloor(id, { token, ready });
}

// ---------------------------------------------------------------- per-floor menu: 🎭 生成 / 重生成

function setBadge(id, text) {
    const el = document.querySelector(`#chat .mes[mesid="${id}"] .mes_block`);
    if (!el) return;
    let b = el.querySelector('.agentrp-theater-badge');
    if (!text) { b?.remove(); return; }
    if (!b) { b = document.createElement('div'); b.className = 'agentrp-theater-badge'; el.appendChild(b); }
    b.textContent = text;
}

async function openMenu(id, anchor) {
    const c = ctx();
    const list = templatesFor(st.settings, c.characters?.[c.characterId]?.avatar);
    document.querySelector('.agentrp-theater-menu')?.remove();
    const menu = document.createElement('div');
    menu.className = 'agentrp-theater-menu';
    menu.innerHTML = list.length
        ? list.map((t, i) => `<div class="list-group-item" data-i="${i}">🎭 ${t.name.replace(/</g, '&lt;')}${t.card ? ' <small>（本卡）</small>' : ''}</div>`).join('')
        : '<div class="list-group-item">还没有小剧场模板（扩展面板 → AgentRP · 小剧场）</div>';
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, r.bottom + 4)}px`;
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, r.left - 120))}px`;
    const close = () => { menu.remove(); document.removeEventListener('click', onDoc, true); };
    const onDoc = (e) => { if (!menu.contains(e.target)) close(); };
    setTimeout(() => document.addEventListener('click', onDoc, true));
    menu.querySelectorAll('[data-i]').forEach(el => el.addEventListener('click', () => {
        close();
        const t = list[Number(el.dataset.i)];
        runTheater(id, t).catch(e => globalThis.toastr?.error(`「${t.name}」失败：${e.message || e}`, 'AgentRP 小剧场'));
    }));
}

function injectButtons() {
    // One "🎭" button in the per-message action row (template-level, so new floors get it too).
    const tpl = document.querySelector('#message_template .extraMesButtons');
    if (tpl && !tpl.querySelector('.mes_agentrp_theater')) {
        const b = document.createElement('div');
        b.className = 'mes_button mes_agentrp_theater fa-solid fa-masks-theater';
        b.title = 'AgentRP 小剧场：生成 / 重生成';
        tpl.prepend(b);
    }
    document.querySelectorAll('#chat .mes .extraMesButtons').forEach(row => {
        if (row.querySelector('.mes_agentrp_theater')) return;
        const b = document.createElement('div');
        b.className = 'mes_button mes_agentrp_theater fa-solid fa-masks-theater';
        b.title = 'AgentRP 小剧场：生成 / 重生成';
        row.prepend(b);
    });
}

export async function initTheater() {
    const c = ctx();
    try { await loadTheaterSettings(); } catch (e) { console.warn(LOG, '读取设置失败', e); st.settings = { enabled: false, templates: [] }; }
    c.eventSource.on(c.eventTypes.GENERATION_AFTER_COMMANDS, onAfterCommands);
    c.eventSource.on(c.eventTypes.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
    c.eventSource.makeLast(c.eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    // A swipe generation clones the current extra into the new swipe; drop our per-swipe records from the live
    // extra first (the old swipe keeps its copy in swipe_info), so the new text never shows the old swipe's state.
    c.eventSource.on(c.eventTypes.GENERATION_STARTED, (type, _p, dryRun) => {
        if (dryRun || type !== 'swipe') return;
        const m = ctx().chat.at(-1);
        if (m && !m.is_user && m.extra?.agentrp) for (const k of ['state', 'theaters', 'formatted', 'done', 'health']) delete m.extra.agentrp[k];
    });
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => { st.lastPrompt = null; injectButtons(); });
    injectButtons();
    document.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('.mes_agentrp_theater') : null;
        if (!btn) return;
        const mes = btn.closest('.mes');
        const id = Number(mes?.getAttribute('mesid'));
        if (!Number.isFinite(id) || mes?.getAttribute('is_user') === 'true') { globalThis.toastr?.info('在 AI 楼层上使用'); return; }
        e.stopPropagation();
        void openMenu(id, btn);
    }, true);
    globalThis.AgentRP = { ...(globalThis.AgentRP || {}), theater: { runTheater, runTheaters, loadTheaterSettings, saveTheaterSettings, getTheaterSettings, templatesFor, outputTagOf } };
}
