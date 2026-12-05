// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 导演 · 纯函数核心（浏览器与 node 测试共用，不依赖 DOM / ST）。
//
// 行为逐条对齐「数据库」插件（shujuku naiv1.2.4）的剧情推进执行器，
// 只是把它的运行时依赖（表格 / 世界书 / 聊天 / API）换成由调用方注入的参数：
//   buildPlotSharedContext_ACU      → buildSharedContext()
//   renderPlotTaskMessages_ACU      → renderTaskMessages()
//   extractPlotTagsFromResponse_ACU → extractTags()
//   buildFinalPlotInjectionMessage_ACU → buildFinalMessage()
//   getPlotFromHistory_ACU          → findHistoryPlot()
//   collectCombinedWorldbookEntriesByStrategy_ACU + getWorldbookContentForPlot_ACU → worldbookContent()
// 导演预设 = 数据库插件导出的 plot-preset JSON，原样使用。

export const DEFAULT_DIRECTIVE =
    '[SYSTEM_DIRECTIVE: You are a storyteller. The following <plot> block is your absolute script for this turn. You MUST follow the <directive> within it to generate the story.]';

// ---------------------------------------------------------------- preset normalisation

const nonNeg = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : d);
const pos = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 1 ? Math.floor(Number(v)) : d);

/** A plot-preset export is an array of presets (or a single object). Returns normalised presets. */
export function parsePresetFile(json) {
    const raw = typeof json === 'string' ? JSON.parse(json) : json;
    const list = Array.isArray(raw) ? raw : [raw];
    return list.filter(p => p && typeof p === 'object').map(normalizePreset);
}

function promptContentById(preset, id) {
    const p = (Array.isArray(preset?.prompts) ? preset.prompts : []).find(x => x && x.id === id);
    return p?.content || '';
}

/** normalizePlotTask_ACU (subset that affects execution). */
function normalizeTask(t, index, preset) {
    const promptGroup = Array.isArray(t?.promptGroup) && t.promptGroup.length ? structuredClone(t.promptGroup)
        : Array.isArray(preset.promptGroup) ? structuredClone(preset.promptGroup) : [];
    const id = String(t?.id || t?.name || `plotTask${index + 1}`).trim().replace(/[^\w-]+/g, '_') || `plotTask${index + 1}`;
    return {
        id,
        name: String(t?.name || `剧情任务${index + 1}`).trim(),
        enabled: t?.enabled !== false,
        promptGroup,
        extractTags: typeof t?.extractTags === 'string' ? t.extractTags : (preset.extractTags || ''),
        extractInjectTags: typeof t?.extractInjectTags === 'string' ? t.extractInjectTags : (preset.extractInjectTags || ''),
        minLength: nonNeg(t?.minLength, nonNeg(preset.minLength, 0)),
        maxRetries: pos(t?.maxRetries ?? t?.loopSettings?.maxRetries, pos(preset.loopSettings?.maxRetries, 3)),
        stage: pos(t?.stage, 1),
        order: nonNeg(t?.order, index),
    };
}

export function normalizePreset(p) {
    const preset = structuredClone(p);
    const tasks = Array.isArray(preset.plotTasks) && preset.plotTasks.length
        ? preset.plotTasks
        : [{ id: 'defaultPlotTask', name: '默认任务', enabled: true, promptGroup: preset.promptGroup, extractTags: preset.extractTags, minLength: preset.minLength, maxRetries: preset.loopSettings?.maxRetries }];
    return {
        name: String(preset.name || '未命名导演').trim(),
        raw: p,
        finalSystemDirective: promptContentById(preset, 'finalSystemDirective') || preset.finalSystemDirective || '',
        contextTurnCount: Number.isFinite(Number(preset.contextTurnCount)) ? Number(preset.contextTurnCount) : 1,
        contextExtractTags: String(preset.contextExtractTags || '').trim(),
        contextExtractRules: normalizeRules(preset.contextExtractRules, preset.contextExtractTags),
        contextExcludeTags: String(preset.contextExcludeTags || '').trim(),
        contextExcludeRules: normalizeRules(preset.contextExcludeRules, preset.contextExcludeTags),
        worldbookEnabled: preset.worldbookEnabled !== false,
        worldbookSource: preset.plotWorldbookConfig?.source || preset.worldbookSource || 'character',
        manualWorldbooks: Array.isArray(preset.plotWorldbookConfig?.manualSelection) ? preset.plotWorldbookConfig.manualSelection : (preset.selectedWorldbooks || []),
        enabledEntries: preset.plotWorldbookConfig?.enabledEntries,
        tasks: tasks.map((t, i) => normalizeTask(t, i, preset)).filter(t => t.enabled).sort((a, b) => a.stage - b.stage || a.order - b.order),
        rates: { sulv1: preset.rateMain, sulv2: preset.ratePersonal, sulv3: preset.rateErotic, sulv4: preset.rateCuckold, zhaohui: preset.recallCount },
    };
}

