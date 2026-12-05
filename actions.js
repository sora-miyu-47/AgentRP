// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 本楼操作：所有可以手动触发的动作，集中在一个地方（工作室侧边栏 / 悬浮窗 / 底部状态条共用）。
// 每个动作针对一个 AI 楼层 id；结果记进运行日志（本轮页可见），失败会标红。
//
//   ACTIONS: [{ id, group, label, desc, run(id) }]
//   floorStatus(id) → 每个动作上次的结果 { [actionId]: { status, at, detail } }
//   runAction(actionId, id)
import * as sdk from './sdk.js';

const ctx = sdk.ctx;

/** Latest AI floor index (or -1). */
export function lastAiFloor() {
    const chat = ctx()?.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) if (chat[i] && !chat[i].is_user && !chat[i].is_system) return i;
    return -1;
}

function floorMsg(id) {
    const m = ctx()?.chat?.[id];
    if (!m || m.is_user || m.is_system) throw new Error('请选择一个 AI 楼层');
    return m;
}

async function pipe() { return import('./pipeline.js'); }
async function theater() { return import('./theater.js'); }

/** Re-run world → ecology (→ grand) for one floor, as a queued task so it never races the automatic one. */
async function rerunState(id, { world = true, ecology = true } = {}) {
    floorMsg(id);
    const p = await pipe();
    const token = sdk.floorToken(id);
    return sdk.queue(`manual:${id}`, async () => {
        if (world) await sdk.step('世界推演（手动）', id, () => p.runWorld(id, token, { force: true }), { soft: false });
        if (ecology) await sdk.step('生态（手动）', id, () => p.runEcology(id, token), { soft: false });
    });
}

