// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 流水线（PLAN.md §9.2）：素材挑选、世界推演、生态、大导演复盘、格式分析。
// 拍前：curate() 由导演在调用导演预设之前执行，结果写进导演的附加材料。
// 拍后：afterFloor(id) 由小剧场完成后排入后台队列：world → ecology → grand。
import * as sdk from './sdk.js';

const LOG = '[AgentRP·流水线]';
const { ctx } = sdk;

// ---------------------------------------------------------------- shared views

/** Compact world summary for prompts (public + discoverable; secrets only when `withSecrets`). */
export function worldSummary(world, { withSecrets = false, max = 3000 } = {}) {
    if (!world?.modules) return '';
    const lines = [];

    for (const m of Object.values(world.modules)) {
        const recs = (m.records || []).filter(r => withSecrets || r.visibility !== 'secret');
        if (!recs.length) continue;
        lines.push(`【${m.name || m.id}】`);
        for (const r of recs.slice(0, 8)) lines.push(`- ${r.label}（${r.status}${r.visibility === 'secret' ? '·秘密' : r.visibility === 'discoverable' ? '·可发现' : ''}）：${r.summary}`);
    }
    const s = lines.join('\n');
    return s.length > max ? s.slice(0, max) + '…' : s;
}

/** Compact ecology summary: who is where doing what; ongoing events. */
export function ecologySummary(eco, { max = 3500, withKnowledge = false } = {}) {
    if (!eco?.actors && !eco?.events) return '';
    const lines = [];
    const actors = (eco.actors || []).filter(a => !a.onscreen);
    if (actors.length) {
        lines.push('【镜头外的人】');
        for (const a of actors.slice(0, 18)) {
            let l = `- ${a.name}：${a.location ? a.location + '，' : ''}${a.activity || ''}${a.goal ? `（想：${a.goal}）` : ''}`;
            if (withKnowledge && a.knows?.length) l += `；知道：${a.knows.slice(0, 3).map(k => `${k.what}(${k.how})`).join('；')}`;
            lines.push(l);
        }
    }
    const ev = (eco.events || []).filter(e => e.status !== '已结束' && e.visibility !== 'secret');
    if (ev.length) {
        lines.push('【正在发生的事】');
        for (const e of ev.slice(0, 10)) lines.push(`- ${e.name}（${e.where || '某处'}，${e.status}）：${e.progress || ''}`);
    }
    const s = lines.join('\n');
    return s.length > max ? s.slice(0, max) + '…' : s;
}

/** The outline section(s) the small director should see: 当前阶段 + 可能发生的剧情. */
export function outlineNear(doc) {
    const text = doc?.text || '';
    if (!text.trim()) return '';
    const sec = (name) => { const m = text.match(new RegExp(`##\\s*${name}[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)`)); return m ? m[1].trim() : ''; };
    const parts = [];
    const cur = sec('当前阶段'), fut = sec('可能发生的剧情'), req = sec('用户的硬性要求'), dir = sec('主题与终局方向');
    if (dir) parts.push(`方向：${dir.slice(0, 600)}`);
    if (cur) parts.push(`当前阶段：${cur.slice(0, 1200)}`);
    if (fut) parts.push(`可能发生：${fut.slice(0, 1200)}`);
    if (req) parts.push(`用户要求：${req.slice(0, 800)}`);
    return parts.join('\n\n');
}

// ---------------------------------------------------------------- curator (pre-floor)

function materialLine(ref, kind, r) {
    if (kind === 'daily') return `[${ref}] 日常剧情卡「${r.title}」场景：${r.setting}；活动：${r.surfaceActivity}；主动：${r.initiative}；摩擦：${r.friction}；误会：${r.misunderstanding}；微变化：${r.microChange}；收束：${r.naturalStop}`;
    if (kind === 'template') return `[${ref}] 本卡生态模板「${r.name}」${r.focus === 'others' ? '（别人的生活）' : ''}${r.form}${r.entry ? `；主角入口：${r.entry}` : ''}；地点：${(r.locations || []).join('、')}；可能的人：${(r.likelyActors || []).join('、')}；可能发展：${(r.possibleDevelopments || []).slice(0, 5).join('；')}`;
    return `[${ref}] 叙事原型「${r.name}」（${r.category}）${r.premise}；压力：${(r.pressures || []).join('；')}；可能发展：${(r.developments || []).slice(0, 4).join('；')}`;
}

/**
 * Pick 3-5 materials fitting the current scene (model-based, after keyword prefilter).
 * Returns { text, picks } or null. `userInput` = this turn's text.
 */
/** Generic event categories (no source text) — fallback when the material library is empty. */
export const FALLBACK_KINDS = [
    '公共空间/设施的使用冲突与临时调度', '规则或通知变动引起的误解与连锁反应', '临时搭档、分组或交换任务', '物品遗失、借还或错拿引出的接触',
    '流言与信息差的传播和澄清', '小型竞争或评比（成绩、名额、资源）', '求助与互助、欠下或偿还人情', '集体活动的筹备与分工摩擦',
    '日常习惯被打乱（作息、食物、天气、交通）', '旧识重逢或第三方牵线的新相识', '误会的产生与当面化解', '秘密被部分撞见',
    '权威方（老师/上司/管理者）的检查、约谈或安排', '组织内部的派系拉人与站队', '长期目标的阶段性挫折或小突破', '节日、纪念日或特殊日子的安排',
].join('；');