/** normalizeExcludeRules_ACU: rule objects + comma tag list → [{start,end}] (deduped). */
export function normalizeRules(rules, tags = '') {
    const out = [], seen = new Set();
    const push = (s, e) => { s = String(s || '').trim(); e = String(e || '').trim(); if (!s || !e) return; const k = s + '\0' + e; if (!seen.has(k)) { seen.add(k); out.push({ start: s, end: e }); } };
    if (Array.isArray(rules)) for (const r of rules) push(r?.start, r?.end);
    for (const t of String(tags || '').split(',').map(x => x.trim()).filter(Boolean)) push(`<${t}>`, `</${t}>`);
    return out;
}

// ---------------------------------------------------------------- text filters

/** applyExtractRulesToText_ACU: keep the last start…end span of each rule; none matched → unchanged. */
export function applyExtractRules(text, rules) {
    const src = String(text ?? '');
    if (!src || !rules.length) return src;
    const low = src.toLowerCase(), parts = [];
    for (const r of rules) {
        const e = low.lastIndexOf(r.end.toLowerCase());
        if (e === -1) continue;
        const s = low.lastIndexOf(r.start.toLowerCase(), Math.max(0, e - 1));
        if (s === -1) continue;
        const end = e + r.end.length;
        if (end > s) parts.push(src.slice(s, end));
    }
    return parts.length ? parts.join('\n\n') : src;
}

