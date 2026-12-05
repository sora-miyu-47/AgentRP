// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 客户端后端：在浏览器里实现原来 dshRP 服务器的 /api/agentrp/* 接口，让扩展能装在任何 SillyTavern / Luker 上。
//
// 存储：
//   extension_settings.agentrp = {            （随酒馆设置保存，saveSettingsDebounced）
//     settings, studio, theater,               小导演设置 / 工作室设置 / 小剧场设置
//     directors: { name: { savedAt, preset } }, directorHistory: { name: [{ version, savedAt, preset }] }
//     prompts: { id: { at, text } }, promptHistory: { id: [{ v, at, text }] }
//     card: { 'profile:<avatar>' | 'pool:<avatar>' | 'format:<avatar>': {...} }
//     materialMeta: { rev, counts, files }    素材库元数据；正文在用户文件里
//   }
//   用户文件 /user/files/agentrp-material-<kind>.json   素材库（日常剧情卡 / 原型 / 卡生态模板）
//   用户文件 /user/files/agentrp-material-usage.json   素材使用记录
//
// 所有模块都通过 route(method, path, body) 访问，路径和返回值与原服务器接口完全一致。
import { BASE } from './base.js';

const ctx = () => globalThis.SillyTavern?.getContext?.();
const MAX_HIST = 30;

// ---------------------------------------------------------------- storage

function root() {
    const c = ctx();
    const es = c.extensionSettings;
    if (!es.agentrp || typeof es.agentrp !== 'object') es.agentrp = {};
    const r = es.agentrp;
    r.directors ??= {}; r.directorHistory ??= {}; r.prompts ??= {}; r.promptHistory ??= {}; r.card ??= {};
    return r;
}
function persist() { ctx().saveSettingsDebounced(); }
/** Imports / preset uploads: save right away (don't lose them if the tab closes within the debounce window). */
async function persistNow() {
    const c = ctx();
    // getContext() has no saveSettings in vanilla ST; script.js exports it.
    try { const m = await import('/script.js'); if (typeof m.saveSettings === 'function') { await m.saveSettings(); return; } } catch { /* fall back */ }
    c.saveSettingsDebounced();
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const deepMerge = (a, b) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return b === undefined ? a : b;
    const out = { ...(a && typeof a === 'object' && !Array.isArray(a) ? a : {}) };
    for (const [k, v] of Object.entries(b)) out[k] = deepMerge(out[k], v);
    return out;
};
const intIn = (v, lo, hi, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
const cryptoId = () => (globalThis.crypto?.randomUUID?.() ?? String(Date.now()) + Math.random().toString(36).slice(2));

// User files (big blobs). Name rules of ST: [a-zA-Z0-9_.-] only.
async function readUserFile(name) {
    const r = await fetch(`/user/files/${name}`, { cache: 'no-store' });
    if (!r.ok) return null;
    try { return await r.json(); } catch { return null; }
}
async function writeUserFile(name, data) {
    const c = ctx();
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const r = await fetch('/api/files/upload', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ name, data: btoa(bin) }) });
    if (!r.ok) throw new Error(`保存文件失败：${r.status}`);
}

// ---------------------------------------------------------------- small director (导演预设)

export function getAgentrpSettings() {
    return { enabled: true, director: '', connectionProfile: '', reuseOnSwipe: true, ...(root().settings || {}) };
}

