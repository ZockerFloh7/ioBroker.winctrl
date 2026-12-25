'use strict';

// Served by the WinCtrl companion: the image saved last by its screenshot block.
const SCREENSHOT_PATH = '/screenshot/last';
const SCREENSHOT_EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/bmp': 'bmp' };

function makeBaseUrl(hostValue, portValue) {
    const host = String(hostValue || '').trim();
    const port = Number(portValue || 8085);
    if (!host || /[\s/?#@]/.test(host) || host.includes('://')) {
        throw new Error('Enter only a hostname or IP address, without http:// and without a path.');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Port must be between 1 and 65535.');
    }
    const formatted = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return new URL(`http://${formatted}:${port}/`).toString();
}

function normalizeTrigger(value) {
    const raw = String(value ?? '').trim();
    const queryAt = raw.indexOf('?');
    const rawPath = queryAt === -1 ? raw : raw.slice(0, queryAt);
    const query = queryAt === -1 ? '' : raw.slice(queryAt + 1);
    const path = `/${rawPath.replace(/^\/+/, '')}`;
    if (!/^\/[A-Za-z0-9_/-]+$/.test(path)) {
        throw new Error('Invalid trigger; use e.g. netflix or /media/pause?text=Hello.');
    }
    if (path === '/ping') {
        throw new Error('/ping is reserved for the connection check and is not a script trigger.');
    }
    if (path === SCREENSHOT_PATH) {
        throw new Error(`${SCREENSHOT_PATH} is reserved for fetching the screenshot; use screenshot.fetch instead.`);
    }
    if (queryAt === -1) {
        return path;
    }
    const hasControlChar = [...query].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
    if (!query || query.includes('#') || hasControlChar) {
        throw new Error('Invalid trigger parameters; use key=value, e.g. /text_einfuegen?text=Hello%20World.');
    }
    return `${path}?${query}`;
}

// Keeps the query string out of url.pathname; the URL setter encodes it correctly.
function applyTriggerToUrl(url, trigger) {
    const queryAt = trigger.indexOf('?');
    url.pathname = queryAt === -1 ? trigger : trigger.slice(0, queryAt);
    url.search = queryAt === -1 ? '' : trigger.slice(queryAt);
    return url;
}

function hasNewScreenshot(data) {
    return Boolean(data && data.screenshot && typeof data.screenshot === 'object');
}

function screenshotFileName(contentType, prefix) {
    const type = String(contentType || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
    const extension = SCREENSHOT_EXTENSIONS[type];
    if (!extension) {
        throw new Error(`Unexpected screenshot content type (${type || 'none'}).`);
    }
    return prefix ? `${prefix}.${extension}` : `screenshot.${extension}`;
}

function parseCaptureTime(value) {
    const time = Date.parse(String(value || ''));
    return Number.isFinite(time) ? time : null;
}

function describeScreenshotFailure(code, text) {
    if (code === 401 || code === 403) {
        return 'Token was rejected.';
    }
    if (code === 404) {
        let data = null;
        try {
            data = JSON.parse(text);
        } catch {
            /* plain 404 */
        }
        // Companion versions without screenshot support treat the path as an unknown action.
        if (data && data.response === 'Unbekannte oder deaktivierte Aktion') {
            return 'The WinCtrl companion on the PC does not support screenshots yet; please update it.';
        }
        return 'No screenshot available on the PC yet.';
    }
    return `Unexpected HTTP status ${code} when fetching the screenshot.`;
}

function uniqueDeviceId(nameValue, existingIds) {
    const base =
        String(nameValue || 'pc')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '') || 'pc';
    let id = base;
    let counter = 2;
    while (existingIds.includes(id)) {
        id = `${base}_${counter}`;
        counter += 1;
    }
    return id;
}

function normalizeDevice(raw) {
    return {
        id: String(raw.id),
        name: String(raw.name || raw.host || raw.id),
        host: String(raw.host || '').trim(),
        port: Number(raw.port) || 8085,
        token: String(raw.token || ''),
    };
}

function isWinCtrlPing(res) {
    const d = res.data;
    if (!d || res.code === 401 || res.code === 403) {
        return false;
    }
    if (res.code === 200 && (d.response === 'pong' || d.status_text === 'pong' || d.service === 'winctrl')) {
        return true;
    }
    // Compatibility with the last Windows package lacking a built-in /ping route.
    // Not ANY 404: only the exact WinCtrl JSON error with the configured token.
    return (
        res.code === 404 &&
        d.status === 0 &&
        d.status_text === 'failed' &&
        d.error === 'Not Found' &&
        d.response === 'Unbekannte oder deaktivierte Aktion'
    );
}

function interpretResponse(res) {
    const d = res.data;
    const success = res.code >= 200 && res.code < 300 && d.status === 2;
    const response = String(d.return_value ?? d.response ?? '');
    if (success) {
        return { status: 2, response, error: '' };
    }
    const error =
        res.code === 409 || d.status === 1
            ? 'Windows is already running another action; this request was not started.'
            : String(d.error || d.response || `HTTP ${res.code}`);
    return { status: 0, response: error, error };
}

function deviceFormSchema() {
    return {
        type: 'panel',
        items: {
            name: {
                type: 'text',
                label: { en: 'Name', de: 'Name' },
                help: { en: 'Name shown in ioBroker', de: 'Name, der in ioBroker angezeigt wird' },
                sm: 12,
                md: 8,
                xs: 12,
            },
            host: {
                type: 'text',
                label: { en: 'IP address or hostname', de: 'IP-Adresse oder Hostname' },
                help: { en: 'Without http:// and without a path', de: 'Ohne http:// und ohne Pfad' },
                sm: 12,
                md: 8,
                xs: 12,
            },
            port: {
                type: 'number',
                label: { en: 'Port', de: 'Port' },
                min: 1,
                max: 65535,
                sm: 12,
                md: 4,
                xs: 12,
            },
            token: {
                type: 'password',
                label: { en: 'Token', de: 'Token' },
                help: {
                    en: 'The exact token configured in the companion',
                    de: 'Genau der Token, der im Companion eingestellt ist',
                },
                sm: 12,
                xs: 12,
            },
        },
    };
}

function discoveryNetworkSchema() {
    return {
        type: 'panel',
        items: {
            network: {
                type: 'text',
                label: { en: 'Network for the search', de: 'Netzwerk für die Suche' },
                help: {
                    en: 'Example: 192.168.2 or 192.168.2.0/24. Separate several networks with commas. Leave empty for a broadcast search. Enter a network when ioBroker runs in Docker with bridge networking.',
                    de: 'Beispiel: 192.168.2 oder 192.168.2.0/24. Mehrere Netze mit Komma trennen. Leer lassen für die Suche per Rundruf (Broadcast). Ein Netz angeben, wenn ioBroker in Docker mit Bridge-Netzwerk läuft.',
                },
                sm: 12,
                xs: 12,
            },
            port: {
                type: 'number',
                label: { en: 'Search port (UDP)', de: 'Suchport (UDP)' },
                help: {
                    en: 'UDP port of the PC search. Default: 8085.',
                    de: 'UDP-Port der PC-Suche. Standard: 8085.',
                },
                min: 1,
                max: 65535,
                sm: 12,
                md: 4,
                xs: 12,
            },
        },
    };
}

function discoveryFormSchema(found) {
    return {
        type: 'panel',
        items: {
            name: {
                type: 'text',
                label: { en: 'Name', de: 'Name' },
                help: {
                    en: 'Name shown in ioBroker. Leave empty to use the PC name from the search.',
                    de: 'Name, der in ioBroker angezeigt wird. Leer lassen, um den PC-Namen aus der Suche zu verwenden.',
                },
                sm: 12,
                md: 8,
                xs: 12,
            },
            device: {
                type: 'select',
                label: { en: 'PC found in the network', de: 'PC im Netzwerk' },
                help: {
                    en: 'Select the PC. Its address and port are taken from the search.',
                    de: 'PC auswählen. Adresse und Port kommen aus der Suche.',
                },
                options: found.map(device => ({
                    label: `${device.name} (${device.host}:${device.port})`,
                    value: `${device.host}:${device.port}`,
                })),
                sm: 12,
                xs: 12,
            },
            token: {
                type: 'password',
                label: { en: 'Token', de: 'Token' },
                help: {
                    en: 'The exact token configured in the companion',
                    de: 'Genau der Token, der im Companion eingestellt ist',
                },
                sm: 12,
                xs: 12,
            },
        },
    };
}

module.exports = {
    deviceFormSchema,
    discoveryNetworkSchema,
    discoveryFormSchema,
    SCREENSHOT_PATH,
    SCREENSHOT_EXTENSIONS,
    makeBaseUrl,
    normalizeTrigger,
    applyTriggerToUrl,
    uniqueDeviceId,
    normalizeDevice,
    isWinCtrlPing,
    interpretResponse,
    hasNewScreenshot,
    screenshotFileName,
    parseCaptureTime,
    describeScreenshotFailure,
};