/** applyExcludeRulesToText_ACU: remove every (nested-aware) start…end span, collapse blank runs. */
export function applyExcludeRules(text, rules) {
    let out = String(text ?? '');
    if (!out || !rules.length) return out;
    for (const r of rules) {
        const low = out.toLowerCase(), S = r.start.toLowerCase(), E = r.end.toLowerCase();
        const stack = [], spans = [];
        let i = 0;
        while (i < low.length) {
            const a = low.indexOf(S, i), b = low.indexOf(E, i);
            if (a === -1 && b === -1) break;
            if (a !== -1 && (b === -1 || a <= b)) { stack.push(a); i = a + S.length; }
            else { if (stack.length) { const st = stack.pop(), en = b + E.length; if (en > st) spans.push({ start: st, end: en }); } i = b + E.length; }
        }
        if (!spans.length) continue;
        spans.sort((x, y) => x.start - y.start || x.end - y.end);
        const merged = [];
        for (const s of spans) { const last = merged[merged.length - 1]; if (!last || s.start > last.end) merged.push({ ...s }); else last.end = Math.max(last.end, s.end); }
        for (let k = merged.length - 1; k >= 0; k--) out = out.slice(0, merged[k].start) + out.slice(merged[k].end);
    }
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------- tags

/** extractLastTagContent_ACU */
export function extractLastTag(text, tag) {
    if (!text || !tag) return null;
    const low = String(text).toLowerCase(), o = `<${tag.toLowerCase()}>`, c = `</${tag.toLowerCase()}>`;
    const e = low.lastIndexOf(c);
    if (e === -1) return null;
    const s = low.lastIndexOf(o, e);
    if (s === -1) return null;
    return String(text).slice(s + o.length, e);
}

const splitTags = (s) => String(s || '').split(',').map(t => t.trim()).filter(Boolean);

/** extractPlotTagsFromResponse_ACU */
export function extractTags(response, extractTagsCsv, injectTagsCsv = '') {
    const inject = splitTags(injectTagsCsv), extract = splitTags(extractTagsCsv);
    const injectLow = new Set(inject.map(t => t.toLowerCase()));
    const extractedTags = {}, injectOnlyTags = {}, injectOnlyTagNames = [];
    for (const t of inject) { const v = extractLastTag(response, t); if (v !== null) { injectOnlyTags[t] = v; injectOnlyTagNames.push(t); extractedTags[t] = v; } }
    for (const t of extract) { if (injectLow.has(t.toLowerCase())) continue; const v = extractLastTag(response, t); if (v !== null) extractedTags[t] = v; }
    return { tagNames: [...inject, ...extract], extractedTags, injectOnlyTags, injectOnlyTagNames };
}

/** buildPlotTagMapFromText_ACU(text, null): every <tag>…</tag> (non-greedy, backref) → Map<tag, string[]>. */
export function tagMapFromText(text) {
    const m = new Map(), src = String(text || '');
    if (!src.trim()) return m;
    const re = /<(\w+)>([\s\S]*?)<\/\1>/g;
    let x;
    while ((x = re.exec(src)) !== null) { const t = String(x[1] || '').trim(); if (!t) continue; if (!m.has(t)) m.set(t, []); m.get(t).push(x[2] ?? ''); }
    return m;
}

const meaningful = (v) => (Array.isArray(v) ? v.some(x => String(x ?? '').trim() !== '') : String(v ?? '').trim() !== '');
function mapGet(map, name) {
    const n = String(name || '').trim();
    if (!(map instanceof Map) || !n) return { found: false, value: undefined, actual: '' };
    if (map.has(n)) return { found: true, value: map.get(n), actual: n };
    const low = n.toLowerCase();
    for (const [k, v] of map) if (String(k).trim().toLowerCase() === low) return { found: true, value: v, actual: String(k).trim() };
    return { found: false, value: undefined, actual: '' };
}
const tagBlock = (name, v) => { const n = String(name || '').trim(); if (!n) return ''; const arr = (Array.isArray(v) ? v : [v]).map(x => x ?? ''); return arr.length ? `<${n}>${arr.join('\n\n')}</${n}>` : ''; };

/** replacePlotTagPlaceholders_ACU: {{tag}} → <tag>…</tag> from relay map, else history map; missing → ''. */
export function replaceTagPlaceholders(text, relay, history) {
    const src = String(text || '');
    if (!src) return '';
    return src.replace(/\{\{(\w+)\}\}/g, (_, n) => {
        const r = mapGet(relay, n);
        const v = r.found && meaningful(r.value) ? r : mapGet(history, n);
        return tagBlock(n, v.value);
    });
}

/** buildFinalPlotInjectionMessage_ACU */
export function buildFinalMessage(directive, results, aggregated, injectOnly = new Set()) {
    const s = String(directive || '').trim() || DEFAULT_DIRECTIVE;
    const raw = rawFallbackText(results);
    const re = /\{\{(\w+)\}\}/g;
    const used = [...s.matchAll(re)].map(m => m[1]);
    const injectLow = new Set([...injectOnly].map(t => String(t || '').toLowerCase()));
    if (aggregated instanceof Map && aggregated.size > 0) {
        if (used.length) {
            const consumed = new Set();
            const body = s.replace(re, (_, name) => {
                const v = mapGet(aggregated, name);
                consumed.add(String(name).toLowerCase()); if (v.found) consumed.add(v.actual.toLowerCase());
                return meaningful(v.value) ? `<${name}>${(Array.isArray(v.value) ? v.value : [v.value]).map(x => x ?? '').join('\n\n')}</${name}>` : '';
            });
            const extra = [];
            aggregated.forEach((v, k) => { const kl = String(k).toLowerCase(); if (!consumed.has(kl) && !injectLow.has(kl) && meaningful(v)) extra.push(`<${k}>${(Array.isArray(v) ? v : [v]).map(x => x ?? '').join('\n\n')}</${k}>`); });
            return [body.trim(), extra.join('\n\n').trim()].filter(Boolean).join('\n');
        }
        const blocks = [];
        aggregated.forEach((v, k) => { if (!injectLow.has(String(k).toLowerCase()) && meaningful(v)) { const b = tagBlock(k, v); if (b) blocks.push(b); } });
        return [s, blocks.join('\n\n')].filter(Boolean).join('\n');
    }
    if (used.length) return [s.replace(re, '').trim(), raw].filter(Boolean).join('\n');
    return [s, raw].filter(Boolean).join('\n');
}

const sortResults = (rs) => [...(rs || [])].filter(Boolean).sort((a, b) => (a.stage ?? 1) - (b.stage ?? 1) || (a.order ?? 0) - (b.order ?? 0));

/** buildPlotRawFallbackText_ACU (also the text stored as qrf_plot). */
export function rawFallbackText(results) {
    const ok = sortResults(results).filter(r => r?.success && typeof r.rawResponse === 'string' && r.rawResponse.trim());
    if (!ok.length) return '';
    if (ok.length === 1) return ok[0].rawResponse.trim();
    return ok.map(r => `【剧情任务：${r.taskName || r.taskId || '未命名任务'}】\n${r.rawResponse.trim()}`).join('\n\n');
}

/** aggregatePlotTaskTags_ACU */
export function aggregateTags(results) {
    const aggregated = new Map(), injectOnlyTagNames = new Set();
    for (const r of sortResults(results)) {
        if (!r?.success || !r.extractedTags) continue;
        for (const [k, v] of Object.entries(r.extractedTags)) { if (!aggregated.has(k)) aggregated.set(k, []); aggregated.get(k).push(v ?? ''); }
        (r.injectOnlyTagNames || []).forEach(t => injectOnlyTagNames.add(t));
    }
    return { aggregated, injectOnlyTagNames };
}

// ---------------------------------------------------------------- history

/** hashUserInput_ACU (FNV-1a variant used by the plugin; stored as _qrf_plot_pending_hash). */
export function hashUserInput(t) {
    if (!t) return '';
    const n = String(t).trim().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let o = 2166136261;
    for (let i = 0; i < n.length; i++) { o ^= n.charCodeAt(i); o += (o << 1) + (o << 4) + (o << 7) + (o << 8) + (o << 24); }
    return o.toString(36);
}

/**
 * getPlotFromHistory_ACU: newest qrf_plot at or before `upper` whose qrf_plot_preset matches
 * `presetName` ('' = any); falls back to untagged legacy data.
 */
export function findHistoryPlot(chat, upper, presetName) {
    if (!Array.isArray(chat) || upper < 0) return '';
    for (let i = Math.min(upper, chat.length - 1); i >= 0; i--) {
        const m = chat[i];
        if (m?.qrf_plot && (presetName === '' || (m.qrf_plot_preset || '') === presetName)) return m.qrf_plot;
    }
    if (presetName !== '') for (let i = Math.min(upper, chat.length - 1); i >= 0; i--) {
        const m = chat[i];
        if (m?.qrf_plot && (m.qrf_plot_preset || '') === '') return m.qrf_plot;
    }
    return '';
}

// ---------------------------------------------------------------- world book ($1)

function entryKeywords(e) {
    const arr = (v) => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()) : typeof v === 'string' && v.trim() ? [v] : []);
    return [...new Set([...arr(e?.key), ...arr(e?.keys)])].map(x => x.toLowerCase());
}
const positionName = (p) => {
    // ST numeric positions: 0 before char, 1 after char, 4 @depth; strings pass through.
    if (p === 0 || p === 'before_character_definition') return 'before';
    if (p === 1 || p === 'after_character_definition') return 'after';
    return 'depth';
};
function sortKey(e) {
    const pn = positionName(e.position);
    const order = Number.isFinite(Number(e.order)) ? Number(e.order) : Number.MAX_SAFE_INTEGER;
    const depth = Number.isFinite(Number(e.depth)) ? Number(e.depth) : 0;
    return pn === 'before' ? [0, 0, order] : pn === 'after' ? [1, 0, order] : [2, -depth, order];
}
export function compareEntries(a, b) {
    const x = sortKey(a), y = sortKey(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
    const ia = Number.isFinite(a._idx) ? a._idx : Number.MAX_SAFE_INTEGER, ib = Number.isFinite(b._idx) ? b._idx : Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    const bn = String(a.bookName || '').localeCompare(String(b.bookName || ''), 'zh-Hans-CN');
    if (bn) return bn;
    return String(a.uid ?? '').localeCompare(String(b.uid ?? ''), 'zh-Hans-CN');
}
const commentOf = (e) => String(e?.comment || e?.name || '').trim().replace(/^ACU-\[[^\]]+\]-/, '').replace(/^外部导入-(?:[^-]+-)?/, '');
const isDbEntry = (c) => c.startsWith('TavernDB-ACU-') || c.startsWith('总结条目') || c.startsWith('小总结条目') || c.startsWith('重要人物条目');