function parseUpload(raw) {
    let v = raw;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { throw new HttpError(400, '不是有效的 JSON 文件'); } }
    const list = Array.isArray(v) ? v : [v];
    const ok = list.filter(p => p && typeof p === 'object' && (Array.isArray(p.promptGroup) || Array.isArray(p.plotTasks)));
    if (!ok.length) throw new HttpError(400, '没有找到导演预设（需要 promptGroup 或 plotTasks）');
    return ok;
}
const cleanName = (v) => {
    const s = String(v ?? '').trim();
    if (!s || s.length > 120 || /[\x00-\x1f#]/.test(s)) throw new HttpError(400, '导演预设名称无效');
    return s;
};
function archiveDirector(name) {
    const r = root(), cur = r.directors[name];
    if (!cur) return;
    const hist = r.directorHistory[name] ||= [];
    const next = (hist[0]?.version ?? 0) + 1;
    hist.unshift({ version: next, savedAt: cur.savedAt ?? Date.now(), preset: cur.preset });
    hist.length = Math.min(hist.length, MAX_HIST);
}

// ---------------------------------------------------------------- theater (小剧场)

/** One-time import of 千夜浮梦 (theater_generator) resident + per-card role theaters. */
function importFromTheaterPlugin() {
    const t = ctx().extensionSettings?.theater_generator;
    if (!t || typeof t !== 'object') return [];
    const out = [];
    const res = t.residentTheaters;
    for (const e of Array.isArray(res?.entries) ? res.entries : []) {
        if (!e?.instruction) continue;
        out.push({ id: String(e.id || cryptoId()), name: String(e.name || '小剧场'), instruction: String(e.instruction), enabled: e.enabled !== false && res.enabled !== false,
            mode: res.mode === 'manual' ? 'manual' : 'auto', interval: Math.max(1, Number(res.interval) || 1), card: '', source: '千夜浮梦·常驻' });
    }
    for (const [avatar, cfg] of Object.entries(t.roleTheaters || {})) {
        for (const e of Array.isArray(cfg?.entries) ? cfg.entries : []) {
            if (!e?.instruction) continue;
            out.push({ id: String(e.id || cryptoId()), name: String(e.name || '小剧场'), instruction: String(e.instruction), enabled: e.enabled !== false,
                mode: cfg.mode === 'manual' ? 'manual' : 'auto', interval: Math.max(1, Number(cfg.interval) || 1), card: avatar, source: '千夜浮梦·角色' });
        }
    }
    return out;
}
/**
 * First run: no built-in templates. Theaters come from the user (studio / import) and from 千夜浮梦 if installed.
 * Formats the card / preset define themselves are not theaters: the main reply writes them, 补格式 fills gaps.
 */
export async function getTheaterSettingsAsync() {
    return getTheaterSettings();
}
export function getTheaterSettings() {
    const s = root().theater;
    if (s) return s;
    return { enabled: true, connectionProfile: '', maxTokens: 4096, templates: importFromTheaterPlugin(), imported: true };
}
function cleanTemplate(t) {
    const name = String(t?.name ?? '').trim();
    const instruction = String(t?.instruction ?? '');
    if (!name || !instruction.trim()) throw new HttpError(400, '模板需要名字和指令');
    return {
        id: String(t.id || cryptoId()).slice(0, 80), name: name.slice(0, 80), instruction,
        enabled: t.enabled !== false, mode: t.mode === 'manual' ? 'manual' : 'auto',
        interval: Math.max(1, Math.min(100, Math.trunc(Number(t.interval) || 1))),
        card: String(t.card ?? ''), outputTag: String(t.outputTag ?? '').replace(/[^\w-]/g, ''), source: t.source ? String(t.source) : undefined,
        order: Number.isFinite(Number(t.order)) && t.order !== null && t.order !== '' ? Number(t.order) : undefined,
        lead: typeof t.lead === 'boolean' ? t.lead : undefined,
        cast: t.cast === true ? true : undefined,
    };
}

// ---------------------------------------------------------------- studio settings

export const ROLES = ['director', 'grand', 'curator', 'world', 'ecology', 'theater', 'analyst'];
export const DEFAULT_SETTINGS = {
    enabled: true,
    autoReroll: true,
    companionInject: true,       // 伴随模式：把镜头外的世界/生态摘要注入原生正文提示词
    modules: { curator: true, world: true, ecology: true, grand: true, theater: true, analyst: true, formatter: true },
    grandMode: 'auto',
    grandAutoDraft: true,        // 没有大纲的聊天，大导演自动起草一份
    curatorCount: 4,
    curatorPrefilter: 40,
    grandEvery: 3,
    roles: Object.fromEntries(ROLES.map(r => [r, { profile: '', maxTokens: r === 'grand' ? 12000 : 8192, timeoutSec: 180 }])),
};
export function sanitizeSettings(next) {
    const D = DEFAULT_SETTINGS;
    next.enabled = next.enabled !== false;
    next.autoReroll = next.autoReroll !== false;
    next.companionInject = next.companionInject !== false;
    next.grandMode = ['manual', 'suggest', 'auto'].includes(next.grandMode) ? next.grandMode : 'auto';
    next.grandAutoDraft = next.grandAutoDraft !== false;
    next.curatorCount = intIn(next.curatorCount, 1, 8, D.curatorCount);
    delete next.replyLength; // removed: reply length is the preset's job
    next.curatorPrefilter = intIn(next.curatorPrefilter, 10, 120, D.curatorPrefilter);
    next.grandEvery = intIn(next.grandEvery, 1, 20, D.grandEvery);
    const mods = next.modules && typeof next.modules === 'object' ? next.modules : {};
    next.modules = Object.fromEntries(Object.keys(D.modules).map(k => [k, k in mods ? !!mods[k] && mods[k] !== 'false' : D.modules[k]]));
    const roles = next.roles && typeof next.roles === 'object' ? next.roles : {};
    next.roles = Object.fromEntries(ROLES.map(r => [r, {
        profile: String(roles[r]?.profile ?? ''),
        maxTokens: Math.max(256, Math.min(65536, Number(roles[r]?.maxTokens) || 8192)),
        timeoutSec: intIn(roles[r]?.timeoutSec ?? 180, 30, 900, 180),
    }]));
    return next;
}
export function studioSettings() { return sanitizeSettings(deepMerge(structuredClone(DEFAULT_SETTINGS), root().studio || {})); }

// ---------------------------------------------------------------- prompts (factory files shipped with the extension)

let factoryCache = null;
async function factoryPrompts() {
    if (factoryCache) return factoryCache;
    const idx = await (await fetch(`${BASE}/prompts/index.json`, { cache: 'no-store' })).json();
    factoryCache = await Promise.all(idx.map(async (id) => {
        const raw = await (await fetch(`${BASE}/prompts/${id}.md`, { cache: 'no-store' })).text();
        const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
        const meta = {};
        if (m) for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
        return { id, title: meta.title || id, module: meta.module || '', text: m ? raw.slice(m[0].length) : raw };
    }));
    return factoryCache;
}
const safeId = (v) => { const s = String(v ?? '').trim(); if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(s)) throw new HttpError(400, 'invalid prompt id'); return s; };
function archivePrompt(id) {
    const r = root(), cur = r.prompts[id];
    if (!cur) return;
    const hist = r.promptHistory[id] ||= [];
    hist.unshift({ v: (hist[0]?.v ?? 0) + 1, at: cur.at ?? Date.now(), text: cur.text });
    hist.length = Math.min(hist.length, MAX_HIST);
}

// ---------------------------------------------------------------- material library

const KINDS = ['daily', 'prototype', 'template'];
const matCache = new Map(); // kind → { rev, rows, texts }
let usageCache = null;

export function materialText(kind, r) {
    if (kind === 'daily') return [r.title, r.setting, r.surfaceActivity, r.initiative, r.sweetBeat, r.friction, r.misunderstanding, r.microChange].filter(Boolean).join(' ');
    if (kind === 'prototype') return [r.name, r.category, r.premise, ...(r.pressures || []), ...(r.developments || []), ...(r.tags || [])].filter(Boolean).join(' ');
    return [r.name, r.form, ...(r.locations || []), ...(r.likelyActors || []), ...(r.possibleDevelopments || []), ...(r.tags || [])].filter(Boolean).join(' ');
}
async function kindRows(kind) {
    const rev = Number(root().materialMeta?.rev ?? 0);
    const hit = matCache.get(kind);
    if (hit && hit.rev === rev) return hit;
    let rows = await readUserFile(`agentrp-material-${kind}.json`);
    if (!Array.isArray(rows)) rows = [];
    const entry = { rev, rows, texts: rows.map(r => materialText(kind, r).toLowerCase()) };
    matCache.set(kind, entry);
    return entry;
}
async function putMaterial(kind, rows) {
    await writeUserFile(`agentrp-material-${kind}.json`, rows);
    const r = root();
    r.materialMeta = { ...(r.materialMeta || {}), rev: Number(r.materialMeta?.rev ?? 0) + 1, counts: { ...(r.materialMeta?.counts || {}), [kind]: rows.length } };
    matCache.delete(kind);
    persist();
}
async function usage() {
    if (!usageCache) usageCache = (await readUserFile('agentrp-material-usage.json')) || {};
    return usageCache;
}
let usageTimer = 0;
function saveUsage() { clearTimeout(usageTimer); usageTimer = setTimeout(() => void writeUserFile('agentrp-material-usage.json', usageCache).catch(() => {}), 1500); }

const MAX_QUERY = 1500;
function addGrams(out, src, mul) {
    const q = String(src || '').toLowerCase().slice(0, MAX_QUERY);
    if (!q) return;
    const put = (g, w) => out.set(g, Math.max(out.get(g) ?? 0, w * mul));
    for (const w of q.match(/[a-z0-9]{3,}/g) ?? []) put(w, 2);
    const cjk = q.replace(/[^\u4e00-\u9fff\u3040-\u30ff]/g, ' ').split(/\s+/).filter(Boolean);
    for (const seg of cjk) for (let i = 0; i + 2 <= seg.length; i++) put(seg.slice(i, i + 2), 1);
}
export function queryGrams(query, { boost } = {}) {
    const grams = new Map();
    addGrams(grams, query, 1);
    if (boost) addGrams(grams, boost, 2);
    return grams;
}
export function scoreGrams(grams, lowerText) {
    if (!grams.size || !lowerText) return 0;
    let score = 0;
    for (const [g, w] of grams) if (lowerText.includes(g)) score += w;
    return score / Math.sqrt(1 + lowerText.length / 400);
}
export function scoreText(query, text) { return scoreGrams(queryGrams(query), String(text || '').toLowerCase()); }

// ---------------------------------------------------------------- router

const routes = [];
const on = (method, path, fn) => routes.push({ method, path, fn });

on('GET', '/settings', () => getAgentrpSettings());
on('POST', '/settings', (b) => {
    const patch = b?.patch && typeof b.patch === 'object' ? b.patch : {};
    const next = getAgentrpSettings();
    for (const k of ['enabled', 'director', 'connectionProfile', 'reuseOnSwipe', 'maxTokens']) if (k in patch) next[k] = patch[k];
    root().settings = next; persist();
    return next;
});

on('GET', '/theater', () => getTheaterSettingsAsync());
on('POST', '/theater', async (b) => {
    const cur = await getTheaterSettingsAsync();
    const patch = b?.patch && typeof b.patch === 'object' ? b.patch : {};
    const next = { enabled: !!cur.enabled, connectionProfile: cur.connectionProfile || '', maxTokens: cur.maxTokens || 4096, templates: cur.templates || [] };
    if ('enabled' in patch) next.enabled = !!patch.enabled;
    if ('connectionProfile' in patch) next.connectionProfile = String(patch.connectionProfile || '');
    if ('maxTokens' in patch) next.maxTokens = Math.max(256, Math.min(65536, Number(patch.maxTokens) || 4096));
    if (Array.isArray(patch.templates)) next.templates = patch.templates.map(cleanTemplate);
    root().theater = next; persist();
    return next;
});

on('GET', '/directors', () => {
    const r = root();
    const names = Object.keys(r.directors).sort();
    return { names, items: names.map(n => ({ name: n, savedAt: r.directors[n]?.savedAt ?? 0, versions: (r.directorHistory[n] || []).length })), settings: getAgentrpSettings() };
});
on('GET', '/directors/get', (_b, q) => {
    const name = cleanName(q.get('name'));
    const d = root().directors[name];
    if (!d) throw new HttpError(404, '导演预设不存在');
    return { name, savedAt: d.savedAt, preset: d.preset };
});
on('POST', '/directors/import', async (b) => {
    const presets = parseUpload(b?.file ?? b?.preset ?? b);
    const r = root(), out = [];
    for (const p of presets) {
        const name = cleanName(b?.rename && presets.length === 1 ? b.rename : p.name);
        const existed = !!r.directors[name];
        if (existed) archiveDirector(name);
        r.directors[name] = { savedAt: Date.now(), preset: { ...p, name } };
        out.push({ name, updated: existed });
    }
    await persistNow();
    return { ok: true, imported: out };
});
on('POST', '/directors/delete', (b) => {
    const name = cleanName(b?.name);
    archiveDirector(name);
    delete root().directors[name];
    persist();
    return { ok: true };
});
on('GET', '/directors/history', (_b, q) => {
    const name = cleanName(q.get('name'));
    return (root().directorHistory[name] || []).map(h => ({ version: h.version, savedAt: h.savedAt, size: JSON.stringify(h.preset).length }));
});
on('POST', '/directors/rollback', (b) => {
    const name = cleanName(b?.name);
    const h = (root().directorHistory[name] || []).find(x => x.version === Number(b?.version));
    if (!h) throw new HttpError(404, '历史版本不存在');
    archiveDirector(name);
    root().directors[name] = { savedAt: Date.now(), preset: h.preset, restoredFrom: h.version };
    persist();
    return { ok: true };
});
on('GET', '/directors/export', (_b, q) => {
    const name = cleanName(q.get('name'));
    const d = root().directors[name];
    if (!d) throw new HttpError(404, '导演预设不存在');
    return [d.preset];
});

on('GET', '/studio/settings', () => studioSettings());
on('POST', '/studio/settings', (b) => {
    const patch = b?.patch && typeof b.patch === 'object' ? b.patch : {};
    const next = sanitizeSettings(deepMerge(studioSettings(), patch));
    root().studio = next; persist();
    return next;
});

on('GET', '/studio/prompts', async () => {
    const r = root();
    return (await factoryPrompts()).map(p => ({ id: p.id, title: p.title, module: p.module, custom: !!r.prompts[p.id], updatedAt: r.prompts[p.id]?.at ?? null, versions: (r.promptHistory[p.id] || []).length }));
});
on('GET', '/studio/prompts/get', async (_b, q) => {
    const id = safeId(q.get('id'));
    const f = (await factoryPrompts()).find(p => p.id === id);
    if (!f) throw new HttpError(404, '提示词不存在');
    const u = root().prompts[id];
    return { id, title: f.title, module: f.module, text: u?.text ?? f.text, factory: f.text, custom: !!u, history: (root().promptHistory[id] || []).map(({ v, at, text }) => ({ v, at, size: String(text || '').length })) };
});
on('POST', '/studio/prompts/save', async (b) => {
    const id = safeId(b?.id);
    if (!(await factoryPrompts()).some(p => p.id === id)) throw new HttpError(404, '提示词不存在');
    const text = String(b?.text ?? '');
    if (!text.trim()) throw new HttpError(400, '提示词不能为空');
    archivePrompt(id);
    root().prompts[id] = { at: Date.now(), text };
    persist();
    return { ok: true };
});
on('POST', '/studio/prompts/reset', (b) => {
    const id = safeId(b?.id);
    archivePrompt(id);
    delete root().prompts[id];
    persist();
    return { ok: true };
});
on('POST', '/studio/prompts/rollback', (b) => {
    const id = safeId(b?.id);
    const h = (root().promptHistory[id] || []).find(x => x.v === Number(b?.v));
    if (!h) throw new HttpError(404, '历史版本不存在');
    archivePrompt(id);
    root().prompts[id] = { at: Date.now(), text: h.text };
    persist();
    return { ok: true };
});

on('GET', '/studio/material/stats', async () => {
    const u = await usage();
    const out = {};
    for (const k of KINDS) out[k] = { count: (await kindRows(k)).rows.length, used: Object.keys(u[k] || {}).length };
    return out;
});
on('POST', '/studio/material/search', async (b) => {
    const query = String(b?.query ?? '');
    const kinds = Array.isArray(b?.kinds) ? b.kinds.filter(k => KINDS.includes(k)) : KINDS;
    const card = String(b?.card ?? '');
    const limit = Math.max(1, Math.min(200, Number(b?.limit) || 40));
    const exclude = new Set(Array.isArray(b?.exclude) ? b.exclude.map(String) : []);
    const floor = Number(b?.floor ?? NaN);
    const boost = typeof b?.boost === 'string' ? b.boost : '';
    const grams = query || boost ? queryGrams(query, { boost }) : null;
    const u = await usage();
    const out = [];
    for (const kind of kinds) {
        const { rows, texts } = await kindRows(kind);
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            if (kind === 'template' && card && r.card !== card) continue;
            if (exclude.has(`${kind}:${r.id}`)) continue;
            let score = grams ? scoreGrams(grams, texts[i]) : 1;
            const uu = u[kind]?.[r.id]?.[card || '*'];
            if (uu && Number.isFinite(floor) && floor - uu.lastFloor < 20) score *= 0.3;
            if (kind === 'template') score *= 1.3;
            out.push({ kind, id: r.id, score, title: r.title || r.name, row: r });
        }
    }
    out.sort((a, b2) => b2.score - a.score);
    const cap = Math.ceil(limit * 0.6), per = {}, picked = [];
    for (const r of out) { if (picked.length >= limit) break; if ((per[r.kind] = (per[r.kind] ?? 0) + 1) > cap) continue; picked.push(r); }
    return picked;
});
on('GET', '/studio/material/list', async (_b, q) => {
    const kind = String(q.get('kind') || 'daily');
    if (!KINDS.includes(kind)) throw new HttpError(400, 'bad kind');
    const query = String(q.get('q') || ''), card = String(q.get('card') || '');
    const off = Math.max(0, Number(q.get('offset')) || 0), lim = Math.max(1, Math.min(100, Number(q.get('limit')) || 30));
    const u = (await usage())[kind] || {};
    const { rows: all, texts } = await kindRows(kind);
    let idx = all.map((_, i) => i).filter(i => !card || kind !== 'template' || all[i].card === card);
    if (query) { const g = queryGrams(query); idx = idx.map(i => ({ i, s: scoreGrams(g, texts[i]) })).filter(x => x.s > 0).sort((a, b2) => b2.s - a.s).map(x => x.i); }
    const rows = idx.map(i => all[i]);
    return { total: rows.length, rows: rows.slice(off, off + lim).map(r => ({ ...r, _uses: Object.values(u[r.id] ?? {}).reduce((n, x) => n + (x.count || 0), 0) })) };
});
on('GET', '/studio/material/get', async (_b, q) => {
    const kind = String(q.get('kind') || ''), id = String(q.get('id') || '');
    if (!KINDS.includes(kind) || !id) throw new HttpError(400, 'bad material ref');
    const row = (await kindRows(kind)).rows.find(r => r.id === id);
    if (!row) throw new HttpError(404, '素材不存在');
    return { kind, ...row };
});
on('POST', '/studio/material/use', async (b) => {
    const kind = String(b?.kind), id = String(b?.id ?? ''), card = String(b?.card ?? '*');
    if (!KINDS.includes(kind) || !id) throw new HttpError(400, 'bad material ref');
    const u = await usage();
    u[kind] ||= {};
    const cur = u[kind][id]?.[card] ?? { count: 0, lastFloor: -1 };
    u[kind][id] = { ...(u[kind][id] ?? {}), [card]: { count: cur.count + 1, lastFloor: Number(b?.floor) || 0, at: Date.now() } };
    saveUsage();
    return { ok: true };
});
on('POST', '/studio/material/import', async (b) => {
    const kind = String(b?.kind);
    if (!KINDS.includes(kind) || !Array.isArray(b?.rows)) throw new HttpError(400, 'bad import');
    const rows = b?.mode === 'append' ? [...(await kindRows(kind)).rows, ...b.rows] : b.rows;
    await putMaterial(kind, rows);
    return { ok: true, count: rows.length };
});

