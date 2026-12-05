// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 卡预备（导入卡时自动跑一遍，打开卡时补跑缺的）：世界画像、卡生态池、格式分析。
// 这些都是"按卡"的一次性工作，提前做好，游玩时就不用等。
import * as sdk from './sdk.js';

const LOG = '[AgentRP·卡预备]';
const running = new Set();

export async function cardLore(c, ch, limit = 24000) {
    const books = [];
    const primary = ch?.data?.extensions?.world;
    if (!primary) return '';
    try {
        const w = await c.loadWorldInfo(primary);
        for (const e of Object.values(w?.entries || {})) if (!e.disable && String(e.content || '').trim()) books.push(`# ${e.comment || ''}\n${String(e.content).slice(0, 1500)}`);
    } catch { /* optional */ }
    return books.join('\n\n').slice(0, limit);
}

/**
 * Adapt the global prototypes to this card (only when no pool exists).
 * `mode: 'append'` keeps the card's existing templates (e.g. imported pools) and adds new ones.
 */
export async function ensureCardPool(avatar, { force = false, mode = 'replace' } = {}) {
    const c = sdk.ctx();
    const ch = c.characters.find(x => x.avatar === avatar);
    if (!ch) return null;
    const have = await sdk.api('/studio/cardpool?card=' + encodeURIComponent(avatar)).catch(() => null);
    if (have && !force) return have;
    const protos = await sdk.api('/studio/material/list?kind=prototype&limit=100').catch(() => ({ rows: [] }));
    const sys = await sdk.systemPrompt('cardpool');
    const user = [
        `【角色卡】${ch.name}\n${String(ch.data?.description || ch.description || '').slice(0, 8000)}`,
        `【世界书（节选）】\n${await cardLore(c, ch, 16000)}`,
        (protos.rows || []).length
            ? `【通用叙事原型】\n${protos.rows.map(p => `- ${p.id}「${p.name}」（${p.category}）${p.premise}`).join('\n')}`
            : `【通用事件类别】（素材库里没有叙事原型时用这些类别作参考，按这张卡的世界改造）\n${(await import('./pipeline.js')).FALLBACK_KINDS.split('；').map(x => `- ${x}`).join('\n')}`,
    ].join('\n\n');
    const out = await sdk.callRoleJson('curator', [{ role: 'system', content: sys }, { role: 'user', content: user }], {
        maxTokens: 12000,
        validate: (o) => { if (!Array.isArray(o?.templates) || o.templates.length < 3) throw new Error('templates 太少'); },
    });
    const rows = out.templates.slice(0, 24).map((t, i) => ({ ...t, id: `${String(t.id || 'tpl' + i).replace(/[^\w-]/g, '_')}@${avatar.slice(0, 24)}`, card: avatar, cardName: ch.name }));
    await sdk.api('/studio/material/import', { method: 'POST', body: { kind: 'template', rows: await mergeTemplates(avatar, rows, mode), mode: 'replace' } });
    if (mode !== 'append' || !have) await sdk.api('/studio/cardpool', { method: 'POST', body: { card: avatar, pool: { cardName: ch.name, digest: out.digest || '', worldGrammar: out.worldGrammar || [], actorGrammar: out.actorGrammar || [], source: 'auto' } } });
    return out;
}

/** Replace (or append to) this card's templates, keep everyone else's. */
async function mergeTemplates(avatar, rows, mode = 'replace') {
    const all = [];
    for (let off = 0; ; off += 100) {
        const page = await sdk.api(`/studio/material/list?kind=template&offset=${off}&limit=100`);
        all.push(...page.rows.map(({ _uses, ...r }) => r));
        if (all.length >= page.total || !page.rows.length) break;
    }
    if (mode === 'append') { const have = new Set(all.filter(r => r.card === avatar).map(r => r.name)); return [...all, ...rows.filter(r => !have.has(r.name))]; }
    return [...all.filter(r => r.card !== avatar), ...rows];
}

/** World profile for a card (same as the pipeline's lazy path, but run ahead of play). */
export async function ensureProfile(avatar, { force = false } = {}) {
    if (!force) { const p = await sdk.api('/studio/profile?card=' + encodeURIComponent(avatar)).catch(() => null); if (p?.modules?.length) return p; }
    const c = sdk.ctx();
    const ch = c.characters.find(x => x.avatar === avatar);
    if (!ch) return null;
    const sys = await sdk.systemPrompt('world-profile');
    const first = String(ch.data?.first_mes || ch.first_mes || '').slice(0, 4000);
    const user = `【角色卡】${ch.name}\n${String(ch.data?.description || ch.description || '').slice(0, 8000)}\n\n【开场】\n${first}\n\n【世界书（节选）】\n${await cardLore(c, ch)}`;
    const profile = await sdk.callRoleJson('world', [{ role: 'system', content: sys }, { role: 'user', content: user }], {
        validate: (o) => { if (!Array.isArray(o?.modules) || !o.modules.length) throw new Error('modules 为空'); },
    });
    profile.modules = profile.modules.slice(0, 8).map((m, i) => ({ ...m, id: String(m.id || `m${i}`).replace(/[^\w-]/g, '_') }));
    await sdk.api('/studio/profile', { method: 'POST', body: { card: avatar, profile } });
    return profile;
}

/** Run every per-card preparation that is missing (background, never throws). */
const failedAt = new Map(); // avatar → last failure time (back off 30 min, unless forced)
export async function prepareCard(avatar, { force = false, reason = '' } = {}) {
    const s = await sdk.settings().catch(() => null);
    if (!s?.enabled || !avatar || running.has(avatar)) return;
    if (!force && Date.now() - (failedAt.get(avatar) || 0) < 30 * 60 * 1000) return;
    running.add(avatar);
    const tag = `卡预备·${avatar.replace(/\.png$/, '').slice(0, 16)}`;
    try {
        if (s.modules?.world) await sdk.step(`${tag}·世界画像`, -1, () => ensureProfile(avatar, { force }));
        if (s.modules?.curator) await sdk.step(`${tag}·卡生态池`, -1, () => ensureCardPool(avatar, { force }));
        if (s.modules?.analyst) {
            const { analyseFormats } = await import('./pipeline.js');
            await sdk.step(`${tag}·格式分析`, -1, () => analyseFormats({ force, avatar }));
        }
        console.info(LOG, avatar, '完成', reason);
        const failed = sdk.getRunLog().some(e => e.floor === -1 && e.step.startsWith(tag) && e.status === 'fail' && e.at > Date.now() - 15 * 60 * 1000);
        if (failed) failedAt.set(avatar, Date.now()); else failedAt.delete(avatar);
    } finally { running.delete(avatar); }
}

export function initCardPrep() {
    const c = sdk.ctx();
    // New import: prepare right away (in the background).
    // dshRP / Luker emit CHARACTER_IMPORTED; vanilla SillyTavern doesn't — there the card is prepared on first open.
    if (c.eventTypes.CHARACTER_IMPORTED) c.eventSource.on(c.eventTypes.CHARACTER_IMPORTED, (d) => { if (d?.avatar) sdk.queue('cardprep', () => prepareCard(d.avatar, { reason: 'import' })); });
    // Opening a card that was imported before AgentRP existed: fill in what is missing.
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => {
        const av = sdk.ctx().characters?.[sdk.ctx().characterId]?.avatar;
        if (av) sdk.queue('cardprep', () => prepareCard(av, { reason: 'open' }));
    });
}
