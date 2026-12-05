// SPDX-License-Identifier: AGPL-3.0-or-later
// Status slots: dshRP ships #dshrp-status-top/-bottom in its page; on SillyTavern / Luker we create our own.
//   top    → a slim bar at the top of the chat column (director's scene chips)
//   bottom → just above the input form (live progress strip, pinned status bars go right above it)
export function slot(which) {
    const hostId = which === 'top' ? 'dshrp-status-top' : 'dshrp-status-bottom';
    const own = which === 'top' ? 'agentrp-slot-top' : 'agentrp-slot-bottom';
    const host = document.getElementById(hostId);
    if (host) { host.classList.add(own); return host; }
    let el = document.getElementById(own);
    if (el) return el;
    el = document.createElement('div');
    el.id = own;
    el.className = `dshrp-status-slot agentrp-slot ${own}`;
    el.setAttribute('aria-live', 'polite');
    if (which === 'top') {
        const chat = document.getElementById('chat');
        chat?.parentElement?.insertBefore(el, chat);
    } else {
        // Same place as dshRP: between #chat and #form_sheld, in normal flow (shrinks the chat, never covers the input).
        const form = document.getElementById('form_sheld');
        if (form?.parentElement) form.parentElement.insertBefore(el, form); else document.getElementById('send_form')?.before(el);
    }
    return el;
}