/**
 * getWorldbookContentForPlot_ACU (normal mode): entries of the given books, enabled only,
 * excluding the summary-index/outline exports; constants + keyword scan over
 * (last `scanTurns` messages + user input + extra trigger text), recursive up to 10 passes.
 * `books` = { [bookName]: entries[] } with ST world-info entry shape (key, constant, disable, content, …).
 */
export function worldbookContent(books, { scanText = '', enabledEntries } = {}) {
    const all = [];
    let idx = 0;
    for (const [bookName, entries] of Object.entries(books || {})) {
        for (const e of (Array.isArray(entries) ? entries : Object.values(entries || {}))) {
            const c = commentOf(e);
            if (c.startsWith('TavernDB-ACU-OutlineTable') || c.startsWith('TavernDB-ACU-CustomExport-纪要索引')) continue;
            const enabled = e.enabled !== undefined ? e.enabled !== false : !e.disable;
            if (!enabled) continue;
            const sel = enabledEntries && typeof enabledEntries === 'object' && Object.keys(enabledEntries).length ? enabledEntries[bookName] : undefined;
            if (Array.isArray(sel) && !isDbEntry(c) && !sel.includes(e.uid)) continue;
            all.push({ ...e, bookName, _idx: idx++, constant: e.constant === true || e.type === 'constant' });
        }
    }
    if (!all.length) return '';
    let base = String(scanText || '').toLowerCase();
    const constants = all.filter(e => e.constant);
    let pending = all.filter(e => !e.constant);
    const ctext = constants.filter(e => !e.preventRecursion && !e.prevent_recursion).map(e => e.content || '').join('\n').toLowerCase();
    if (ctext) base = [base, ctext].filter(Boolean).join('\n');
    const active = new Set(constants);
    for (let pass = 0; pass < 10; pass++) {
        const rec = [...active].filter(e => !e.preventRecursion && !e.prevent_recursion).map(e => e.content).join('\n').toLowerCase();
        const hay = `${base}\n${rec}`;
        let added = false; const rest = [];
        for (const e of pending) {
            const kws = entryKeywords(e);
            const hit = kws.length > 0 && kws.some(k => ((e.excludeRecursion || e.exclude_recursion) ? base.includes(k) : hay.includes(k)));
            if (hit) { active.add(e); added = true; } else rest.push(e);
        }
        if (!added) break;
        pending = rest;
    }
    return [...active].sort(compareEntries).map(e => String(e.content || '').trim()).filter(Boolean).join('\n\n').trim();
}