export async function curate(userInput, { floor, signal } = {}) {
    const s = await sdk.settings();
    if (!s.enabled || !s.modules?.curator) return null;
    const c = ctx();
    const card = sdk.charInfo().avatar;
    const { state } = sdk.latestState();
    const story = sdk.recentStory(3, { maxChars: 6000 });
    const outline = outlineNear(sdk.chatDoc('agentrp_outline'));
    const env = [worldSummary(state.world, { max: 1500 }), ecologySummary(state.ecology, { max: 1500 })].filter(Boolean).join('\n');
    // Retrieval leans on the user's input and where the protagonist is right now; the outline adds direction.
    const persona = sdk.charInfo().persona;
    const query = [userInput, story.slice(-1200), outline.slice(0, 300)].join('\n');
    const usedRecently = [];
    for (let i = c.chat.length - 1, n = 0; i >= 0 && n < 12; i--) {
        const picks = c.chat[i]?.extra?.agentrp?.director?.curated;
        if (Array.isArray(picks)) { n++; for (const p of picks) if (p?.key) usedRecently.push(p.key); }
    }
    const pool = await sdk.api('/studio/material/search', { method: 'POST', body: { query, boost: [userInput, persona.slice(0, 200)].join('\n'), card, limit: s.curatorPrefilter || 40, exclude: usedRecently, floor: floor ?? c.chat.length } });
    const refs = new Map();
    const lines = pool.map((p, i) => { const ref = `${p.kind[0]}${i}`; refs.set(ref, p); return materialLine(ref, p.kind, p.row); });
    // Empty library (fresh install, no pack imported): the curator invents candidates itself from the card's
    // eco-pool grammar + the current story, so the feature works the same without any bundled material.
    const pool2 = lines.length ? null : await sdk.api('/studio/cardpool?card=' + encodeURIComponent(card)).catch(() => null);
    const sys = await sdk.systemPrompt('curator');
    const count = Number(s.curatorCount) || 4;
    const user = [
        `【当前剧情】\n${story}\n\n【用户本轮输入】\n${userInput}`,
        persona ? `【主角】${sdk.charInfo().user}\n${persona}` : '',
        outline ? `【大纲近处】\n${outline}` : '',
        env ? `【世界与生态摘要】\n${env}` : '',
        lines.length ? `【候选素材】（共 ${lines.length} 份）\n${lines.join('\n')}` : `【候选素材】素材库是空的。请你自己构思 ${count} 份候选（ref 用 n1、n2…），写法和素材一样是「机制」而不是剧本：参考这张卡的世界语法和人物语法，以及下面的通用事件类别。${pool2 ? `\n世界语法：${(pool2.worldGrammar || []).join('；')}\n人物语法：${(pool2.actorGrammar || []).join('；')}` : ''}\n通用事件类别：${FALLBACK_KINDS}`,
        `请挑 ${count} 份左右，其中至少 ${Math.max(1, count - 1)} 份给主角线。`,
    ].filter(Boolean).join('\n\n');
    const out = await sdk.callRoleJson('curator', [{ role: 'system', content: sys.replace('{{count}}', String(count)).replace('{{main}}', String(Math.max(1, count - 1))) }, { role: 'user', content: user }], {
        signal,
        validate: (o) => { if (!Array.isArray(o?.picks)) throw new Error('缺少 picks 数组'); },
    });
    const invented = (ref, p) => ({ kind: 'invented', id: ref, title: String(p.title || p.adapt || '').slice(0, 24) || '构思', row: {} });
    const picks = (out.picks || []).map(p => { const ref = String(p.ref || '').trim(); return { ...p, item: refs.get(ref) || (!lines.length && /^n\d+/.test(ref) ? invented(ref, p) : null) }; }).filter(p => p.item).slice(0, 6);
    if (!picks.length) return { text: '', picks: [] };
    for (const p of picks.filter(p => p.item.kind !== 'invented')) void sdk.api('/studio/material/use', { method: 'POST', body: { kind: p.item.kind, id: p.item.id, card, floor: floor ?? c.chat.length } }).catch(() => {});
    const isOthers = (p) => p.for === 'others' || p.distance === 'offscreen';
    const mine = picks.filter(p => !isOthers(p)), others = picks.filter(isOthers);
    const line = (p, i) => `${i + 1}. 【${p.item.title}】${p.adapt}${p.why ? `\n   （为何此刻：${p.why}）` : ''}`;
    const text = [
        mine.length ? `▸ 主角线（主角此刻可能展开的剧情）\n${mine.map(line).join('\n')}` : '',
        others.length ? `▸ 别人的生活（此刻别处在发生的事，可能交汇也可能不）\n${others.map(line).join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
    return {
        text, direction: out.direction === 'open' ? 'open' : 'clear',
        picks: picks.map(p => ({ key: `${p.item.kind}:${p.item.id}`, title: p.item.title, kind: p.item.kind, adapt: p.adapt, why: p.why, for: isOthers(p) ? 'others' : 'protagonist' })),
    };
}

/** Extra context block for the small director (outline + world/ecology + curated materials). */
export async function directorMaterials(userInput, { floor, signal } = {}) {
    const s = await sdk.settings();
    if (!s.enabled) return { text: '', curated: null };
    const { state } = sdk.latestState();
    const blocks = [];
    const outline = s.modules?.grand ? outlineNear(sdk.chatDoc('agentrp_outline')) : '';
    if (outline) blocks.push(`【大纲·当前阶段】\n${outline}`);
    const env = [s.modules?.world ? worldSummary(state.world) : '', s.modules?.ecology ? ecologySummary(state.ecology) : ''].filter(Boolean).join('\n');
    if (env) blocks.push(`【世界与生态（主角并不知道，除非亲历或被告知）】\n${env}`);
    let curated = null;
    if (s.modules?.curator) {
        curated = await sdk.step('素材挑选', floor, () => curate(userInput, { floor, signal }));
        if (curated?.text) blocks.push(`【备选素材（可采纳、改写或不用）】\n${curated.text}`);
    }
    if (!blocks.length) return { text: '', curated };
    const head = await sdk.prompt('director-brief');
    return { text: `${head}\n\n${blocks.join('\n\n')}`, curated };
}

/** Module on? (studio master switch AND the module's own switch). */
export async function moduleOn(name) {
    const s = await sdk.settings();
    return !!(s.enabled && s.modules?.[name]);
}

/** Number of AI floors up to and including index `id` (cadences count AI turns, not messages). */
export function aiFloorNo(id) {
    let n = 0;
    const chat = ctx().chat;
    for (let i = 0; i <= id && i < chat.length; i++) if (chat[i] && !chat[i].is_user && !chat[i].is_system) n++;
    return n;
}

// ---------------------------------------------------------------- world (post-floor)

async function ensureProfile(card) {
    const { ensureProfile: prep } = await import('./cardprep.js');
    return prep(card);
}

/** `floorNo` and module.turn are AI-floor numbers. Gaps: every=1, daily=2, on-event=3, weekly=4 AI turns. */
export function dueModules(profile, world, floorNo) {
    return (profile?.modules || []).filter(m => {
        const last = world?.modules?.[m.id]?.turn ?? -99;
        const gap = { every: 1, daily: 2, weekly: 4, 'on-event': 3 }[m.cadence] ?? 1;
        return floorNo - last >= gap;
    });
}

/**
 * Theater blocks of floor `id` (what this card's theater templates wrote outside the narrative), as plain text for
 * world/ecology. Tags come from the user's own templates, so any theater works.
 */
async function offscreenText(msg) {
    const { getTheaterSettings, templatesFor, outputTagOf } = await import('./theater.js');
    const c = ctx();
    const tags = [...new Set(templatesFor(getTheaterSettings() || {}, c.characters?.[c.characterId]?.avatar).map(outputTagOf).filter(Boolean))];
    if (!tags.length) return '';
    const out = [];
    const re = new RegExp(`<(${tags.map(reEsc).join('|')})>([\\s\\S]*?)<\\/\\1>`, 'gi');
    for (const m of String(msg?.mes || '').matchAll(re)) out.push(`〔${m[1]}〕\n${m[2].replace(/<[^>]+>/g, '').trim()}`);
    return out.join('\n\n').slice(0, 9000);
}

export async function runWorld(id, token, { force = false } = {}) {
    if (!force && !await moduleOn('world')) return null;
    const c = ctx(), msg = c.chat[id];
    const card = sdk.charInfo().avatar;
    if (!card || !msg) return null;
    const profile = await ensureProfile(card);
    if (!profile?.modules?.length) return null;
    sdk.assertToken(token);
    const prev = sdk.stateAt(id - 1).state;
    const world = structuredClone(prev.world || { modules: {} });
    const turn = aiFloorNo(id);
    const due = force ? profile.modules : dueModules(profile, world, turn);
    if (!due.length) return null;
    const sys = await sdk.systemPrompt('world');
    const cur = Object.fromEntries(profile.modules.map(m => [m.id, { name: m.name, records: world.modules?.[m.id]?.records || [] }]));
    const user = [
        `【世界画像】\n${JSON.stringify({ digest: profile.digest, modules: profile.modules.map(m => ({ id: m.id, name: m.name, duty: m.duty, focus: m.focus })) })}`,
        `【当前世界】\n${JSON.stringify({ time: world.time || '', modules: cur })}`,
        `【本楼正文】\n${sdk.narrativeOf(msg.mes).slice(0, 8000)}`,
        `【正文之外（小剧场）】\n${(await offscreenText(msg)) || '（无）'}`,
        `【生态信号】\n${ecologySummary(prev.ecology, { max: 1500 }) || '（无）'}`,
        `【到期模块】${due.map(m => m.id).join(', ')}`,
    ].join('\n\n');
    const out = await sdk.callRoleJson('world', [{ role: 'system', content: sys }, { role: 'user', content: user }], {
        validate: (o) => { if (!Array.isArray(o?.modules)) throw new Error('缺少 modules'); },
    });
    world.modules = world.modules || {};
    const dueIds = new Set(due.map(m => m.id));
    for (const m of out.modules) {
        const mid = String(m.id || '');
        if (!dueIds.has(mid) || !Array.isArray(m.records)) continue;
        const prevRecs = new Map((world.modules[mid]?.records || []).map(r => [r.id, r]));
        const recs = m.records.filter(r => r && r.id && r.label).slice(0, 14).map(r => {
            const old = prevRecs.get(r.id);
            // Ended stays ended.
            if (old?.status === '已结束' && r.status !== '已结束') return old;
            return { id: String(r.id), label: String(r.label), status: String(r.status || '进行中'), summary: String(r.summary || ''), visibility: ['public', 'discoverable', 'secret'].includes(r.visibility) ? r.visibility : 'public', knownBy: Array.isArray(r.knownBy) ? r.knownBy.slice(0, 10) : [] };
        });
        world.modules[mid] = { id: mid, name: profile.modules.find(x => x.id === mid)?.name || mid, records: recs, floor: id, turn };
    }
    // Story time belongs to the narrative, never to the world module (an advanced date here once made the director
    // write the wrong weekday, and the main model then spent its whole budget reconciling the contradiction).
    delete world.time;
    world.digest = String(out.digest || '');
    world.floor = id;
    // Saved together with ecology (one chat save per floor); ecology off → save here.
    await sdk.putState(id, { world }, { token, save: !await moduleOn('ecology') });
    return { summary: world.digest };
}

// ---------------------------------------------------------------- ecology (post-floor)

function normId(s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[^\w\u4e00-\u9fff-]/g, '').slice(0, 40); }

export function mergeEcology(prev, out, floor) {
    const removed = new Set((Array.isArray(out?.removed) ? out.removed : []).map(String));
    const actors = new Map((prev?.actors || []).filter(a => !removed.has(a.id) && !removed.has(a.name)).map(a => [a.id, a]));
    const byName = new Map((prev?.actors || []).map(a => [a.name, a.id]));
    const placeLike = /(教室|办公室|会议室|活动室|走廊|大厅|食堂|体育馆|图书馆|宿舍楼?|中心|广场|操场|楼层?|校门|商店|店内?)$/;
    for (const a of Array.isArray(out?.actors) ? out.actors : []) {
        if (!a?.name) continue;
        if (placeLike.test(String(a.name).trim()) && !/[的里]/.test(a.name)) continue; // a place mistaken for a person
        if (removed.has(String(a.id || '')) || removed.has(String(a.name))) continue;
        const id = byName.get(a.name) || normId(a.id || a.name) || normId(a.name);
        const old = actors.get(id) || {};
        actors.set(id, {
            ...old, id, name: String(a.name),
            location: String(a.location ?? old.location ?? ''), activity: String(a.activity ?? old.activity ?? ''),
            goal: String(a.goal ?? old.goal ?? ''), concern: String(a.concern ?? old.concern ?? ''), next: String(a.next ?? old.next ?? ''),
            knows: Array.isArray(a.knows) ? a.knows.slice(0, 12) : (old.knows || []),
            onscreen: !!a.onscreen, updated: floor,
        });
        byName.set(a.name, id);
    }
    // Keep at most 40: drop the stalest off-screen anonymous ones first.
    let list = [...actors.values()].sort((x, y) => (y.updated ?? 0) - (x.updated ?? 0));
    if (list.length > 40) list = list.slice(0, 40);
    const events = new Map((prev?.events || []).map(e => [e.id, e]));
    for (const e of Array.isArray(out?.events) ? out.events : []) {
        if (!e?.name) continue;
        const id = normId(e.id || e.name);
        const old = events.get(id);
        if (old?.status === '已结束') continue; // terminal
        events.set(id, { ...old, id, name: String(e.name), status: String(e.status || '进行中'), where: String(e.where || ''), who: Array.isArray(e.who) ? e.who : [], progress: String(e.progress || ''), visibility: ['public', 'discoverable', 'secret'].includes(e.visibility) ? e.visibility : 'public', knownBy: Array.isArray(e.knownBy) ? e.knownBy : [], updated: floor, created: old?.created ?? floor });
    }
    // Ended events older than 10 floors are dropped from the live state.
    const evList = [...events.values()].filter(e => !(e.status === '已结束' && floor - (e.updated ?? floor) > 10)).slice(-30);
    // Places merge by name (the model only lists places whose state changed).
    const placeMap = new Map((prev?.places || []).map(p => [p.name, p]));
    for (const p of Array.isArray(out?.places) ? out.places : []) if (p?.name) placeMap.set(String(p.name), { name: String(p.name), state: String(p.state || '') });
    const places = [...placeMap.values()].slice(-15);
    return { digest: String(out?.digest || prev?.digest || ''), actors: list, events: evList, places, floor };
}

/** "Others' life" materials the curator picked for the user turn that produced floor `id`. */
function lifeMaterials(id) {
    const chat = ctx().chat;
    for (let i = id - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m?.is_user) continue;
        const picks = (m.extra?.agentrp?.director?.curated || []).filter(p => p.for === 'others' || p.distance === 'offscreen');
        return picks.map(p => `- 【${p.title}】${p.adapt}`).join('\n');
    }
    return '';
}

export async function runEcology(id, token) {
    if (!await moduleOn('ecology')) return null;
    const c = ctx(), msg = c.chat[id];
    if (!msg) return null;
    sdk.assertToken(token);
    const prev = sdk.stateAt(id - 1).state;
    // The world written for this floor (same run) is newer than the previous floor's.
    const worldNow = msg.extra?.agentrp?.state?.world || prev.world;
    const sys = await sdk.systemPrompt('ecology');
    const narrative = sdk.narrativeOf(msg.mes).slice(0, 8000);
    const offscreen = await offscreenText(msg);
    const seen = `${narrative}\n${offscreen}`;
    // Delta protocol: people who appear in this floor (narrative or theaters) are sent in full; everyone else as
    // one line. The model returns only what changed; mergeEcology keeps the rest.
    const actors = prev.ecology?.actors || [];
    const inScene = actors.filter(a => a.name && seen.includes(a.name));
    const others = actors.filter(a => !inScene.includes(a));
    const full = inScene.map(({ updated, ...a }) => ({ ...a, knows: (a.knows || []).slice(-5) }));
    const brief = others.map(a => `${a.id}｜${a.name}｜${a.location || ''}｜${a.activity || ''}`).join('\n');
    const events = (prev.ecology?.events || []).filter(e => e.status !== '已结束' || id - (e.updated ?? id) <= 4).map(({ updated, created, ...e }) => e);
    const life = lifeMaterials(id);
    const user = [
        `【当前生态·本楼涉及的人（完整）】\n${JSON.stringify(full)}`,
        brief ? `【当前生态·其他人（一行一人：id｜姓名｜在哪｜在做什么）】\n${brief}` : '',
        `【当前生态·事件】\n${JSON.stringify(events)}`,
        (prev.ecology?.places || []).length ? `【当前生态·地点】\n${(prev.ecology.places).map(p => `${p.name}：${p.state}`).join('\n')}` : '',
        `【本楼正文】\n${narrative}`,
        `【正文之外（小剧场）】\n${offscreen || '（无）'}`,
        `【世界信号】\n${worldSummary(worldNow, { max: 2000 }) || '（无）'}`,
        life ? `【生活素材】\n${life}` : '',
        `主角是 ${sdk.charInfo().user || '{{user}}'}，不要把主角放进 actors。`,
    ].filter(Boolean).join('\n\n');
    const out = await sdk.callRoleJson('ecology', [{ role: 'system', content: sys }, { role: 'user', content: user }], {
        validate: (o) => { if (!Array.isArray(o?.actors)) throw new Error('缺少 actors'); },
    });
    const userName = sdk.charInfo().user;
    if (userName) out.actors = out.actors.filter(a => a?.name !== userName);
    const ecology = mergeEcology(prev.ecology, out, id);
    await sdk.putState(id, { ecology }, { token });
    return { summary: ecology.digest };
}

// ---------------------------------------------------------------- grand director review (post-floor)

export async function runGrandReview(id, token) {
    const s = await sdk.settings();
    if (!s.enabled || !s.modules?.grand || s.grandMode === 'manual') return null;
    let doc = sdk.chatDoc('agentrp_outline');
    const { grand, draftOutline } = await import('./grand.js');
    // Cold start: no outline yet → the grand director drafts one (so the feature works without any discussion).
    if (!doc?.text?.trim()) {
        if (s.grandAutoDraft === false) return null;
        const r = await draftOutline({ chatId: token?.chatId });
        return r ? { summary: '还没有大纲，已自动起草一份' } : null;
    }
    const turn = aiFloorNo(id);
    if (turn % Math.max(1, s.grandEvery || 3) !== 0) return null;
    // A reroll/swipe of the same floor must not review (and append progress) again.
    if (doc.lastReview?.turn === turn) return null;
    const { state } = sdk.stateAt(id);
    return grand.review(id, doc, state, { token, turn });
}

// ---------------------------------------------------------------- format analysis (per card)

export async function analyseFormats({ force = false, avatar } = {}) {
    const s = await sdk.settings();
    if (!s.modules?.analyst) return null;
    const c = ctx(), ch = avatar ? c.characters.find(x => x.avatar === avatar) : c.characters?.[c.characterId];
    if (!ch) return null;
    const card = ch.avatar;
    const cached = await sdk.api(`/studio/format?card=${encodeURIComponent(card)}`).catch(() => null);
    if (!force && cached?.formats?.length) return cached; // fixed after the first analysis
    // The prompt can only be assembled for the card that is open right now.
    if (c.characters?.[c.characterId]?.avatar !== card) return null;
    const { scanFormats } = await import('./formats.js');
    const scan = await scanFormats();
    if (!scan?.formats?.length) throw new Error('拿不到这张卡的完整提示词（需要聊天补全接口，且先打开这张卡的聊天）');
    const fmt = (f) => `### <${f.tag}>${f.active ? '' : '（提示词里没有定义，只在聊天楼层里出现）'}\n开场白里有：${f.greeting ? '是' : '否'}；最近 ${f.recentOf} 楼正文里出现：${f.recentFloors} 次${f.definition ? `\n定义原文：\n${f.definition}` : ''}`;
    const sys = await sdk.systemPrompt('analyst');
    const user = `【角色卡】${ch.name}\n【完整提示词】${scan.promptMessages} 条，约 ${scan.promptChars} 字（以下只列出其中的成对标签）\n\n${scan.formats.map(fmt).join('\n\n')}`;
    const out = await sdk.callRoleJson('analyst', [{ role: 'system', content: sys }, { role: 'user', content: user }], {
        validate: (o) => { if (!Array.isArray(o?.formats)) throw new Error('缺少 formats'); },
    });
    const known = new Map(scan.formats.map(f => [f.tag, f]));
    const { getTheaterSettings, templatesFor, outputTagOf } = await import('./theater.js');
    const { loadTheaterSettings } = await import('./theater.js');
    const theaterTags = new Set(templatesFor(getTheaterSettings() || await loadTheaterSettings().catch(() => ({})), card).map(outputTagOf).filter(Boolean));
    const formats = out.formats.slice(0, 40)
        .map(f => ({ ...f, tag: String(f.tag || '').split(/\s*[/|,，、]\s*/)[0].replace(/[<>\s]/g, '') }))
        .filter(f => f.tag && known.has(f.tag))
        .map(f => ({ ...f, owner: ['main', 'plugin', 'none'].includes(f.owner) ? f.owner : 'main', freq: ['every', 'often', 'once'].includes(f.freq) ? f.freq : undefined }))
        // Only tags the prompt defines can be written by the main reply; chat-only tags belong to some plugin…
        .map(f => (f.owner === 'main' && !known.get(f.tag).active ? { ...f, owner: 'plugin' } : f))
        // …or to one of this card's AgentRP theater templates.
        .map(f => (theaterTags.has(f.tag) && !known.get(f.tag).active ? { ...f, owner: 'theater', source: 'AgentRP 小剧场模板' } : f))
        // Keep the card's own wording for 补格式 (it rewrites a missing block exactly as the card defines it).
        .map(f => ({ ...f, rule: f.owner === 'main' ? known.get(f.tag).definition : undefined, pin: f.owner === 'main' && /状态|status/i.test(`${f.name || ''} ${f.tag || ''}`) }));
    const analysis = { sig: `${scan.promptMessages}:${scan.promptChars}`, formats, at: Date.now(), via: 'prompt' };
    await sdk.api('/studio/format', { method: 'POST', body: { card, analysis } });
    return analysis;
}

// ---------------------------------------------------------------- 补格式 (post-floor)

/** Card format list (fixed after the first analysis; user-editable in the studio). */
async function formatList(avatar) {
    const f = await sdk.api('/studio/format?card=' + encodeURIComponent(avatar)).catch(() => null);
    return Array.isArray(f?.formats) ? f.formats : [];
}

/** Raw card rule text for a format tag: world-book entries / regex scripts that mention it. */
async function formatRules(ch, tag) {
    const c = ctx();
    const out = [];
    const re = new RegExp(`<\\/?${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s>]`, 'i');
    const books = [ch?.data?.extensions?.world, ...(c.chatMetadata?.world_info ? [c.chatMetadata.world_info] : [])].filter(Boolean);
    for (const b of books) {
        try {
            const w = await c.loadWorldInfo(b);
            for (const e of Object.values(w?.entries || {})) if (re.test(String(e.content || ''))) out.push(`〔世界书·${e.comment || e.uid}${e.disable ? '（已关闭）' : ''}〕\n${String(e.content).slice(0, 4000)}`);
        } catch { /* optional */ }
    }
    for (const r of ch?.data?.extensions?.regex_scripts || []) if (!r.disabled && re.test(String(r.findRegex || '') + ' ')) out.push(`〔正则·${r.scriptName}〕find=${String(r.findRegex).slice(0, 300)}`);
    return out.join('\n\n').slice(0, 9000);
}

/** Fill formats owned by the main text (owner=main) that this floor is missing. One request for all of them. */
const reEsc = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Structural fingerprint of a format block: its child tags / 【labels】 / key: lines (order-insensitive). */
function shapeOf(block) {
    const keys = new Set();
    for (const m of String(block).matchAll(/<([A-Za-z_][\w-]*)[\s>]/g)) keys.add('<' + m[1]);
    for (const m of String(block).matchAll(/【([^】\n]{1,12})】/g)) keys.add('【' + m[1]);
    for (const m of String(block).matchAll(/^\s*([^\s:：<>【】]{1,10})[:：]/gm)) keys.add(m[1]);
    return keys;
}

/**
 * Code-only check of one floor against the card's format list (no model call).
 * Returns [{ tag, name, status: 'ok'|'missing'|'unclosed'|'empty'|'duplicate'|'drift', detail }].
 * Only formats owned by the main text (owner=main) are checked.
 */
export function checkFormats(mes, list, prevMes = '') {
    const text = String(mes || '');
    const out = [];
    for (const f of list) {
        const t = reEsc(f.tag);
        const selfClosing = new RegExp(`<${t}(?:\\s[^>]*)?/>`, 'i').test(text);
        const opens = [...text.matchAll(new RegExp(`<${t}(?:\\s[^>]*?)?(?<!/)>`, 'gi'))].length;
        const closes = [...text.matchAll(new RegExp(`</${t}\\s*>`, 'gi'))].length;
        const blocks = [...text.matchAll(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}\\s*>`, 'gi'))];
        let status = 'ok', detail = '';
        if (selfClosing && !opens && !closes) { out.push({ tag: f.tag, name: f.name || '', status: 'ok', detail: '' }); continue; } // placeholder tag, e.g. <StatusPlaceHolderImpl/>
        if (!opens && !closes) status = 'missing';
        else if (opens !== closes) { status = 'unclosed'; detail = `开 ${opens} / 闭 ${closes}`; }
        else if (blocks.length > 1) { status = 'duplicate'; detail = `出现 ${blocks.length} 次`; }
        else if (!blocks[0]?.[1]?.replace(/<[^>]+>/g, '').trim()) status = 'empty';
        else if (prevMes) {
            const prev = String(prevMes).match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}\\s*>`, 'i'));
            if (prev) {
                const a = shapeOf(prev[1]), b = shapeOf(blocks[0][1]);
                if (a.size >= 4) {
                    const lost = [...a].filter(k => !b.has(k));
                    if (lost.length / a.size > 0.5) { status = 'drift'; detail = `比上一楼少了：${lost.slice(0, 6).join('、')}`; }
                }
            }
        }
        out.push({ tag: f.tag, name: f.name || '', status, detail });
    }
    return out;
}