for (const [path, prefix, field] of [['cardpool', 'pool', 'pool'], ['profile', 'profile', 'profile'], ['format', 'format', 'analysis']]) {
    on('GET', `/studio/${path}`, (_b, q) => {
        const card = String(q.get('card') || '');
        if (!card) throw new HttpError(400, 'card required');
        return root().card[`${prefix}:${card}`] ?? null;
    });
    on('POST', `/studio/${path}`, (b) => {
        const card = String(b?.card || '');
        if (!card) throw new HttpError(400, 'card required');
        const value = b?.[field];
        if (value === null) { delete root().card[`${prefix}:${card}`]; persist(); return { ok: true }; }
        if (!value || typeof value !== 'object') throw new HttpError(400, 'value required');
        root().card[`${prefix}:${card}`] = { ...value, savedAt: Date.now() };
        persist();
        return { ok: true };
    });
}

// ---------------------------------------------------------------- packs (backup / share)
//   { agentrpPack: 1, kind: 'full'|'material', exportedAt, data: { settings?, studio?, theater?, directors?, prompts?, card?, material?: {daily,prototype,template} } }
on('POST', '/pack/export', async (b) => {
    const what = b?.what === 'material' ? 'material' : 'full';
    const r = root();
    const material = {};
    for (const k of KINDS) material[k] = (await kindRows(k)).rows;
    const data = what === 'material' ? { material } : {
        settings: r.settings, studio: r.studio, theater: r.theater, directors: r.directors, prompts: r.prompts, card: r.card, material,
    };
    return { agentrpPack: 1, kind: what, exportedAt: new Date().toISOString(), data };
});
on('POST', '/pack/import', async (b) => {
    let pack = b?.pack;
    if (typeof pack === 'string') { try { pack = JSON.parse(pack); } catch { throw new HttpError(400, '不是有效的 JSON 文件'); } }
    if (!pack || pack.agentrpPack !== 1 || typeof pack.data !== 'object') throw new HttpError(400, '不是 AgentRP 数据包');
    const d = pack.data, r = root(), merge = b?.mode !== 'replace', done = [];
    if (d.settings) { r.settings = { ...(merge ? r.settings : {}), ...d.settings }; done.push('小导演设置'); }
    if (d.studio) { r.studio = sanitizeSettings(deepMerge(merge ? studioSettings() : structuredClone(DEFAULT_SETTINGS), d.studio)); done.push('工作室设置'); }
    if (d.theater) {
        const mine = merge ? (getTheaterSettings().templates || []) : [];
        const ids = new Set(mine.map(t => t.id));
        r.theater = { ...getTheaterSettings(), ...d.theater, templates: [...mine, ...(d.theater.templates || []).filter(t => !ids.has(t.id))].map(cleanTemplate) };
        done.push(`小剧场模板 ${r.theater.templates.length}`);
    }
    if (d.directors) { for (const [n, v] of Object.entries(d.directors)) { if (r.directors[n]) archiveDirector(n); r.directors[n] = v; } done.push(`导演预设 ${Object.keys(d.directors).length}`); }
    if (d.prompts) { for (const [id, v] of Object.entries(d.prompts)) { archivePrompt(id); r.prompts[id] = v; } done.push(`提示词 ${Object.keys(d.prompts).length}`); }
    if (d.card) { Object.assign(r.card, d.card); done.push(`卡数据 ${Object.keys(d.card).length}`); }
    if (d.material) {
        for (const k of KINDS) {
            const rows = Array.isArray(d.material[k]) ? d.material[k] : null;
            if (!rows) continue;
            let next = rows;
            if (merge) { const cur = (await kindRows(k)).rows; const ids = new Set(rows.map(x => x.id)); next = [...cur.filter(x => !ids.has(x.id)), ...rows]; }
            await putMaterial(k, next);
            done.push(`素材·${k} ${next.length}`);
        }
    }
    await persistNow();
    return { ok: true, done };
});
on('POST', '/material/clear', async (b) => {
    const kinds = Array.isArray(b?.kinds) ? b.kinds.filter(k => KINDS.includes(k)) : KINDS;
    for (const k of kinds) await putMaterial(k, []);
    return { ok: true };
});