// ---------------------------------------------------------------- summary index ($5)

/** formatSummaryIndexForPlot_ACU → string, or null when no 纪要表/总结表 with 概览/概要 + 编码索引 columns. */
export function summaryIndexFromTables(tables) {
    if (!tables || typeof tables !== 'object') return null;
    const sheets = Object.values(tables).filter(t => t && typeof t === 'object' && t.name && t.content);
    const t = sheets.find(s => ['纪要表', '总结表'].includes(String(s.name).trim()));
    if (!t || !Array.isArray(t.content) || t.content.length <= 1) return null;
    const head = Array.isArray(t.content[0]) ? t.content[0] : [];
    const si = head.findIndex(h => ['概览', '概要'].includes(String(h ?? '').trim()));
    const ci = head.findIndex(h => String(h ?? '').trim() === '编码索引');
    if (si === -1 || ci === -1) return null;
    let out = '## 表格: 纪要索引\nColumns: 概要, 编码索引\n';
    const rows = t.content.slice(1).filter(Array.isArray);
    if (!rows.length) return out + '(无数据行)\n';
    rows.forEach((r, i) => { const a = r[si] ? String(r[si]).trim() : '', b = r[ci] ? String(r[ci]).trim() : ''; if (a || b) out += `- [${i}] 概要: ${a} | 编码索引: ${b}\n`; });
    return out;
}