/** Previous AI floor's mes that contains `tag` (for continuity / shape comparison). */
function prevFloorMes(id, tag) {
    const chat = ctx().chat;
    for (let i = id - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_user) continue;
        if (!tag || new RegExp(`<${reEsc(tag)}[\\s>]`, 'i').test(String(m.mes || ''))) return String(m.mes || '');
    }
    return '';
}

/**
 * Health of a floor's main reply (code-only): truncated by the token limit, chain-of-thought that never closed,
 * or no story body at all. Such a floor should be regenerated, not decorated.
 * Returns { ok, problems: [{ code, text }] }.
 */
export function floorHealth(msg, { expectContent } = {}) {
    const mes = String(msg?.mes || '');
    const problems = [];
    // Nothing came back at all (relay timed out / upstream refused / empty answer). The host still creates a floor,
    // often holding just "..." — saying "<content> 缺失" would send the user chasing a格式 problem that isn't one.
    if (!mes.replace(/[.。·…\s]/g, '')) {
        return { ok: false, problems: [{ code: 'no-reply', text: '这一楼没有收到任何内容（接口超时、被拒绝或返回空）——重抽即可，日志里有接口给出的原因' }] };
    }
    if (/length|max_tokens/i.test(String(msg?.extra?.finish_reason || ''))) problems.push({ code: 'truncated', text: '正文被截断（达到输出上限，多半是思考太长）' });
    for (const m of mes.matchAll(/<([a-z_]*planning~?|thinking|think|analysis|reasoning)(?:\s[^>]*)?>/gi)) {
        const tag = m[1];
        if (!new RegExp(`</${tag.replace(/[~]/g, '\\~')}\\s*>`, 'i').test(mes.slice(m.index))) { problems.push({ code: 'cot-open', text: `思维链 <${tag}> 没有结束，思考内容露在了正文里` }); break; }
    }
    if (expectContent && !/<content[\s>]/i.test(mes)) problems.push({ code: 'no-content', text: '没有正文（<content> 缺失）' });
    // Visible text is just a floor label / a few characters: the model spent everything on thinking.
    const visible = mes.replace(/<([a-z_]*planning~?|thinking|think)[^>]*>[\s\S]*?(<\/\1>|$)/gi, '').replace(/<[^>]+>/g, '').replace(/[（(]第\s*\d+\s*楼[)）]/g, '').trim();
    if (visible.length < 40 && !problems.length) problems.push({ code: 'empty', text: '正文几乎是空的（输出都花在了思考上）' });
    return { ok: !problems.length, problems };
}

