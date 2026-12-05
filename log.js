// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 运行日志：排查用，持久化到用户文件 agentrp-log.json（服务器 data/<user>/user/files/ 下）。
//
//   log(level, src, msg, extra)   记一条：level = info | warn | error；src = step | model | gen | toast | console
//   getLog() / clearLog() / flushLog()
//
// 只保留最近一段：最多 MAX_DAYS 天、MAX_ENTRIES 条；单条详情截到 MAX_DETAIL 字。写盘前会先读回文件按 id 合并，
// 所以同时开着几个标签页也不会互相覆盖。
//
// 自动记录：拍前 / 拍后每一步（完成、跳过、失败及耗时）；AgentRP 的每次模型调用（岗位、连接配置、耗时、
// 提示词 / 回复长度、错误原因）；正文生成的开始 / 结束 / 停止；所有插件弹出的警告和错误提示（含 MVU 等）；
// 带 [AgentRP] 前缀的控制台警告和错误。

const FILE = 'agentrp-log.json';
export const MAX_DAYS = 3;
export const MAX_ENTRIES = 2000;
const MAX_DETAIL = 1500;
const FLUSH_MS = 4000;

let entries = [];
let loaded = null;
let dirty = false;
let timer = null;
let seq = 0;
const tabId = Math.random().toString(36).slice(2, 8);