/** formatOutlineTableForPlot_ACU */
export function outlineFromTables(tables) {
    if (!tables || typeof tables !== 'object') return '总体大纲表：未获取到表格数据。';
    const t = Object.values(tables).filter(x => x && typeof x === 'object' && x.name && x.content).find(x => String(x.name).trim() === '总体大纲');
    if (!t || !Array.isArray(t.content) || !t.content.length) return '总体大纲表：未找到该表或表结构为空。';
    const cols = (Array.isArray(t.content[0]) ? t.content[0] : []).slice(1).map(x => String(x ?? '').trim()).filter(Boolean);
    let out = '## 表格: 总体大纲\n' + (cols.length ? `Columns: ${cols.join(', ')}\n` : 'Columns: (无表头)\n');
    const rows = t.content.slice(1).filter(Array.isArray);
    if (!rows.length) return out + '(无数据行)\n';
    rows.forEach((r, i) => { const vals = r.slice(1), parts = []; for (let k = 0; k < cols.length; k++) { const v = vals[k]; if (v != null && String(v).trim() !== '') parts.push(`${cols[k]}: ${String(v)}`); } out += parts.length ? `- [${i}] ${parts.join(' | ')}\n` : `- [${i}] (空行)\n`; });
    return out;
}

// ---------------------------------------------------------------- shared context + rendering

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * buildPlotSharedContext_ACU. `chat` = ST chat array, `userInput` = this turn's text.
 * `summaryIndex` = $5 text, `persona` = $U, `charDesc` = $C, `presetName` for history lookup.
 */
export function buildSharedContext(preset, { chat, userInput, summaryIndex, persona = '', charDesc = '', presetName = '', hasExistingUserMessage = false }) {
    const msgs = Array.isArray(chat) ? chat : [];
    let C = msgs.length - 1;
    while (C >= 0 && msgs[C]?._qrf_plot_pending_placeholder) C--;
    if (C >= 0 && msgs[C]?.is_user && String(msgs[C].mes || '') === String(userInput || '')) C -= 1;
    const turns = preset.contextTurnCount ?? 1;
    const ctx = [];
    if (turns > 0) {
        let n = 0;
        for (let i = C; i >= 0 && n < turns; i--) {
            const m = msgs[i];
            if (!m || m.is_user || m._qrf_from_planning || m._qrf_plot_pending_placeholder) continue;
            let g = m.mes;
            if (preset.contextExtractRules.length || preset.contextExcludeRules.length) g = applyExcludeRules(applyExtractRules(g, preset.contextExtractRules), preset.contextExcludeRules);
            ctx.unshift(g);
            n++;
        }
    }
    // History upper bound (getPlotHistorySearchUpperBound_ACU): before the anchor user message.
    let upper = msgs.length - 1;
    if (hasExistingUserMessage && String(userInput || '').trim()) {
        const h = hashUserInput(userInput);
        for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (!m?.is_user) continue;
            if (m._qrf_plot_pending_hash === h || hashUserInput(m.mes || '') === h) { upper = i - 1; break; }
        }
    } else {
        const last = msgs[msgs.length - 1];
        if (last?.is_user && last.qrf_plot) upper = msgs.length - 2;
    }
    const lastPlot = findHistoryPlot(msgs, upper, presetName);
    const stripHtml = (s) => (s ? String(s).replace(/<br\s*\/?>/gi, '\n').replace(/<\/?[^>]+(>|$)/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&nbsp;/g, ' ').trim() : '');
    const y = ctx.map(c => `assistant："${stripHtml(c)}"`).join(' \n ');
    const $7 = y && y.trim() ? `以下是前文的故事发展（AI输出），给你用作参考：\n ${y}` : '';
    const vars = { ...preset.rates, $5: summaryIndex, $6: lastPlot, $7, $8: userInput, $9: '', $U: persona, $C: charDesc };
    const filter = (v, key) => { const s = v != null ? String(v) : ''; return ['$1', '$5', '$6', '$7', '$8', '$9', '$U', '$C'].includes(key) ? applyExcludeRules(s, preset.contextExcludeRules) : s; };
    const wrapWb = (v, key) => { const s = filter(v, key); return s ? `\n<worldbook_context>\n${s}\n</worldbook_context>\n` : ''; };
    const performReplacements = (text, over = {}) => {
        if (!text) return '';
        let o = text;
        o = o.replace(/(?<!\\)\$1/g, () => wrapWb(over.$1 !== undefined ? String(over.$1) : '', '$1'));
        o = o.replace(/(?<!\\)\$9/g, () => wrapWb(over.$9 !== undefined ? String(over.$9) : '', '$9'));
        for (const k of Object.keys(vars)) {
            if (k === '$9') continue;
            const v = over[k] !== undefined ? over[k] : vars[k];
            const f = filter(v, k);
            o = o.replace(new RegExp(escRe(k), 'g'), () => f);
        }
        return o;
    };
    return { lastPlotContent: lastPlot, performReplacements, contextTexts: ctx, vars };
}

