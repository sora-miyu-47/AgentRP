// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 大导演（PLAN.md §9.6）：按聊天保存的自由大纲文档 + 对谈室 + 修订提案 + 拍后复盘。
//   chat_metadata.agentrp_outline = { text, rev, history:[{rev,at,text,why}], pending:[proposal] }
//   chat_metadata.agentrp_room    = { messages:[{role,content,at,proposalId?}] }
// proposal = { id, at, source:'room'|'review', summary, sections:{ 段落名: 新内容 }, status:'pending'|'accepted'|'rejected' }
import * as sdk from './sdk.js';
import { worldSummary, ecologySummary } from './pipeline.js';

const OUTLINE = 'agentrp_outline';
const ROOM = 'agentrp_room';
const PROTECTED = '用户的硬性要求';

export const DEFAULT_OUTLINE = `## 主题与终局方向

（这部故事想讲什么、最终可能走向哪里。）

## 阶段

（按卷/篇章写目标与大致走向。）

## 当前阶段

（现在处在哪一段、这一段还剩什么。）

## 进度

（已经发生的关键节点。）

## 可能发生的剧情与伏笔

（未来的可能性，包括与主角无关、在别人生活里发生的线。）

## ${PROTECTED}

（只有你自己能改这里。）
`;

export function getOutline() {
    const d = sdk.chatDoc(OUTLINE);
    return d && typeof d.text === 'string' ? d : { text: '', rev: 0, history: [], pending: [] };
}

const curChat = () => sdk.ctx().getCurrentChatId?.() ?? '';

/** `archive: false` for automatic progress lines, so they don't push user versions out of the 30-entry history. */
async function saveOutline(next, why, { chatId, archive = true } = {}) {
    const cur = getOutline();
    const history = archive ? [...(cur.history || []), { rev: cur.rev || 0, at: Date.now(), text: cur.text, why: why || '' }].slice(-30) : (cur.history || []);
    await sdk.putChatDoc(OUTLINE, { ...cur, ...next, rev: (cur.rev || 0) + 1, history }, { chatId });
}

export async function setOutlineText(text, why = '手动编辑', opts = {}) {
    await saveOutline({ text: String(text ?? '') }, why, opts);
}

/** Keep the 「进度」 section bounded: the last `max` bullet lines (older ones are summarised by the reviews). */
function trimProgress(body, max = 40) {
    const lines = String(body || '').split('\n').filter(l => l.trim());
    return lines.length > max ? lines.slice(-max).join('\n') : lines.join('\n');
}