/** Does this chat's recent AI floors use a <content> wrapper? (then a floor without one is broken) */
export function expectsContent(id) {
    const chat = ctx().chat;
    let n = 0, has = 0;
    for (let i = id - 1; i >= 0 && n < 4; i--) { const m = chat[i]; if (!m || m.is_user || m.is_system) continue; n++; if (/<content[\s>]/i.test(String(m.mes || ''))) has++; }
    return n >= 2 && has >= Math.ceil(n * 0.75);
}

/**
 * Floor report for the studio: every format in the card's list (any owner) with its check result, plus the
 * floor's health. Entries: { tag, name, owner, fill, pin, status, detail, template? }.
 */
/** Has this tag appeared in any of the last `n` AI floors before `id`? (formats a card only uses sometimes) */
function seenRecently(id, tag, n = 6) {
    const chat = ctx().chat;
    const re = new RegExp(`<${reEsc(tag)}[\\s>/]`, 'i');
    // Floor 0 is the card's greeting: its one-off screens (registration, home page…) don't make a format "regular".
    for (let i = id - 1, k = 0; i >= 1 && k < n; i--) {
        const m = chat[i];
        if (!m || m.is_user || m.is_system) continue;
        k++;
        if (re.test(String(m.mes || ''))) return true;
    }
    return false;
}

