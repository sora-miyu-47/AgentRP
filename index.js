// SPDX-License-Identifier: AGPL-3.0-or-later
// AgentRP 扩展入口：启动导演 / 小剧场 / 卡预备运行时，挂上工作室（PLAN.md §9.9）。
// 旧的抽屉面板已由「AgentRP 工作室」取代，这里只留一个说明和打开按钮。
import * as director from './director.js';
import * as theater from './theater.js';
import { initCardPrep } from './cardprep.js';
import { initStudio, openStudio } from './studio.js';
import { initFloat } from './float.js';
import { initPins } from './pins.js';
import { initMode } from './mode.js';
import { initLog } from './log.js';
import { initFrontendGuard } from './frontends.js';

const HTML = `
<div id="agentrp_settings" class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header">
    <b>🎬 AgentRP</b>
    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
  </div>
  <div class="inline-drawer-content">
    <small class="agentrp-hint">导演、大纲、世界、生态、素材、小剧场、提示词和模型设置都在「AgentRP 工作室」里。也可以点顶栏的 <i class="fa-solid fa-clapperboard"></i> 图标或聊天上方的状态条打开。</small>
    <div class="agentrp-row agentrp-buttons agentrp-open-studio">
      <div id="agentrp_open_studio" class="menu_button"><i class="fa-solid fa-clapperboard"></i> 打开 AgentRP 工作室</div>
    </div>
  </div>
</div>`;

function loadCss() {
    if (document.getElementById('agentrp-studio-css')) return;
    const link = document.createElement('link');
    link.id = 'agentrp-studio-css';
    link.rel = 'stylesheet';
    link.href = new URL('./studio.css', import.meta.url).href;
    document.head.appendChild(link);
}

export async function init() {
    try { initLog(); } catch (e) { console.warn('[AgentRP] 日志初始化失败', e); }
    loadCss();
    try { const { migrateFromDshrp } = await import('./backend.js'); await migrateFromDshrp(); } catch (e) { console.warn('[AgentRP] 迁移检查失败', e); }
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    host?.insertAdjacentHTML('afterbegin', HTML);
    document.getElementById('agentrp_open_studio')?.addEventListener('click', () => void openStudio());
    try { await director.init(); } catch (e) { console.warn('[AgentRP] 导演初始化失败', e); }
    try { await theater.initTheater(); } catch (e) { console.warn('[AgentRP] 小剧场初始化失败', e); }
    try { initMode(); } catch (e) { console.warn('[AgentRP] 模式初始化失败', e); }
    try { initFrontendGuard(); } catch (e) { console.warn('[AgentRP] 前端兜底初始化失败', e); }
    try { initCardPrep(); } catch (e) { console.warn('[AgentRP] 卡预备初始化失败', e); }
    initStudio();
    try { initFloat(); } catch (e) { console.warn('[AgentRP] 悬浮球初始化失败', e); }
    try { await initPins(); } catch (e) { console.warn('[AgentRP] 固定状态栏初始化失败', e); }
}