export const ACTIONS = [
    {
        id: 'clean-junk', group: '正文之后的环节', label: '清理乱码碎片', desc: '不调用模型：删掉标签之间夹着的代码围栏 / 括号残渣等乱码（正文和中文内容不会动）',
        async run(id) {
            const msg = floorMsg(id);
            const p = await pipe();
            const next = p.stripTagJunk(msg.mes);
            if (next === msg.mes) return { summary: '没有发现乱码碎片' };
            msg.mes = next;
            if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id)) msg.swipes[msg.swipe_id] = next;
            sdk.mirrorToSwipe(msg);
            sdk.rerenderFloor(id, msg);
            await ctx().saveChat();
            return { summary: '已清理' };
        },
    },
    {
        id: 'format-check', group: '格式', label: '检查格式', desc: '只检查不调用模型：缺失、没闭合、空白、重复、和上一楼结构差别很大',
        async run(id) {
            floorMsg(id);
            const r = await (await pipe()).formatReport(id);
            const bad = (r?.entries || []).filter(x => x.status !== 'ok' && x.status !== 'pending' && (x.owner !== 'main' || x.fill));
            const sick = r?.health && !r.health.ok;
            const level = sick || bad.some(x => x.status !== 'drift' && x.status !== 'unchanged') ? 'fail' : bad.length ? 'warn' : 'ok';
            const parts = [...(sick ? r.health.problems.map(p => p.text) : []), ...bad.map(x => `<${x.tag}> ${STATUS_LABEL[x.status]}`)];
            return { summary: !r?.entries?.length && !sick ? '这张卡还没有格式清单' : parts.length ? parts.join('、') : `全部正常（${r.entries.length} 项）`, report: r, level };
        },
    },
    {
        id: 'format-fill', group: '格式', label: '补 / 修格式', desc: '这一楼缺失或有问题的格式全部补上：缺失的小剧场合并成一次调用重新生成，正文格式再用一次调用补写（最多 2 次）',
        async run(id) {
            floorMsg(id);
            const p = await pipe();
            const rep = await p.formatReport(id);
            const parts = [];
            // Missing theater blocks of this floor → regenerate those templates.
            const tpls = (rep?.entries || []).filter(e => e.owner === 'theater' && e.status !== 'ok' && e.template);
            if (tpls.length) {
                const t = await theater();
                const all = t.getTheaterSettings()?.templates || [];
                const list = tpls.map(e => all.find(x => x.id === e.template.id)).filter(Boolean);
                if (list.length) { await t.runTheaters(id, list); parts.push(`重生成小剧场：${list.map(x => x.name).join('、')}`); }
            }
            // Main-text formats (only the ones listed as problems).
            const mains = (rep?.entries || []).filter(e => e.owner === 'main' && e.fill && e.status !== 'ok').map(e => e.tag);
            if (mains.length) { const r = await p.runFormatter(id, sdk.floorToken(id), { manual: true, tags: mains }); if (r?.summary) parts.push(r.summary); }
            return { summary: parts.join('；') || '没有需要修补的格式' };
        },
    },
    {
        id: 'reroll', group: '重写正文', label: '仅重写正文', desc: '正文不满意、被截断或写崩时用：沿用本轮小导演的安排，只重新生成正文（新 swipe，原文保留），之后的环节照常重跑',
        async run(id) {
            if (id !== lastAiFloor()) throw new Error('只能重写最新一楼');
            const { rewriteReplyOnly } = await import('./director.js');
            const r = await rewriteReplyOnly();
            return { summary: `${r.hasPlan ? '沿用本轮小导演，' : '本轮没有小导演结果，'}正文已重写（${r.chars} 字）` };
        },
    },
    {
        id: 'theater-all', group: '正文之后的环节', label: '重新生成小剧场', desc: '本楼所有小剧场合并成一次调用重新生成',
        async run(id) {
            floorMsg(id);
            const t = await theater();
            const c = ctx();
            const list = t.templatesFor(t.getTheaterSettings(), c.characters?.[c.characterId]?.avatar);
            if (!list.length) return { summary: '没有适用的模板' };
            await t.runTheaters(id, list);
            return { summary: `已重生成 ${list.length} 个` };
        },
    },
    {
        id: 'world', group: '正文之后的环节', label: '重跑世界推演', desc: '重新推进本楼的世界模块，接着重跑生态',
        async run(id) { await rerunState(id, { world: true, ecology: true }); return { summary: '世界 → 生态 已重跑' }; },
    },
    {
        id: 'ecology', group: '正文之后的环节', label: '重跑生态', desc: '只重跑本楼镜头外的人、事件和认知',
        async run(id) { await rerunState(id, { world: false, ecology: true }); return { summary: '生态已重跑' }; },
    },
    {
        id: 'grand', group: '正文之后的环节', label: '大导演立即复盘', desc: '不等到点，现在就对照大纲看进度、修订大纲',
        async run(id) {
            floorMsg(id);
            const doc = sdk.chatDoc('agentrp_outline');
            if (!doc?.text?.trim()) throw new Error('这个聊天还没有大纲，先去「大纲」页写一份或和大导演聊');
            const { grand } = await import('./grand.js');
            return grand.review(id, doc, sdk.stateAt(id).state, { token: sdk.floorToken(id), turn: (await pipe()).aiFloorNo(id) });
        },
    },
    {
        id: 'curate', group: '试一试', label: '试挑素材', desc: '用这一轮的输入再挑一次素材，只看结果，不影响正文',
        async run(id) {
            const chat = ctx().chat;
            let u = id - 1;
            while (u >= 0 && !chat[u]?.is_user) u--;
            const input = u >= 0 ? (chat[u].extra?.agentrp?.director?.input ?? chat[u].mes) : '';
            const r = await (await pipe()).curate(input, { floor: id });
            return { summary: r?.picks?.length ? r.picks.map(p => `「${p.title}」`).join(' ') : '没有挑出素材（模块关闭或库里没有合适的）', picks: r?.picks || [] };
        },
    },
    {
        id: 'redirect', group: '重写正文', label: '重新导演再重写', desc: '连小导演一起重跑：重新规划这一轮，再重新生成正文（只对最新一楼有效）',
        async run(id) {
            if (id !== lastAiFloor()) throw new Error('只能对最新一楼重新导演');
            const { redirectAndRegenerate } = await import('./director.js');
            await redirectAndRegenerate();
            return { summary: '已重新导演，正文重新生成中' };
        },
    },
    {
        id: 'image', group: '其他插件', label: '生图（智绘姬）', desc: '打开智绘姬对本楼的菜单，选「图片生成」',
        async run(id) {
            floorMsg(id);
            const el = document.querySelector(`#chat .mes[mesid="${id}"] .mes_text`);
            if (!el) throw new Error('本楼不在页面上（往上滚动加载后再试）');
            const r = el.getBoundingClientRect();
            const x = r.left + Math.min(40, r.width / 2), y = r.top + Math.min(20, r.height / 2);
            el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window }));
            return { summary: '已打开智绘姬菜单' };
        },
    },
    {
        id: 'database', group: '其他插件', label: '重新填表（数据库）', desc: '让数据库插件按它自己的设置更新表格',
        async run() {
            const api = globalThis.AutoCardUpdaterAPI;
            if (!api?.manualUpdate && !api?.triggerUpdate) throw new Error('没有检测到数据库插件');
            if (api.manualUpdate) await api.manualUpdate({ confirm: false }); else await api.triggerUpdate();
            return { summary: '已触发数据库更新' };
        },
    },
    {
        id: 'cardprep', group: '角色卡', label: '重新准备本卡', desc: '重做世界画像、卡生态池和格式分析（平时每张卡只做一次）',
        async run() {
            const av = sdk.charInfo().avatar;
            if (!av) throw new Error('没有选择角色卡');
            const { prepareCard } = await import('./cardprep.js');
            await sdk.queue('cardprep', () => prepareCard(av, { force: true, reason: 'manual' }));
            return { summary: '本卡已重新准备' };
        },
    },
];

