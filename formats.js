// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 输出格式采集（不调用模型）。
//
// 用宿主自己的「试装配」（提示词查看器数 token 时用的同一个 Generate(..., dryRun=true)）拿到这张卡此刻真正会发给
// 正文模型的完整提示词：预设、角色卡、当前开着的世界书条目、作者注释、变量和其他插件的注入都已经装配好，什么也不发送。
// 从里面找出所有成对出现的标签和定义它们的那段说明，交给格式分析判断归属与频率。
// 这里不认任何具体的标签名、预设或卡，对任何组合都一样。
import * as sdk from './sdk.js';

const LOG = '[AgentRP·格式采集]';

/**
 * The fully assembled main prompt, without sending anything. [{ role, content }] with text content, or null when the
 * host can't do a dry run (no Chat Completion API, nothing selected, a generation is running…).
 */
export async function capturePrompt({ timeoutMs = 60000 } = {}) {
    const c = sdk.ctx();
    if (!c?.generate || !c.eventSource || !c.eventTypes?.CHAT_COMPLETION_PROMPT_READY) return null;
    if (c.characterId === undefined || c.groupId) return null;
    // Never run while the user's own reply is being generated.
    if (document.getElementById('mes_stop')?.offsetParent) return null;
    let got = null;
    const onReady = (d) => { if (d?.dryRun && Array.isArray(d.chat)) got = d.chat.map(m => ({ role: m.role, content: flatten(m.content) })); };
    c.eventSource.on(c.eventTypes.CHAT_COMPLETION_PROMPT_READY, onReady);
    try {
        await Promise.race([
            c.generate('normal', {}, true),
            new Promise((_, rej) => setTimeout(() => rej(new Error('试装配超时')), timeoutMs)),
        ]);
    } catch (e) {
        console.warn(LOG, '试装配失败', e);
    } finally {
        c.eventSource.removeListener(c.eventTypes.CHAT_COMPLETION_PROMPT_READY, onReady);
    }
    return got;
}

function flatten(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('\n');
    return String(content ?? '');
}

const normLine = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').trim();

/**
 * The instruction text of the prompt: everything except the chat floors. Presets often wrap history inside their own
 * system/user messages, so floors are removed line by line (any prompt line that is also a line of a chat floor), not
 * message by message. Short lines (a lone `<tag>` / `</tag>`) carry no evidence of their own: they go with their
 * neighbours, so a tag line sitting between two history lines is history too.
 */
export function instructionText(messages, chat) {
    const floorLines = new Set();
    for (const m of chat || []) for (const l of String(m?.mes || '').split('\n')) { const n = normLine(l); if (n.length >= 12) floorLines.add(n); }
    return (messages || []).map(m => {
        const lines = String(m.content || '').split('\n');
        const kind = lines.map(l => { const n = normLine(l); return n.length < 12 ? 0 : floorLines.has(n) ? 1 : -1; }); // 1 floor, -1 instruction, 0 unknown
        const near = (i, step) => { for (let j = i + step; j >= 0 && j < kind.length; j += step) if (kind[j]) return kind[j]; return -1; };
        return lines.filter((_, i) => kind[i] === -1 || (kind[i] === 0 && !(near(i, -1) === 1 && near(i, 1) === 1))).join('\n');
    }).join('\n\n');
}

/** Layout tags that appear inside instructions (HTML templates for status bars…) but are never output blocks. */
const HTML = new Set('a abbr b blockquote body br code col colgroup dd details div dl dt em footer h1 h2 h3 h4 h5 h6 head header hr html i img li link main meta nav ol p pre q s script section small span strong style sub summary sup table tbody td tfoot th thead title tr u ul svg path g rect circle line text button input label select option textarea iframe font center'.split(' '));

/** Every tag that is both opened and closed in `text` (first-appearance order). */
export function pairedTags(text) {
    const s = String(text || '');
    const out = new Map();
    for (const m of s.matchAll(/<([A-Za-z_][\w-]*)(?:\s[^<>]*)?>/g)) {
        const t = m[1];
        if (HTML.has(t.toLowerCase()) || out.has(t)) continue;
        if (new RegExp(`</${t}\\s*>`).test(s.slice(m.index))) out.set(t, m.index);
    }
    return out;
}

/** The passage that explains <tag>: from the paragraph before its first mention to its closing tag (bounded). */
function definitionOf(text, tag, max = 1200) {
    const s = String(text || '');
    const i = s.search(new RegExp(`<${tag}(?:\\s[^<>]*)?>`));
    if (i < 0) return '';
    const para = s.lastIndexOf('\n\n', i);
    const start = Math.max(0, para >= 0 && i - para < 600 ? para + 2 : i - 300);
    const close = s.indexOf(`</${tag}`, i);
    const end = close >= 0 ? close + tag.length + 3 : i + max;
    const out = s.slice(start, end);
    return out.length > max ? `${out.slice(0, max - 200)}\n…\n${out.slice(-180)}` : out;
}

/** Where a tag shows up in the chat itself: the greeting, and how many of the recent AI floors. */
function usage(chat, tag, recent = 8) {
    const re = new RegExp(`<${tag}(?:\\s[^<>]*)?/?>`);
    const ai = (chat || []).map((m, i) => ({ m, i })).filter(({ m }) => m && !m.is_user && !m.is_system);
    const greeting = ai.length && ai[0].i === 0 && re.test(String(ai[0].m.mes || ''));
    const last = ai.filter(({ i }) => i > 0).slice(-recent);
    return { greeting: !!greeting, recentFloors: last.filter(({ m }) => re.test(String(m.mes || ''))).length, recentOf: last.length };
}

/**
 * Formats in the assembled prompt and in the chat. Each: { tag, active, definition, greeting, recentFloors, recentOf }.
 * `active` = the prompt currently tells the model about it (preset / card / switched-on world book / injections);
 * tags only seen in chat floors are listed too (they show what this chat has been producing).
 */
export function collectFormats(messages, chat) {
    const instr = instructionText(messages, chat);
    const out = new Map();
    for (const [tag] of pairedTags(instr)) out.set(tag, { tag, active: true, definition: definitionOf(instr, tag) });
    for (const m of chat || []) {
        if (!m || m.is_user || m.is_system) continue;
        for (const [tag] of pairedTags(m.mes)) if (!out.has(tag)) out.set(tag, { tag, active: false, definition: '' });
    }
    for (const f of out.values()) Object.assign(f, usage(chat, f.tag));
    return [...out.values()];
}

/** Capture + collect for the current card and chat. Null when the dry run isn't available. */
export async function scanFormats() {
    const messages = await capturePrompt();
    if (!messages?.length) return null;
    const chat = sdk.ctx().chat || [];
    return { promptMessages: messages.length, promptChars: messages.reduce((n, m) => n + m.content.length, 0), formats: collectFormats(messages, chat) };
}

