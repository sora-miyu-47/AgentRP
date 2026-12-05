// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 运行模式（三选一），落到两个底层开关上：
//   agent     Agent 模式：拍前素材 + 小导演 → 正文 → 全套拍后（补格式 / 小剧场 / 世界 / 生态 / 大导演）
//   companion 伴随模式：正文走宿主原生流程（不导演），拍后全套照跑；可选把「镜头外」摘要注入正文提示词
//   off       关闭：和纯 SillyTavern / Luker 一样，AgentRP 什么都不做
// 底层：小导演设置 enabled（agent 模式）+ 工作室设置 enabled（拍后总开关）。
import * as sdk from './sdk.js';

export const MODES = [
    { id: 'agent', label: 'Agent', icon: 'fa-clapperboard', desc: '先导演再写正文，拍后补格式、小剧场、世界、生态全套' },
    { id: 'companion', label: '伴随', icon: 'fa-seedling', desc: '正文用原生流程，拍后照样补格式、小剧场、世界和生态' },
    { id: 'off', label: '关闭', icon: 'fa-power-off', desc: '和原生酒馆完全一样，AgentRP 不做任何事' },
];

async function director() { return import('./director.js'); }

/** Current mode, derived from the two switches. */
export async function getMode() {
    const s = await sdk.settings();
    const d = (await director()).getSettings?.() || await (await director()).loadSettings?.();
    if (!s.enabled) return 'off';
    return d?.enabled ? 'agent' : 'companion';
}

export async function setMode(mode) {
    if (!MODES.some(m => m.id === mode)) throw new Error('未知模式');
    const dir = await director();
    await dir.saveSettings({ enabled: mode === 'agent' });
    await sdk.saveSettings({ enabled: mode !== 'off' });
    window.dispatchEvent(new CustomEvent('agentrp:mode', { detail: { mode } }));
    return mode;
}

// ---------------------------------------------------------------- companion: off-screen context for the native reply

const INJECT_KEY = 'agentrp_companion';
const LENGTH_KEY = 'agentrp_length';


/** Short "镜头外" brief (world + ecology of the latest floor) for the native main prompt. */
export async function companionBrief() {
    const { worldSummary, ecologySummary } = await import('./pipeline.js');
    const { state } = sdk.latestState();
    const parts = [];
    const eco = ecologySummary(state?.ecology, { max: 1400 });
    const world = worldSummary(state?.world, { max: 900 });
    if (eco) parts.push(eco);
    if (world) parts.push(`【世界局势】\n${world}`);
    if (!parts.length) return '';
    return `<offscreen_context>\n以下是镜头之外此刻的状况，只作背景参考：主角不知道的事不要让主角知道，也不要为了用上而硬塞进正文。\n${parts.join('\n\n')}\n</offscreen_context>`;
}

/** Before each native generation in companion mode: (re)set the extension prompt; otherwise clear it. */
async function onGenerate(type, params, dryRun) {
    const c = sdk.ctx();
    if (typeof c?.setExtensionPrompt !== 'function') return;
    let text = '';
    try {
        if (!dryRun && type !== 'quiet' && !params?.quiet_prompt && !params?.automatic_trigger && type !== 'impersonate' && !c.groupId) {
            const s = await sdk.settings();
            if ((await getMode()) === 'companion' && s.companionInject !== false) text = await companionBrief();
        }
    } catch (e) { console.warn('[AgentRP] 伴随模式注入失败', e); }
    // position 1 = in-chat, depth 1 (right above the latest message), role 0 = system. Empty text clears it.
    c.setExtensionPrompt(INJECT_KEY, text, 1, 1, false, 0);
    // Earlier versions injected a reply-length reminder under this key; clear it so a stale one never lingers.
    c.setExtensionPrompt(LENGTH_KEY, '', 1, 0, false, 0);
}

export function initMode() {
    const c = sdk.ctx();
    if (!c?.eventSource) return;
    c.eventSource.on(c.eventTypes.GENERATION_AFTER_COMMANDS, onGenerate);
}