export const STATUS_LABEL = { ok: '正常', missing: '缺失', unclosed: '没闭合', empty: '内容为空', duplicate: '重复出现', drift: '和上一楼差别大', pending: '待生成', unchanged: '没更新' };

/** Repair a single format entry (any owner) on floor `id` — used by the per-entry buttons. */
export function fixFormatEntry(id, tag) {
    return runCustom(`fix:${tag}`, id, `修补 <${tag}>`, async () => (await pipe()).fixFormat(id, tag));
}

/** Run an ad-hoc labelled task with the same logging / status bookkeeping as ACTIONS. */
export async function runCustom(key, id, label, fn) {
    const k = `${key}:${id}`;
    if (running.has(k)) return { ok: false, error: '正在运行' };
    running.add(k);
    window.dispatchEvent(new CustomEvent('agentrp:action', { detail: { actionId: key, id, status: 'run' } }));
    sdk.logStep({ step: `手动·${label}`, floor: id, status: 'run' });
    const t0 = Date.now();
    try {
        const r = await fn();
        const detail = r?.summary || '完成';
        lastRuns.set(k, { status: 'ok', at: Date.now(), detail, data: r });
        sdk.logStep({ step: `手动·${label}`, floor: id, status: 'ok', ms: Date.now() - t0, detail });
        return { ok: true, ...r };
    } catch (e) {
        const detail = e?.name === 'StaleFloorError' ? '楼层已变化，没有写入' : sdk.errText(e);
        lastRuns.set(k, { status: 'fail', at: Date.now(), detail });
        sdk.logStep({ step: `手动·${label}`, floor: id, status: 'fail', ms: Date.now() - t0, detail });
        return { ok: false, error: detail };
    } finally {
        running.delete(k);
        window.dispatchEvent(new CustomEvent('agentrp:action', { detail: { actionId: key, id, status: 'done' } }));
    }
}
export function customStatus(key, id) { return running.has(`${key}:${id}`) ? { status: 'run' } : (lastRuns.get(`${key}:${id}`) || null); }

const lastRuns = new Map(); // `${actionId}:${floor}` → { status, at, detail }
const running = new Set();

export function isRunning(actionId, id) { return running.has(`${actionId}:${id}`); }

