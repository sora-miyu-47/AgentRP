// SPDX-License-Identifier: AGPL-3.0-or-later
// Where this extension is served from (works for /scripts/extensions/third-party/<folder>/ or a bundled copy).
export const BASE = new URL('.', import.meta.url).href.replace(/\/$/, '');
/** Host-relative import of SillyTavern's shared extension helpers (ConnectionManagerRequestService). */
export async function stShared() { return import('/scripts/extensions/shared.js'); }