/**
 * How often a main-text format is expected. Uses the analysed `freq` when present; older lists (no freq) fall back
 * to the name: status bars are every-turn, anything else is "often".
 */
export function formatFreq(f) {
    if (['every', 'often', 'once'].includes(f?.freq)) return f.freq;
    return /状态|status/i.test(`${f?.name || ''} ${f?.tag || ''}`) ? 'every' : 'often';
}
/**
 * Should a MISSING main format count as a gap on floor `id`?
 *   every → yes, from the first floor of a brand-new chat on;
 *   often → only when this chat used it in one of the recent floors (greeting excluded);
 *   once  → never (opening screens, registration pages…).
 */
function missingIsGap(f, id) {
    const freq = formatFreq(f);
    if (freq === 'every') return true;
    if (freq === 'once') return false;
    return seenRecently(id, f.tag);
}

/** Plugin-produced outputs don't live in the text: check where each plugin actually stores its result. */
const varsOf = (m) => { const v = Array.isArray(m?.variables) ? m.variables[Number(m.swipe_id) || 0] : m?.variables; return v && typeof v === 'object' ? v : null; };
function pluginStatus(msg, f, prev = null) {
    const key = `${f.tag} ${f.name || ''} ${f.source || ''}`;
    if (/UpdateVariable|变量|MVU|mvu/i.test(key)) {
        if (/<UpdateVariable[\s>]/i.test(String(msg.mes || ''))) return 'ok';
        const v = varsOf(msg);
        if (!v?.stat_data) return 'missing';
        // MVU copies the previous floor's variables forward; identical stat_data means this floor was never parsed
        // (e.g. the extra-model update failed).
        const pv = varsOf(prev);
        if (!/init|初始化/i.test(key) && prev && pv?.stat_data && JSON.stringify(pv.stat_data) === JSON.stringify(v.stat_data)) return 'unchanged';
        return 'ok';
    }
    if (/表格|纪要|数据库|TavernDB|ACU/i.test(key)) {
        // The database plugin (shujuku) writes into TavernDB_ACU_* on the message; it may fill every N floors.
        if (Object.keys(msg).some(k => /^TavernDB_ACU_/.test(k))) return 'ok';
        return 'pending';
    }
    if (/生图|image|智绘|chatu8/i.test(key)) {
        if (/<image[\s>]|image###|<img\s/i.test(String(msg.mes || '')) || (msg.extra?.media || []).length || msg.extra?.image) return 'ok';
        return 'pending';
    }
    return 'unknown';
}

/**
 * Floor report for the studio: the formats that belong to THIS floor, with their check result, plus the floor's
 * health. A format belongs to the floor when:
 *   main    — it is set to auto-fill, or it appeared in one of the recent floors (one-off formats such as an
 *             opening screen / registration page are not expected on every floor);
 *   theater — an enabled template for this card is due on this floor (one entry per template, tag-deduped);
 *   plugin  — always listed, status read from where the plugin stores its result (not from the text).
 * Entries: { tag, name, owner, fill, status, detail, template? }.
 */
export async function formatReport(id) {
    const c = ctx(), msg = c.chat[id];
    if (!msg || msg.is_user) return null;
    const avatar = c.characters?.[c.characterId]?.avatar;
    const list = (await formatList(avatar)).filter(f => f.tag && f.owner !== 'none');
    const { getTheaterSettings, templatesFor, outputTagOf, isDue } = await import('./theater.js');
    const ts = getTheaterSettings() || {};
    const aiFloor = aiFloorNo(id);
    const tpls = ts.enabled === false ? [] : templatesFor(ts, avatar).filter(t => t.enabled !== false);
    const entries = [];
    const seenTags = new Set();
    // Theater: one entry per template (its real output tag); analysed rows that point at a template by name merge in.
    for (const t of tpls) {
        const tag = outputTagOf(t);
        if (!tag || seenTags.has(tag)) continue;
        if (t.mode === 'manual' || !isDue(t, aiFloor)) continue;
        seenTags.add(tag);
        const r = checkFormats(msg.mes, [{ tag }], '')[0];
        entries.push({ tag, name: t.name, owner: 'theater', fill: true, status: r.status, detail: r.detail, template: { id: t.id, name: t.name } });
    }
    const tplNames = new Set(tpls.map(t => t.name));
    for (const f of list) {
        if (seenTags.has(f.tag)) continue;
        if (f.owner === 'theater') continue; // theater rows come from the actual templates above (avoids name-vs-tag duplicates)
        if (f.owner === 'plugin') {
            let prevAi = null;
            for (let i = id - 1; i >= 0; i--) { const m = c.chat[i]; if (m && !m.is_user && !m.is_system) { prevAi = m; break; } }
            let st = pluginStatus(msg, f, prevAi), detail = '';
            if (st === 'unknown') continue;
            if (st === 'unchanged') {
                seenTags.add(f.tag);
                entries.push({ tag: f.tag, name: f.name || f.tag, owner: 'plugin', fill: false, status: 'unchanged', detail: '变量和上一楼完全一样：插件这一楼多半没更新成功（可在插件里重新处理变量）' });
                continue;
            }
            if (st !== 'ok') {
                // Plugins such as the database fill every N floors and keep the result on the floor they ran on.
                for (let i = id - 1, k = 0; i >= 1 && k < 4; i--) {
                    const m = c.chat[i];
                    if (!m || m.is_user || m.is_system) continue;
                    k++;
                    if (pluginStatus(m, f) === 'ok') { st = 'ok'; detail = `最近一次在第 ${i} 楼`; break; }
                }
            }
            seenTags.add(f.tag);
            entries.push({ tag: f.tag, name: f.name || f.tag, owner: 'plugin', fill: false, status: st === 'ok' ? 'ok' : st === 'pending' ? 'pending' : 'missing', detail: detail || (st === 'pending' ? '插件还没跑到这一楼' : '') });
            continue;
        }
        if (tplNames.has(f.tag) || tplNames.has(f.name)) continue;
        const r = checkFormats(msg.mes, [f], prevFloorMes(id, f.tag))[0];
        // Missing but not expected here (one-off, or an occasional format this chat isn't using): not listed.
        if (r.status === 'missing' && (f.fill === false || !missingIsGap(f, id))) continue;
        seenTags.add(f.tag);
        entries.push({ tag: f.tag, name: f.name || '', owner: 'main', fill: f.fill !== false, freq: formatFreq(f), note: f.note || '', status: r.status, detail: r.detail, template: null });
    }
    const health = floorHealth(msg, { expectContent: expectsContent(id) });
    // An empty floor has no formats to miss: reporting 8 "缺失" hides the real problem (no reply at all).
    if (health.problems.some(p => p.code === 'no-reply')) return { entries: [], checks: [], health, last: msg.extra?.agentrp?.formatted || null };
    return { entries, checks: entries.filter(e => e.owner === 'main' && e.fill), health, last: msg.extra?.agentrp?.formatted || null };
}

/** Repair one format entry on floor `id`, whoever owns it (main → formatter agent; theater → regenerate template). */
export async function fixFormat(id, tag) {
    const rep = await formatReport(id);
    const e = rep?.entries.find(x => x.tag === tag);
    if (!e) throw new Error(`本卡格式清单里没有 <${tag}>`);
    if (e.owner === 'theater' || e.template) {
        if (!e.template) throw new Error(`<${tag}> 由小剧场负责，但没有找到对应模板`);
        const { getTheaterSettings, runTheaters } = await import('./theater.js');
        const t = (getTheaterSettings()?.templates || []).find(x => x.id === e.template.id);
        await runTheaters(id, [t]);
        return { summary: `已重生成「${t.name}」` };
    }
    if (e.owner === 'plugin') throw new Error(`<${tag}> 由插件生成，请在对应插件里重做`);
    return runFormatter(id, sdk.floorToken(id), { manual: true, tags: [tag] });
}

/** Save per-format flags (fill / pin) into the card's format list. */
export async function setFormatFlag(tag, patch) {
    const c = ctx();
    const card = c.characters?.[c.characterId]?.avatar;
    const cached = await sdk.api('/studio/format?card=' + encodeURIComponent(card));
    if (!cached?.formats) throw new Error('这张卡还没有格式清单');
    const formats = cached.formats.map(f => f.tag === tag ? { ...f, ...patch } : f);
    await sdk.api('/studio/format', { method: 'POST', body: { card, analysis: { ...cached, formats, edited: true } } });
    window.dispatchEvent(new CustomEvent('agentrp:formats', { detail: { card } }));
    return formats;
}

/**
 * 补格式 agent. Automatic (after each floor): code-check every main-owned format; fill the missing ones and repair
 * structurally broken ones (unclosed / empty / duplicate) in one request; formats that only drifted from last floor
 * are flagged, not rewritten. Manual: `{ manual: true, tags? }` rewrites the given (or all problematic) formats,
 * including drifted ones.
 */
/**
 * 模型偶尔会在标签前后吐出代码围栏 / JSON 残渣（例如 "'][]}}ddb['][]}}"、```xml）。这些东西夹在两个标签块之间时
 * 既不是正文也不是格式，只会显示成乱码。只清理「两个闭合标签之间、单独成行、没有中日文字符」的碎片。
 */
export function stripTagJunk(mes) {
    return String(mes || '').replace(/(<\/[A-Za-z_][\w-]*\s*>)([^\n<]{1,60})(?=\s*(?:\n|$|<[A-Za-z_\/]))/g, (all, close, junk) => {
        const j = junk.trim();
        if (!j) return all;
        if (/[\u3000-\u9fff\uff00-\uffef]/.test(j)) return all;          // 含中日文 = 可能是正文
        if (/^(?:```|~~~)[a-z]*$/i.test(j)) return close;                 // 代码围栏
        if (/[A-Za-z]{4,}/.test(j) && !/[\]\[}{|'"`]/.test(j)) return all; // 像正常英文单词就别动
        if (/^[^\w\s]*[\w]{0,8}[^\w\s][^\w\s\u3000-\u9fff]*$/.test(j)) return close; // 括号/引号残渣
        return all;
    });
}

export async function runFormatter(id, token, { manual = false, tags = null } = {}) {
    if (!manual && !await moduleOn('formatter')) return null;
    const c = ctx(), msg = c.chat[id];
    if (!msg || msg.is_user) return null;
    if (!manual && !floorHealth(msg, { expectContent: expectsContent(id) }).ok) return null;
    const ch = c.characters?.[c.characterId];
    const list = (await formatList(ch?.avatar)).filter(f => f.owner === 'main' && f.tag && (f.fill !== false || tags?.includes(f.tag)));
    if (!list.length) return manual ? { summary: '这张卡没有需要正文负责的格式（可在「格式」页设置）' } : null;
    const checks = list.map(f => ({ f, r: checkFormats(msg.mes, [f], prevFloorMes(id, f.tag))[0] }))
        // A missing format is only a gap when it is expected on this floor (every-turn, or occasional and in use).
        .filter(({ f, r }) => r.status !== 'missing' || tags?.includes(f.tag) || missingIsGap(f, id))
        .map(({ r }) => r);
    const fixable = new Set(manual ? ['missing', 'unclosed', 'empty', 'duplicate', 'drift'] : ['missing', 'unclosed', 'empty', 'duplicate']);
    const todo = checks.filter(x => (tags ? tags.includes(x.tag) : fixable.has(x.status)) && (tags || x.status !== 'ok'));
    const flagged = checks.filter(x => x.status === 'drift' && !todo.includes(x));
    const record = (extra) => {
        msg.extra = msg.extra || {};
        msg.extra.agentrp = { ...(msg.extra.agentrp || {}), formatted: { checks, at: Date.now(), ...extra } };
        sdk.mirrorToSwipe(msg);
    };
    if (!todo.length) {
        record({ tags: [], flagged: flagged.map(x => x.tag) });
        return { summary: flagged.length ? `格式齐全；${flagged.map(x => `<${x.tag}> 与上一楼差别较大`).join('、')}，可手动重写` : `格式齐全（${list.length} 项）` };
    }
    const label = { missing: '缺失', unclosed: '没闭合', empty: '内容为空', duplicate: '重复出现', drift: '和上一楼结构差别很大', ok: '用户要求重写' };
    const blocks = [];
    for (const x of todo) {
        const f = list.find(y => y.tag === x.tag);
        const rules = f?.rule ? `〔提示词里的定义〕\n${f.rule}` : await formatRules(ch, x.tag);
        const prev = (prevFloorMes(id, x.tag).match(new RegExp(`<${reEsc(x.tag)}[\\s>][\\s\\S]*?</${reEsc(x.tag)}>`, 'i')) || [''])[0].slice(0, 3000);
        const cur = (String(msg.mes).match(new RegExp(`<${reEsc(x.tag)}[\\s>][\\s\\S]*?(?:</${reEsc(x.tag)}>|$)`, 'i')) || [''])[0].slice(0, 2000);
        blocks.push(`### <${x.tag}> ${f?.name || ''}（${label[x.status]}${x.detail ? '：' + x.detail : ''}）\n${f?.note ? `说明：${f.note}\n` : ''}${rules ? `原始规则：\n${rules}` : '（没有找到原始规则，按标签名和上一楼的写法补）'}${prev ? `\n上一楼的写法：\n${prev}` : ''}${cur && x.status !== 'missing' ? `\n本楼现有的（有问题的）内容：\n${cur}` : ''}`);
    }
    const sys = await sdk.systemPrompt('formatter');
    const user = [`【需要补写或重写的格式】（按此顺序输出，每个都完整输出一次）\n${blocks.join('\n\n')}`, `【本楼正文】\n${sdk.narrativeOf(msg.mes).slice(0, 12000)}`].join('\n\n');
    const raw = String(await sdk.callRole('analyst', [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 12000 }) || '');
    // A missing format goes before this card's theater blocks (they are appended after the reply).
    const { getTheaterSettings, templatesFor, outputTagOf } = await import('./theater.js');
    const thTags = [...new Set(templatesFor(getTheaterSettings() || {}, ch?.avatar).map(outputTagOf).filter(Boolean))];
    const theaterRe = thTags.length ? new RegExp(`\\n*<(${thTags.map(reEsc).join('|')})>`, 'i') : null;
    return sdk.withFloorLock(id, async () => {
        sdk.assertToken(token);
        if (c.chat[id] !== msg) throw new Error('楼层已变化，放弃写入');
        let next = String(msg.mes || '');
        const got = [];
        for (const x of todo) {
            const t = reEsc(x.tag);
            const m = raw.match(new RegExp(`<${t}[\\s>][\\s\\S]*?</${t}>`, 'i'));
            if (!m) continue;
            // Only the tag itself goes in. Models sometimes wrap the answer in fence/JSON leftovers
            // ("'][]}}ddb['][]}}", ```xml …); inserting the match verbatim used to carry that junk into the floor.
            const block = String(m[0]).trim();
            if (!new RegExp(`^<${t}[\\s>][\\s\\S]*</${t}\\s*>$`, 'i').test(block)) continue;
            // Remove every existing (broken / duplicate / old) copy, then insert the fresh one where the first was,
            // or before the AgentRP theater blocks when it was missing.
            const firstAt = next.search(new RegExp(`<${t}[\\s>]`, 'i'));
            next = next.replace(new RegExp(`<${t}(?:\\s[^>]*)?>[\\s\\S]*?</${t}\\s*>\\n*`, 'gi'), '').replace(new RegExp(`</?${t}(?:\\s[^>]*)?>`, 'gi'), '');
            let at = firstAt >= 0 ? Math.min(firstAt, next.length) : (theaterRe ? next.search(theaterRe) : -1);
            if (at < 0) at = next.length;
            next = `${next.slice(0, at).replace(/\s+$/, '')}\n\n${block}\n\n${next.slice(at).replace(/^\s+/, '')}`.trim();
            got.push(x.tag);
        }
        if (!got.length) throw new Error('模型没有返回需要的格式');
        msg.mes = stripTagJunk(next);
        if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id)) msg.swipes[msg.swipe_id] = msg.mes;
        const after = list.map(f => checkFormats(msg.mes, [f], prevFloorMes(id, f.tag))[0]);
        msg.extra = msg.extra || {};
        msg.extra.agentrp = { ...(msg.extra.agentrp || {}), formatted: { tags: got, checks: after, flagged: flagged.map(x => x.tag), at: Date.now(), manual } };
        sdk.mirrorToSwipe(msg);
        sdk.rerenderFloor(id, msg);
        await c.saveChat();
        const missed = todo.filter(x => !got.includes(x.tag)).map(x => x.tag);
        return { summary: `${manual ? '重写' : '补了'} ${got.join('、')}${missed.length ? `（未成功：${missed.join('、')}）` : ''}${flagged.length ? `；待确认：${flagged.map(x => x.tag).join('、')}` : ''}` };
    });
}