// ---------------------------------------------------------------- one-time migration from dshRP's built-in AgentRP
// dshRP (the RP server this extension came from) kept AgentRP data server-side under /api/agentrp. When the extension
// runs there for the first time, copy everything over so the user loses nothing. Other hosts: the probe just 404s.
let migrating = null;
export function migrateFromDshrp() {
    if (migrating) return migrating;
    migrating = (async () => {
        const r = root();
        if (r.migratedFromDshrp || Object.keys(r.directors).length || r.studio || r.theater) return false;
        const get = async (path) => {
            const res = await fetch('/api/agentrp' + path, { headers: ctx().getRequestHeaders(), cache: 'no-store' });
            if (!res.ok) throw new Error(String(res.status));
            return res.json();
        };
        let studio;
        try { studio = await get('/studio/settings'); } catch { r.migratedFromDshrp = 'n/a'; persist(); return false; }
        const done = [];
        try { r.settings = await get('/settings'); } catch { /* optional */ }
        r.studio = sanitizeSettings(deepMerge(structuredClone(DEFAULT_SETTINGS), studio)); done.push('设置');
        try { r.theater = await get('/theater'); done.push(`小剧场 ${r.theater?.templates?.length || 0}`); } catch { /* optional */ }
        try {
            const list = await get('/directors');
            for (const name of list.names || []) {
                const d = await get('/directors/get?name=' + encodeURIComponent(name));
                r.directors[name] = { savedAt: d.savedAt || Date.now(), preset: d.preset };
            }
            done.push(`导演预设 ${Object.keys(r.directors).length}`);
        } catch { /* optional */ }
        try {
            for (const p of await get('/studio/prompts')) {
                if (!p.custom) continue;
                const full = await get('/studio/prompts/get?id=' + encodeURIComponent(p.id));
                r.prompts[p.id] = { at: p.updatedAt || Date.now(), text: full.text };
            }
        } catch { /* optional */ }
        // Per-card docs: probe every character the user has.
        for (const ch of ctx().characters || []) {
            for (const [path, prefix] of [['cardpool', 'pool'], ['profile', 'profile'], ['format', 'format']]) {
                try { const v = await get(`/studio/${path}?card=${encodeURIComponent(ch.avatar)}`); if (v) r.card[`${prefix}:${ch.avatar}`] = v; } catch { /* none */ }
            }
        }
        done.push(`卡数据 ${Object.keys(r.card).length}`);
        // Material library.
        for (const kind of KINDS) {
            try {
                const rows = [];
                for (let off = 0; ; off += 100) {
                    const page = await get(`/studio/material/list?kind=${kind}&offset=${off}&limit=100`);
                    rows.push(...(page.rows || []).map(({ _uses, ...x }) => x));
                    if (rows.length >= (page.total || 0) || !(page.rows || []).length) break;
                }
                if (rows.length) { await putMaterial(kind, rows); done.push(`素材·${kind} ${rows.length}`); }
            } catch { /* optional */ }
        }
        r.migratedFromDshrp = new Date().toISOString();
        await persistNow();
        console.info('[AgentRP] 已从 dshRP 内置版迁移：', done.join('、'));
        globalThis.toastr?.success?.(`已迁移：${done.join('、')}`, 'AgentRP');
        return true;
    })().catch((e) => { console.warn('[AgentRP] 迁移失败', e); return false; });
    return migrating;
}

/** Dispatch an AgentRP API call locally. `path` is relative to /api/agentrp (may include ?query). */
export async function route(method, path, body) {
    const u = new URL(path, 'http://x');
    const r = routes.find(x => x.method === method && x.path === u.pathname);
    if (!r) throw new HttpError(404, `AgentRP: 未知接口 ${method} ${u.pathname}`);
    const out = await r.fn(body, u.searchParams);
    // Return a detached copy so callers can't mutate stored settings by accident.
    return out === undefined || out === null ? out : structuredClone(out);
}
export { HttpError };
