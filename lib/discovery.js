'use strict';

const dgram = require('node:dgram');
const os = require('node:os');

// Must match discovery.py in the WinCtrl companion.
const DISCOVERY_PORT = 8085;
const DISCOVERY_TIMEOUT_MS = 2500;
const RESEND_MS = 600;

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
                clearInterval(resendTimer);
            }
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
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
            resendTimer = setInterval(send, RESEND_MS);
            timeoutTimer = setTimeout(() => finish(), timeoutMs);
        });
    });
}

module.exports = {
    DISCOVERY_PORT,
    DISCOVERY_TIMEOUT_MS,
    broadcastOf,
    discoveryTargets,
    parseDiscoveryResponse,
    discoverPcs,
};