/** <random min max [id]> + $random:id (parseRandomTags_ACU / replaceRandomVariables_ACU). */
export function applyRandomTags(text, rng = Math.random) {
    if (!text || typeof text !== 'string') return text || '';
    const vars = {};
    const out = text.replace(/<random\s+([^>]*?)\s*\/?>/gi, (full, a) => {
        const id = a.match(/id\s*=\s*"([^"]*)"/i), mn = a.match(/min\s*=\s*"(\d+)"/i), mx = a.match(/max\s*=\s*"(\d+)"/i);
        if (!mn || !mx) return full;
        let lo = parseInt(mn[1], 10), hi = parseInt(mx[1], 10);
        if (lo > hi) [lo, hi] = [hi, lo];
        const v = Math.floor(rng() * (hi - lo + 1)) + lo;
        if (id) { vars[id[1].trim()] = v; return ''; }
        return String(v);
    });
    return out.replace(/\$random:([a-zA-Z_][a-zA-Z0-9_]*)/gi, (f, n) => (Object.hasOwn(vars, n) ? String(vars[n]) : f));
}

/**
 * renderPlotTaskMessages_ACU. `ejs(text)` renders EJS (async). Order per segment:
 * EJS → $-replacements (with task $1) → {{tag}} → random tags. Empty segments dropped.
 */
export async function renderTaskMessages(task, shared, { ejs = async (t) => t, worldbook = '', relay = new Map(), history } = {}) {
    const hist = history instanceof Map ? history : tagMapFromText(shared.lastPlotContent);
    const out = [];
    for (const seg of structuredClone(task.promptGroup || [])) {
        if (!seg || typeof seg.content !== 'string') continue;
        let t = seg.content;
        t = await ejs(t);
        t = shared.performReplacements(t, { $1: worldbook });
        t = replaceTagPlaceholders(t, relay, hist);
        t = applyRandomTags(t);
        if (t.trim().length > 0) out.push({ role: normalizeRole(seg.role), content: t });
    }
    return out;
}

export function normalizeRole(r) {
    const u = String(r || '').toUpperCase();
    return u === 'AI' || u === 'ASSISTANT' ? 'assistant' : u === 'SYSTEM' ? 'system' : u === 'USER' ? 'user' : String(r || 'user').toLowerCase();
}

/** Text the plugin feeds the world-book scanner for a task: {{tag}} blocks the task references. */
export function taskTriggerText(task, lastPlot, relay) {
    const names = [];
    for (const seg of task.promptGroup || []) for (const m of String(seg?.content || '').matchAll(/\{\{(\w+)\}\}/g)) if (!names.includes(m[1])) names.push(m[1]);
    if (!names.length) return '';
    const hist = tagMapFromText(lastPlot);
    return names.map(n => { const r = mapGet(relay, n); const v = r.found && meaningful(r.value) ? r : mapGet(hist, n); return v.found && meaningful(v.value) ? tagBlock(n, v.value) : ''; }).filter(Boolean).join('\n');
}