// ---------------------------------------------------------------- post-floor orchestration

/** Queue world → ecology → grand for AI floor `id` (after theaters). */
/**
 * World → ecology → grand review for AI floor `id`. `ready` = promise for this floor's theaters/formatter; the queue
 * slot is reserved immediately so floors are processed in order even if a later floor's theaters finish first.
 */
export function afterFloor(id, { token = sdk.floorToken(id), ready = Promise.resolve() } = {}) {
    return sdk.queue(`after:${id}`, async () => {
        await ready;
        if (!sdk.tokenValid(token)) return;
        const msg = token.msg;
        if (msg.is_user) return;
        // Same swipe + same text already processed (continue that changed nothing, duplicate event) → skip.
        if (msg.extra?.agentrp?.done?.hash === token.hash && msg.extra.agentrp.done.swipeId === token.swipeId) return;
        await sdk.step('世界推演', id, () => runWorld(id, token));
        await sdk.step('生态', id, () => runEcology(id, token));
        await sdk.step('大导演复盘', id, () => runGrandReview(id, token));
        if (sdk.tokenValid(token)) {
            msg.extra = msg.extra || {};
            msg.extra.agentrp = { ...(msg.extra.agentrp || {}), done: { hash: token.hash, swipeId: token.swipeId, at: Date.now() } };
            sdk.mirrorToSwipe(msg);
        }
    });
}

console.debug(LOG, 'loaded');