/** Split markdown into ordered [{name, body}] by `## ` headings (text before the first heading → name ''). */
export function sections(text) {
    const out = [];
    const lines = String(text || '').split('\n');
    let cur = { name: '', body: [] };
    for (const l of lines) {
        const m = l.match(/^##\s+(.+?)\s*$/);
        if (m) { out.push(cur); cur = { name: m[1], body: [] }; } else cur.body.push(l);
    }
    out.push(cur);
    return out.filter(s => s.name || s.body.join('').trim()).map(s => ({ name: s.name, body: s.body.join('\n').trim() }));
}

export function joinSections(list) {
    return list.map(s => (s.name ? `## ${s.name}\n\n${s.body}` : s.body)).join('\n\n').trim() + '\n';
}

/** Apply a proposal's sections to the outline; protected section is never touched; new sections appended. */
export function applySections(text, changes) {
    const list = sections(text || DEFAULT_OUTLINE);
    for (const [name, body] of Object.entries(changes || {})) {
        if (name.trim() === PROTECTED) continue;
        const i = list.findIndex(s => s.name === name.trim());
        if (i >= 0) list[i] = { name: list[i].name, body: String(body).trim() };
        else {
            const p = list.findIndex(s => s.name === PROTECTED);
            list.splice(p >= 0 ? p : list.length, 0, { name: name.trim(), body: String(body).trim() });
        }
    }
    return joinSections(list);
}

/** Parse <outline_proposal> from a room reply. */
export function parseProposal(reply) {
    const m = String(reply || '').match(/<outline_proposal>([\s\S]*?)<\/outline_proposal>/i);
    if (!m) return null;
    const summary = (m[1].match(/<summary>([\s\S]*?)<\/summary>/i) || [])[1]?.trim() || '修订大纲';
    const secs = {};
    for (const s of m[1].matchAll(/<section\s+name\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\/section>/gi)) secs[s[1].trim()] = s[2].trim();
    if (!Object.keys(secs).length) return null;
    return { summary, sections: secs };
}

async function addProposal(p, source, { chatId } = {}) {
    const cur = getOutline();
    const proposal = { id: `p${Date.now().toString(36)}`, at: Date.now(), source, summary: p.summary, sections: p.sections, status: 'pending' };
    await sdk.putChatDoc(OUTLINE, { ...cur, pending: [...(cur.pending || []).filter(x => x.status === 'pending'), proposal].slice(-10) }, { chatId });
    return proposal;
}

export async function acceptProposal(id) {
    const cur = getOutline();
    const p = (cur.pending || []).find(x => x.id === id);
    if (!p) throw new Error('提案不存在');
    const text = applySections(cur.text || DEFAULT_OUTLINE, p.sections);
    const pending = (cur.pending || []).map(x => x.id === id ? { ...x, status: 'accepted' } : x).filter(x => x.status === 'pending');
    const history = [...(cur.history || []), { rev: cur.rev || 0, at: Date.now(), text: cur.text, why: `采纳提案：${p.summary}` }].slice(-30);
    await sdk.putChatDoc(OUTLINE, { ...cur, text, pending, history, rev: (cur.rev || 0) + 1 });
}

export async function rejectProposal(id) {
    const cur = getOutline();
    await sdk.putChatDoc(OUTLINE, { ...cur, pending: (cur.pending || []).filter(x => x.id !== id) });
}

export async function restoreOutline(rev) {
    const cur = getOutline();
    const h = (cur.history || []).find(x => x.rev === rev);
    if (!h) throw new Error('历史版本不存在');
    await saveOutline({ text: h.text }, `回滚到 r${rev}`);
}

// ---------------------------------------------------------------- room

/** Recent user inputs (what the player actually asked for), newest last. */
function recentUserInputs(upTo, n = 6) {
    const chat = sdk.ctx().chat;
    const out = [];
    for (let i = Math.min(upTo ?? chat.length - 1, chat.length - 1); i >= 0 && out.length < n; i--) {
        const m = chat[i];
        if (!m?.is_user) continue;
        const t = String(m.extra?.agentrp?.director?.input ?? m.mes ?? '').replace(/<[^>]+>/g, '').trim();
        if (t) out.unshift(`- ${t.slice(0, 200)}`);
    }
    return out.join('\n');
}

/**
 * Cold start: draft a full outline for a chat that has none (from the card, world book, opening and what has
 * happened so far). Written straight into the outline (rev 1) — the user can edit or discuss it afterwards.
 */
let drafting = null;
export async function draftOutline({ chatId = curChat(), reason = 'auto' } = {}) {
    if (drafting) return drafting;
    drafting = (async () => {
        const cur = getOutline();
        if (cur.text?.trim() && reason !== 'redraft') return null;
        const c = sdk.ctx();
        const ch = c.characters?.[c.characterId];
        if (!ch) return null;
        const { cardLore } = await import('./cardprep.js');
        const { state } = sdk.latestState();
        const sys = await sdk.systemPrompt('grand-draft');
        const user = [
            `【角色卡】${ch.name}\n${String(ch.data?.description || ch.description || '').slice(0, 8000)}`,
            ch.data?.scenario || ch.scenario ? `【场景】\n${String(ch.data?.scenario || ch.scenario).slice(0, 2000)}` : '',
            `【世界书（节选）】\n${await cardLore(c, ch, 10000)}`,
            `【主角】${sdk.charInfo().user}\n${sdk.charInfo().persona || '（未设定）'}`,
            `【目前的正文】\n${sdk.recentStory(4, { maxChars: 8000 }) || String(c.chat?.[0]?.mes || '').slice(0, 4000)}`,
            recentUserInputs() ? `【用户的输入】\n${recentUserInputs()}` : '',
            ecologySummary(state?.ecology, { max: 1200 }) ? `【镜头外】\n${ecologySummary(state.ecology, { max: 1200 })}` : '',
        ].filter(Boolean).join('\n\n');
        const text = String(await sdk.callRole('grand', [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 12000 }) || '')
            .replace(/^```(?:markdown|md)?\s*/i, '').replace(/```\s*$/, '').trim();
        if (!/##\s/.test(text)) throw new Error('大导演没有给出可用的大纲');
        if (curChat() !== chatId) throw new sdk.StaleFloorError();
        if (getOutline().text?.trim() && reason !== 'redraft') return null; // user wrote one meanwhile
        const list = sections(text);
        if (!list.some(x => x.name === PROTECTED)) list.push({ name: PROTECTED, body: '（暂无）' });
        await setOutlineText(joinSections(list), reason === 'auto' ? '大导演自动起草' : '大导演重新起草', { chatId });
        return { summary: '已起草大纲' };
    })().finally(() => { drafting = null; });
    return drafting;
}

export function getRoom() { const r = sdk.chatDoc(ROOM); return r && Array.isArray(r.messages) ? r : { messages: [] }; }

function storyDigest() {
    // Long-range memory: the database plugin's summary index if present, else compressed recent floors.
    const c = sdk.ctx();
    let idx = '';
    try {
        const t = globalThis.AutoCardUpdaterAPI?.exportTableAsJson?.();
        const sheet = t && Object.values(t).find(x => ['纪要表', '总结表'].includes(String(x?.name || '').trim()));
        if (sheet?.content?.length > 1) {
            const head = sheet.content[0];
            const si = head.findIndex(h => ['概览', '概要'].includes(String(h).trim()));
            idx = sheet.content.slice(1).map((r, i) => `${i + 1}. ${r[si] ?? r.slice(1).join(' ')}`).join('\n');
        }
    } catch { /* optional */ }
    return { summary: idx.slice(-8000), recent: sdk.recentStory(4, { maxChars: 9000 }), floors: c.chat.length };
}

/** Send a message to the grand director; streams nothing (keeps it simple), returns { reply, proposal }. */
function roomContext() {
    const outline = getOutline();
    const { state } = sdk.latestState();
    const d = storyDigest();
    return [
        `【当前大纲】\n${outline.text || '（还没有大纲。可以和用户一起从零写起，用提案的形式给出初稿。）'}`,
        d.summary ? `【故事纪要（数据库）】\n${d.summary}` : '',
        `【最近正文】\n${d.recent}`,
        `【世界】\n${worldSummary(state.world, { withSecrets: true, max: 2500 }) || '（暂无）'}`,
        `【生态】\n${ecologySummary(state.ecology, { max: 2500, withKnowledge: true }) || '（暂无）'}`,
    ].filter(Boolean).join('\n\n');
}

/** Ask the model for a reply to the room as it is now (last message must be the user's). */
async function answer(chatId) {
    const room = getRoom();
    const sys = await sdk.systemPrompt('grand');
    const history = room.messages.slice(-16).map(m => ({ role: m.role, content: m.content }));
    const messages = [{ role: 'system', content: `${sys}\n\n${roomContext()}` }, ...history];
    const reply = String(await sdk.callRole('grand', messages) || '').trim();
    if (!reply) throw new Error('大导演没有回复');
    if (curChat() !== chatId) throw new Error('聊天已切换，这条回复没有保存');
    const p = parseProposal(reply);
    const proposal = p ? await addProposal(p, 'room', { chatId }) : null;
    const clean = reply.replace(/<outline_proposal>[\s\S]*?<\/outline_proposal>/i, '').trim();
    const r2 = getRoom();
    await sdk.putChatDoc(ROOM, { messages: [...r2.messages, { role: 'assistant', content: clean || '（已提出修订提案）', at: Date.now(), proposalId: proposal?.id }].slice(-200) }, { chatId });
    return { reply: clean, proposal };
}

/** Send a message to the grand director; returns { reply, proposal }. */
export async function talk(userText) {
    const chatId = curChat();
    const room = getRoom();
    await sdk.putChatDoc(ROOM, { messages: [...room.messages, { role: 'user', content: userText, at: Date.now() }].slice(-200) }, { chatId });
    return answer(chatId);
}

/** Re-ask for the last unanswered user message (after a failed/timed-out reply) without duplicating it. */
export async function retryLast() {
    const room = getRoom();
    if (room.messages.at(-1)?.role !== 'user') throw new Error('没有待回答的消息');
    return answer(curChat());
}

export async function clearRoom() { await sdk.putChatDoc(ROOM, { messages: [] }); }

// ---------------------------------------------------------------- post-floor review

export const grand = {
    async review(id, doc, state, { token, turn } = {}) {
        const s = await sdk.settings();
        const chatId = token?.chatId ?? curChat();
        const sys = await sdk.systemPrompt('grand-review');
        const inputs = recentUserInputs(id);
        const user = [
            `【当前大纲】\n${doc.text}`,
            inputs ? `【用户最近的输入】（他想往哪走）\n${inputs}` : '',
            `【最近正文】\n${sdk.recentStory(3, { upTo: id, maxChars: 8000 })}`,
            `【世界】\n${worldSummary(state.world, { withSecrets: true, max: 2000 }) || '（暂无）'}`,
            `【生态】\n${ecologySummary(state.ecology, { max: 2000 }) || '（暂无）'}`,
        ].filter(Boolean).join('\n\n');
        const out = await sdk.callRoleJson('grand', [{ role: 'system', content: sys }, { role: 'user', content: user }], {
            validate: (o) => { if (!o || typeof o !== 'object') throw new Error('不是对象'); },
        });
        sdk.assertToken(token);
        if (curChat() !== chatId) throw new sdk.StaleFloorError();
        const notes = [];
        const prog = Array.isArray(out.progress) ? out.progress.filter(x => String(x).trim()).slice(0, 3) : [];
        // Re-read: the user may have edited the outline or accepted a proposal while the model was thinking.
        let fresh = getOutline();
        if (prog.length) {
            const list = sections(fresh.text);
            const i = list.findIndex(x => x.name === '进度');
            const line = prog.map(x => `- ${x}`).join('\n');
            if (i >= 0) list[i] = { name: '进度', body: trimProgress([list[i].body.replace(/^（已经发生的关键节点。）$/m, '').trim(), line].filter(Boolean).join('\n')) };
            else list.splice(Math.max(0, list.length - 1), 0, { name: '进度', body: line });
            await setOutlineText(joinSections(list), '拍后复盘：更新进度', { chatId, archive: false });
            notes.push(`进度 +${prog.length}`);
        }
        if (out.proposal?.sections && Object.keys(out.proposal.sections).length) {
            if (s.grandMode === 'auto' && out.drift !== 'major') {
                fresh = getOutline();
                await setOutlineText(applySections(fresh.text, out.proposal.sections), `自动：${out.proposal.summary || ''}`, { chatId });
                notes.push('自动修订');
            } else {
                await addProposal({ summary: out.proposal.summary || '复盘建议', sections: out.proposal.sections }, 'review', { chatId });
                notes.push('新提案');
            }
        }
        // Remember which AI turn was reviewed (rerolls of the same floor don't review again).
        fresh = getOutline();
        await sdk.putChatDoc(OUTLINE, { ...fresh, lastReview: { turn, at: Date.now() } }, { chatId });
        return { summary: [out.note, ...notes].filter(Boolean).join('；') || '无变化' };
    },
};