/** Run one action on floor `id`; records the result for floorStatus(). Never throws (returns { ok, ... }). */
export async function runAction(actionId, id) {
    const a = ACTIONS.find(x => x.id === actionId);
    if (!a) return { ok: false, error: '未知操作' };
    const key = `${actionId}:${id}`;
    if (running.has(key)) return { ok: false, error: '正在运行' };
    running.add(key);
    window.dispatchEvent(new CustomEvent('agentrp:action', { detail: { actionId, id, status: 'run' } }));
    sdk.logStep({ step: `手动·${a.label}`, floor: id, status: 'run' });
    const t0 = Date.now();
    try {
        const r = await a.run(id);
        const detail = r?.summary || '完成';
        const status = r?.level === 'fail' || r?.level === 'warn' ? r.level : 'ok';
        lastRuns.set(key, { status, at: Date.now(), detail, data: r });
        sdk.logStep({ step: `手动·${a.label}`, floor: id, status: status === 'warn' ? 'ok' : status, ms: Date.now() - t0, detail });
        return { ok: true, ...r };
    } catch (e) {
        const detail = e?.name === 'StaleFloorError' ? '楼层已变化，没有写入' : sdk.errText(e);
        lastRuns.set(key, { status: 'fail', at: Date.now(), detail });
        sdk.logStep({ step: `手动·${a.label}`, floor: id, status: 'fail', ms: Date.now() - t0, detail });
        return { ok: false, error: detail };
    } finally {
        running.delete(key);
        window.dispatchEvent(new CustomEvent('agentrp:action', { detail: { actionId, id, status: 'done' } }));
    }
}

/** Map automatic pipeline log steps to the action that can redo them. */
const STEP_TO_ACTION = [
    [/^补格式/, 'format-fill'], [/^小剧场·/, 'theater-all'], [/^世界推演/, 'world'], [/^生态/, 'ecology'], [/^大导演复盘/, 'grand'], [/^素材挑选/, 'curate'],
];

/**
 * Status per action for floor `id`: last manual run if any, else the automatic pipeline's last result for that step.
 * { [actionId]: { status: 'ok'|'fail'|'skip'|'run', at, detail } }
 */
export function floorStatus(id) {
    const out = {};
    for (const e of sdk.getRunLog()) {
        if (e.floor !== id && !(e.floor === id - 1 && /^素材挑选/.test(e.step))) continue;
        const hit = STEP_TO_ACTION.find(([re]) => re.test(e.step));
        if (!hit) continue;
        const prev = out[hit[1]];
        // A failed template makes the whole group failed; otherwise the latest wins.
        if (prev?.status === 'fail' && hit[1] === 'theater-all' && e.status !== 'run') continue;
        out[hit[1]] = { status: e.status, at: e.at, detail: e.detail || '' };
    }
    const msg = ctx()?.chat?.[id];
    const f = msg?.extra?.agentrp?.formatted;
    if (f?.checks && !out['format-check']) {
        const bad = f.checks.filter(x => x.status !== 'ok');
        out['format-check'] = { status: bad.some(x => x.status !== 'drift') ? 'fail' : bad.length ? 'warn' : 'ok', at: f.at, detail: bad.length ? bad.map(x => `<${x.tag}> ${STATUS_LABEL[x.status]}`).join('、') : '全部正常' };
    }
    for (const [k, v] of lastRuns) {
        const [aid, fl] = k.split(':');
        if (Number(fl) === id && (!out[aid] || v.at >= (out[aid].at || 0))) out[aid] = v;
    }
    for (const a of ACTIONS) if (running.has(`${a.id}:${id}`)) out[a.id] = { status: 'run', at: Date.now(), detail: '运行中…' };
    return out;
}

/** Live summary of the newest floor for the floating ball / docked strip. */
export function liveSummary() {
    const id = lastAiFloor();
    const log = sdk.getRunLog();
    const recent = log.filter(e => e.floor === id || e.floor === id - 1 || e.floor === -1).slice(-24);
    const runningSteps = recent.filter(e => e.status === 'run').map(e => e.step);
    const failed = recent.filter(e => e.status === 'fail');
    return { floor: id, running: runningSteps, failed, steps: recent, queue: sdk.queuePending() };
}