const ctx = () => globalThis.SillyTavern?.getContext?.();
const clip = (s, n = MAX_DETAIL) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…（共 ${s.length} 字）` : s; };

function trim(list) {
    const cutoff = Date.now() - MAX_DAYS * 86400000;
    const out = list.filter(e => e && e.t >= cutoff);
    out.sort((a, b) => a.t - b.t || String(a.id).localeCompare(String(b.id)));
    return out.length > MAX_ENTRIES ? out.slice(out.length - MAX_ENTRIES) : out;
}

async function readFile() {
    try {
        const r = await fetch(`/user/files/${FILE}`, { cache: 'no-store' });
        if (!r.ok) return [];
        const j = await r.json();
        return Array.isArray(j?.entries) ? j.entries : [];
    } catch { return []; }
}
async function writeFile(list) {
    const c = ctx();
    const bytes = new TextEncoder().encode(JSON.stringify({ type: 'agentrp-log', version: 1, keepDays: MAX_DAYS, maxEntries: MAX_ENTRIES, entries: list }));
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const r = await fetch('/api/files/upload', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ name: FILE, data: btoa(bin) }) });
    if (!r.ok) throw new Error(`日志写盘失败：${r.status}`);
}

function load() {
    if (!loaded) loaded = readFile().then(list => { entries = trim([...list, ...entries]); return entries; });
    return loaded;
}

function schedule() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; void flushLog(); }, FLUSH_MS);
}

let flushing = null;
export async function flushLog() {
    if (flushing) return flushing;
    if (!dirty) return;
    flushing = (async () => {
        dirty = false;
        try {
            await load();
            // Merge with what other tabs wrote meanwhile (by id), then trim and write back.
            const disk = await readFile();
            const byId = new Map();
            for (const e of [...disk, ...entries]) if (e?.id) byId.set(e.id, e);
            entries = trim([...byId.values()]);
            await writeFile(entries);
        } catch (e) {
            dirty = true;
            origConsole.warn?.('[AgentRP] 日志写盘失败', e);
        } finally { flushing = null; }
    })();
    return flushing;
}

function where() {
    try {
        const c = ctx();
        return { chat: c?.getCurrentChatId?.() || undefined, char: c?.characters?.[c.characterId]?.name || undefined };
    } catch { return {}; }
}

/** Record one entry. `extra` may carry floor, ms, detail, role, profile, … (strings are clipped). */
export function log(level, src, msg, extra = {}) {
    const e = { id: `${Date.now().toString(36)}-${tabId}-${(seq++).toString(36)}`, t: Date.now(), lv: level, src, msg: clip(msg, 300), ...where() };
    for (const [k, v] of Object.entries(extra || {})) {
        if (v === undefined || v === null || v === '') continue;
        e[k] = typeof v === 'string' ? clip(v) : v;
    }
    entries.push(e);
    if (entries.length > MAX_ENTRIES + 200) entries = trim(entries);
    schedule();
    try { window.dispatchEvent(new CustomEvent('agentrp:logentry', { detail: e })); } catch { /* ignore */ }
    return e;
}

export async function getLog() { await load(); return trim(entries).slice(); }
export async function clearLog() {
    entries = [];
    loaded = Promise.resolve(entries);
    dirty = false;
    await writeFile([]);
}

// ---------------------------------------------------------------- automatic capture

const origConsole = { warn: console.warn.bind(console), error: console.error.bind(console) };

/** 把一条失败明明白白地弹给用户（而不是只躺在日志里）。 */
let lastNotice = 0;
export function notifyFailure(title, detail) {
    if (Date.now() - lastNotice < 3000) return;
    lastNotice = Date.now();
    const esc = (t) => String(t ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    try {
        globalThis.toastr?.error(
            `${esc(title)}${detail ? `<br><small>${esc(detail)}</small>` : ''}<br><small>详情：工作室 → 运行日志</small>`,
            'AgentRP', { timeOut: 20000, extendedTimeOut: 8000, escapeHtml: false, preventDuplicates: true },
        );
    } catch { /* ignore */ }
}
const fmtArg = (a) => (a instanceof Error ? `${a.message}${a.cause ? ` ← ${a.cause?.message || a.cause}` : ''}` : typeof a === 'object' ? (() => { try { return JSON.stringify(a); } catch { return String(a); } })() : String(a));

let inited = false;
export function initLog() {
    if (inited) return;
    inited = true;
    void load();

    // Console: only our own lines (other plugins are noisy; their user-facing errors come through toastr below).
    for (const lv of ['warn', 'error']) {
        console[lv] = (...args) => {
            try {
                if (typeof args[0] === 'string' && args[0].startsWith('[AgentRP]')) {
                    const text = args.slice(1).map(fmtArg).join(' ') || args[0];
                    // Already recorded as a failed step / model call a moment ago → don't log it twice.
                    const dup = entries.slice(-8).some(x => x.detail && Date.now() - x.t < 5000 && text.includes(String(x.detail).slice(0, 80)));
                    if (!dup) log(lv, 'console', text);
                }
            } catch { /* never break logging */ }
            return origConsole[lv](...args);
        };
    }

    // Every warning / error toast, from any plugin (MVU, database, image…): what the user saw.
    const wrapToastr = () => {
        const tr = globalThis.toastr;
        if (!tr || tr.__agentrpLog) return !!tr;
        for (const lv of ['warning', 'error']) {
            const orig = tr[lv]?.bind(tr);
            if (!orig) continue;
            tr[lv] = (message, title, ...rest) => {
                try {
                    const text = String(message ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                    log(lv === 'error' ? 'error' : 'warn', 'toast', `${title ? `[${String(title).replace(/<[^>]+>/g, '')}] ` : ''}${text}`);
                } catch { /* ignore */ }
                return orig(message, title, ...rest);
            };
        }
        tr.__agentrpLog = true;
        return true;
    };
    if (!wrapToastr()) setTimeout(wrapToastr, 3000);

    window.addEventListener('unhandledrejection', (ev) => {
        const r = ev.reason;
        const text = fmtArg(r);
        if (/AgentRP|agentrp/.test(`${text} ${r?.stack || ''}`)) log('error', 'console', `未处理的异常：${text}`, { detail: r?.stack });
    });

    // 模型接口直接报错（额度用尽、401、限流、5xx…）：酒馆有时只把它抛在控制台里，用户什么都看不到。
    // 这里拦下失败的请求，把服务器给的原因记进日志并弹一条提示。
    const origFetch = globalThis.fetch?.bind(globalThis);
    if (origFetch && !globalThis.fetch.__agentrpLog) {
        const wrapped = async (input, init) => {
            const res = await origFetch(input, init);
            try {
                const url = typeof input === 'string' ? input : (input?.url || '');
                if (!res.ok && /\/api\/(backends\/[^/]+\/generate|openai|anthropic)\b/.test(url)) {
                    const body = await res.clone().text().catch(() => '');
                    let why = body.slice(0, 500);
                    try { const j = JSON.parse(body); why = j?.error?.message || j?.message || j?.error || why; } catch { /* plain text */ }
                    const caller = (() => { try { return JSON.parse(String(init?.body || '{}')).dshrp_caller || '正文'; } catch { return '正文'; } })();
                    log('error', 'model', `${caller}：接口报错 HTTP ${res.status}`, { detail: String(why).slice(0, 800) });
                    notifyFailure(`${caller}请求失败（HTTP ${res.status}）`, String(why).slice(0, 300));
                }
            } catch { /* never break the request */ }
            return res;
        };
        wrapped.__agentrpLog = true;
        globalThis.fetch = wrapped;
    }

    // Main generation lifecycle: helps with "it looks stuck".
    const c = ctx();
    const ev = c?.eventTypes || {};
    const on = (name, fn) => { if (ev[name]) c.eventSource.on(ev[name], (...a) => { try { fn(...a); } catch { /* ignore */ } }); };
    let genAt = 0, gotReply = false;
    on('GENERATION_STARTED', (type, _p, dry) => {
        if (dry || type === 'quiet') return;
        genAt = Date.now(); gotReply = false;
        log('info', 'gen', `开始生成正文（${{ normal: '发送', swipe: '重抽', regenerate: '重新生成', continue: '继续' }[type] || type}）`);
    });
    on('GENERATION_STOPPED', () => log('warn', 'gen', '生成被停止'));
    on('GENERATION_ENDED', () => {
        log('info', 'gen', '生成结束（停止按钮已收起）');
        // 正文没落楼 = 这一轮失败了（接口报错、被拒绝、空回复）。用户只会看到「什么都没发生」，必须说一声。
        if (!genAt || gotReply || Date.now() - genAt > 30 * 60 * 1000) return;
        const c = ctx();
        const last = c?.chat?.at?.(-1);
        if (last && !last.is_user && String(last.mes || '').trim()) return;
        const t = genAt; genAt = 0;
        log('error', 'gen', '正文没有生成出来（模型报错、被拒绝或返回空）', { detail: `本轮用时 ${Math.round((Date.now() - t) / 1000)} 秒；上面若有「接口报错」一条，那就是原因` });
        notifyFailure('这一轮正文没有生成出来', '模型报错、被拒绝或返回了空内容；你的输入和小导演结果都还在，换个可用的连接后重新生成即可');
    });
    on('MESSAGE_RECEIVED', (id, type) => {
        const m = ctx()?.chat?.[id];
        if (!m || m.is_user) return;
        if (String(m.mes || '').trim()) gotReply = true;
        const fr = m.extra?.finish_reason;
        log(/length|max_tokens|error|abort/i.test(String(fr || '')) ? 'warn' : 'info', 'gen', `收到回复：第 ${id} 楼（${type || 'normal'}）`, { floor: id, chars: String(m.mes || '').length, finish: fr, model: m.extra?.model });
    });
    window.addEventListener('pagehide', () => { if (dirty) void flushLog(); });
}
