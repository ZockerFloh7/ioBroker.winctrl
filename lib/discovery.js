'use strict';

const dgram = require('node:dgram');
const os = require('node:os');

// Must match discovery.py in the WinCtrl companion.
const DISCOVERY_PORT = 8085;
const DISCOVERY_TIMEOUT_MS = 2500;
const RESEND_MS = 600;
const MAX_SCAN_TARGETS = 1024;

function broadcastOf(address, netmask) {
    const a = String(address)
        .split('.')
        .map(part => Number(part));
    const m = String(netmask)
        .split('.')
        .map(part => Number(part));
    if (a.length !== 4 || m.length !== 4 || a.some(n => !Number.isInteger(n)) || m.some(n => !Number.isInteger(n))) {
        return null;
    }
    return a.map((value, index) => (value & m[index]) | (~m[index] & 255)).join('.');
}

function discoveryTargets() {
    const targets = new Set(['127.0.0.1', '255.255.255.255']);
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
        for (const entry of entries || []) {
            if (entry.family !== 'IPv4' || entry.internal) {
                continue;
            }
            const broadcast = broadcastOf(entry.address, entry.netmask);
            if (broadcast) {
                targets.add(broadcast);
            }
        }
    }
    return [...targets];
}

function ipv4ToInt(value) {
    const parts = String(value).trim().split('.');
    if (parts.length !== 4) {
        return null;
    }
    let result = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) {
            return null;
        }
        const n = Number(part);
        if (n > 255) {
            return null;
        }
        result = result * 256 + n;
    }
    return result;
}

function intToIpv4(value) {
    return [24, 16, 8, 0].map(shift => Math.floor(value / 2 ** shift) % 256).join('.');
}

/**
 * Turn user input into a list of IPv4 addresses for a unicast search.
 * Accepted: 192.168.2, 192.168.2.10, 192.168.2.0/24, several entries separated by comma or space.
 *
 * @param input
 */
function parseNetworkTargets(input) {
    const tokens = String(input || '')
        .trim()
        .split(/[\s,;]+/)
        .filter(Boolean);
    const targets = new Set();
    for (const token of tokens) {
        let base = token;
        let prefix = 32;
        const slash = token.indexOf('/');
        if (slash >= 0) {
            base = token.slice(0, slash);
            const bits = token.slice(slash + 1);
            if (!/^\d{1,2}$/.test(bits)) {
                throw new Error(`Invalid network: ${token}`);
            }
            prefix = Number(bits);
            if (prefix < 22 || prefix > 32) {
                throw new Error(
                    `The search network is too large. Use /22 to /32, for example 192.168.2.0/24 (${token}).`,
                );
            }
        } else if (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(base)) {
            base = `${base}.0`;
            prefix = 24;
        }
        const ip = ipv4ToInt(base);
        if (ip === null) {
            throw new Error(`Invalid network or IP address: ${token}`);
        }
        const size = 2 ** (32 - prefix);
        const network = Math.floor(ip / size) * size;
        const first = prefix <= 30 ? network + 1 : network;
        const last = prefix <= 30 ? network + size - 2 : network + size - 1;
        if (targets.size + (last - first + 1) > MAX_SCAN_TARGETS) {
            throw new Error(`Too many addresses to scan (maximum ${MAX_SCAN_TARGETS}). Use a smaller network.`);
        }
        for (let value = first; value <= last; value++) {
            targets.add(intToIpv4(value));
        }
    }
    return [...targets];
}

function parseDiscoveryResponse(data, host) {
    let msg;
    try {
        msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
    } catch {
        return null;
    }
    if (!msg || typeof msg !== 'object' || msg.service !== 'winctrl' || msg.discover !== 1) {
        return null;
    }
    const port = Number(msg.port);
    const address = String(host || '').trim();
    if (!address || !Number.isInteger(port) || port < 1 || port > 65535) {
        return null;
    }
    return {
        name: String(msg.name || '').trim() || address,
        host: address,
        port,
        appVersion: typeof msg.app_version === 'string' ? msg.app_version : '',
    };
}

/**
 * Send a UDP probe to the local network and collect companion answers.
 * The companion never sends the token, so the user still enters it once.
 *
 * @param options
 */
function discoverPcs(options = {}) {
    const port = Number(options.port) || DISCOVERY_PORT;
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DISCOVERY_TIMEOUT_MS;
    const targets = Array.isArray(options.hosts) && options.hosts.length ? options.hosts : discoveryTargets();
    const request = Buffer.from(JSON.stringify({ service: 'winctrl', discover: 1 }), 'utf8');
    const setIntervalFn =
        typeof options.setInterval === 'function' ? options.setInterval : globalThis.setInterval.bind(globalThis);
    const clearIntervalFn =
        typeof options.clearInterval === 'function' ? options.clearInterval : globalThis.clearInterval.bind(globalThis);
    const setTimeoutFn =
        typeof options.setTimeout === 'function' ? options.setTimeout : globalThis.setTimeout.bind(globalThis);
    const clearTimeoutFn =
        typeof options.clearTimeout === 'function' ? options.clearTimeout : globalThis.clearTimeout.bind(globalThis);

    return new Promise((resolve, reject) => {
        const found = new Map();
        const socket = dgram.createSocket('udp4');
        let resendTimer = null;
        let timeoutTimer = null;
        let finished = false;

        const finish = err => {
            if (finished) {
                return;
            }
            finished = true;
            if (resendTimer) {
                clearIntervalFn(resendTimer);
            }
            if (timeoutTimer) {
                clearTimeoutFn(timeoutTimer);
            }
            try {
                socket.close();
            } catch {
                /* already closed */
            }
            if (err) {
                reject(err);
            } else {
                resolve(
                    [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.host.localeCompare(b.host)),
                );
            }
        };

        const send = () => {
            for (const target of targets) {
                socket.send(request, port, target, () => {
                    /* unreachable targets are fine */
                });
            }
        };

        socket.on('error', error => finish(error));
        socket.on('message', (message, rinfo) => {
            const device = parseDiscoveryResponse(message, rinfo.address);
            if (device) {
                found.set(`${device.host}:${device.port}`, device);
            }
        });
        socket.bind(0, () => {
            try {
                socket.setBroadcast(true);
            } catch {
                /* limited broadcast without permission */
            }
            send();
            resendTimer = setIntervalFn(send, RESEND_MS);
            timeoutTimer = setTimeoutFn(() => finish(), timeoutMs);
        });
    });
}

module.exports = {
    DISCOVERY_PORT,
    DISCOVERY_TIMEOUT_MS,
    MAX_SCAN_TARGETS,
    broadcastOf,
    discoveryTargets,
    parseNetworkTargets,
    parseDiscoveryResponse,
    discoverPcs,
};
