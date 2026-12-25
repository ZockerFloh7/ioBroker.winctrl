'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

function stubModule(name, exports) {
    const resolved = require.resolve(name);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

stubModule('@iobroker/adapter-core', {
    Adapter: class {
        constructor() {
            throw new Error('Unit-Tests dürfen keine Adapterinstanz starten.');
        }
    },
});

const h = require('./main.js').helpers;
assert.ok(h, 'main.js muss seine helpers exportieren.');
const discovery = require('./lib/discovery');
const dgram = require('node:dgram');

const nodeTimers = {
    setInterval: (callback, ms) => setInterval(callback, ms),
    clearInterval: timer => clearInterval(timer),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: timer => clearTimeout(timer),
};

function result(code, data) {
    // Normalize cross-context prototypes before structural comparison.
    return JSON.parse(JSON.stringify(h.interpretResponse({ code, data })));
}

test('IPv4 und Port ergeben korrekte Basis-URL', () => {
    assert.equal(h.makeBaseUrl('192.168.2.78', 8085), 'http://192.168.2.78:8085/');
});
test('Hostname und Standardport werden unterstützt', () => {
    assert.equal(h.makeBaseUrl('windows-pc', undefined), 'http://windows-pc:8085/');
});
test('IPv6-Adresse wird geklammert', () => {
    assert.equal(h.makeBaseUrl('::1', 8085), 'http://[::1]:8085/');
});
test('Leerer Host sowie URL/Pfad statt Host werden abgewiesen', () => {
    for (const host of ['', 'http://windows-pc', 'windows-pc/test', 'user@host', 'bad host']) {
        assert.throws(() => h.makeBaseUrl(host, 8085));
    }
});
test('Ungültige Ports werden abgewiesen', () => {
    for (const port of [-1, 65536, 1.5, 'abc']) {
        assert.throws(() => h.makeBaseUrl('windows-pc', port));
    }
});
test('Trigger ohne Slash wird normalisiert', () => {
    assert.equal(h.normalizeTrigger('netflix'), '/netflix');
});
test('Verschachtelter Trigger bleibt erhalten', () => {
    assert.equal(h.normalizeTrigger('/media/pause'), '/media/pause');
});
test('Whitespace und führende Slashes werden normalisiert', () => {
    assert.equal(h.normalizeTrigger('  //netflix  '), '/netflix');
});
test('Leere und fremde URL-Trigger werden abgewiesen', () => {
    for (const trigger of ['', null, '/', 'http://evil.invalid', 'test#fragment', '?text=Hallo']) {
        assert.throws(() => h.normalizeTrigger(trigger));
    }
});
test('Trigger mit Parametern werden beibehalten', () => {
    assert.equal(h.normalizeTrigger('/text_einfuegen?text=Hallo'), '/text_einfuegen?text=Hallo');
    assert.equal(h.normalizeTrigger('text_einfuegen?text=Hallo Welt&mode=1'), '/text_einfuegen?text=Hallo Welt&mode=1');
    assert.equal(h.normalizeTrigger('  //media/pause?info=Grüße  '), '/media/pause?info=Grüße');
});
test('Ungültige Trigger-Parameter werden abgewiesen', () => {
    for (const trigger of ['/text?', '/text?text=a#b', '/text?text=a\nb']) {
        assert.throws(() => h.normalizeTrigger(trigger));
    }
});
test('Parameter werden in der Anfrage-URL kodiert', () => {
    const url = h.applyTriggerToUrl(new URL('http://pc:8085/'), '/text_einfuegen?text=Hallo Welt&mode=1');
    assert.equal(url.pathname, '/text_einfuegen');
    assert.equal(url.toString(), 'http://pc:8085/text_einfuegen?text=Hallo%20Welt&mode=1');
    const plain = h.applyTriggerToUrl(new URL('http://pc:8085/old?x=1'), '/ping');
    assert.equal(plain.toString(), 'http://pc:8085/ping');
});
test('/ping ist für die Verbindungsprüfung reserviert', () => {
    assert.throws(() => h.normalizeTrigger('/ping'), /reserved/);
    assert.throws(() => h.normalizeTrigger('/ping?x=1'), /reserved/);
});
test('Nativer Pong bestätigt die Verbindung', () => {
    assert.equal(h.isWinCtrlPing({ code: 200, data: { response: 'pong' } }), true);
});
test('Service-Kennung bestätigt die Verbindung', () => {
    assert.equal(h.isWinCtrlPing({ code: 200, data: { service: 'winctrl' } }), true);
});
test('401 und 403 bestätigen auch mit Pong keine Verbindung', () => {
    for (const code of [401, 403]) {
        assert.equal(h.isWinCtrlPing({ code, data: { response: 'pong' } }), false);
    }
});
test('Beliebige 404-Antwort wird nicht als Ping-Erfolg gewertet', () => {
    assert.equal(h.isWinCtrlPing({ code: 404, data: { error: 'Not Found' } }), false);
});
test('Bekannte alte WinCtrl-404-Antwort wird kompatibel erkannt', () => {
    assert.equal(h.isWinCtrlPing({ code: 404, data: {
        status: 0, status_text: 'failed', error: 'Not Found',
        response: 'Unbekannte oder deaktivierte Aktion',
    } }), true);
});
test('Fehlendes JSON bestätigt keine Verbindung', () => {
    assert.equal(h.isWinCtrlPing({ code: 200, data: null }), false);
});
test('Erfolgreiche Aktion liefert Rückgabewert', () => {
    assert.deepEqual(result(200, { status: 2, return_value: 'Grüße äöü' }), {
        status: 2, response: 'Grüße äöü', error: '',
    });
});
test('Expliziter leerer Rückgabewert bleibt leer', () => {
    assert.equal(result(200, { status: 2, return_value: '', response: 'OK' }).response, '');
});
test('response dient als Fallback ohne return_value', () => {
    assert.equal(result(200, { status: 2, response: 'OK' }).response, 'OK');
});
test('HTTP 409 bedeutet: neuer Auftrag nicht gestartet', () => {
    const r = result(409, { status: 1, response: 'busy' });
    assert.equal(r.status, 0);
    assert.match(r.error, /not started/);
});
test('Windows-Fehlertext wird übernommen', () => {
    const r = result(500, { status: 0, error: 'Fenster nicht gefunden nach 10 Sekunden' });
    assert.equal(r.status, 0);
    assert.equal(r.error, 'Fenster nicht gefunden nach 10 Sekunden');
});
test('HTTP-Fehler wird nicht durch JSON-status=2 zum Erfolg', () => {
    assert.equal(result(500, { status: 2, response: 'Fehler' }).status, 0);
});
test('/screenshot/last ist für den Screenshot-Abruf reserviert', () => {
    assert.throws(() => h.normalizeTrigger('screenshot/last'), /reserved/);
    assert.throws(() => h.normalizeTrigger('/screenshot/last?x=1'), /reserved/);
    assert.equal(h.normalizeTrigger('screenshot'), '/screenshot');
});
test('Erkennungsantwort wird geprüft und gelesen', () => {
    const good = JSON.stringify({ service: 'winctrl', discover: 1, name: 'Buero-PC', port: 8085, app_version: '0.2.0' });
    assert.deepEqual(discovery.parseDiscoveryResponse(good, '192.168.2.20'), {
        name: 'Buero-PC',
        host: '192.168.2.20',
        port: 8085,
        appVersion: '0.2.0',
    });
    for (const bad of [
        'kaputt',
        '{}',
        JSON.stringify({ service: 'other', discover: 1, name: 'X', port: 8085 }),
        JSON.stringify({ service: 'winctrl', discover: 2, name: 'X', port: 8085 }),
        JSON.stringify({ service: 'winctrl', discover: 1, name: 'X', port: 0 }),
        JSON.stringify({ service: 'winctrl', discover: 1, name: 'X', port: 70000 }),
    ]) {
        assert.equal(discovery.parseDiscoveryResponse(bad, '192.168.2.20'), null);
    }
    assert.equal(discovery.parseDiscoveryResponse(good, ''), null);
});

test('Broadcast-Adresse wird aus IP und Maske berechnet', () => {
    assert.equal(discovery.broadcastOf('192.168.2.20', '255.255.255.0'), '192.168.2.255');
    assert.equal(discovery.broadcastOf('10.1.5.3', '255.255.0.0'), '10.1.255.255');
    assert.equal(discovery.broadcastOf('kaputt', '255.255.255.0'), null);
});

test('Netzwerkangabe wird in Unicast-Ziele umgewandelt', () => {
    const hosts = discovery.parseNetworkTargets('192.168.2');
    assert.equal(hosts.length, 254);
    assert.equal(hosts[0], '192.168.2.1');
    assert.equal(hosts[253], '192.168.2.254');
    assert.deepEqual(discovery.parseNetworkTargets('192.168.2.10'), ['192.168.2.10']);
    assert.deepEqual(discovery.parseNetworkTargets('192.168.2.0/30'), ['192.168.2.1', '192.168.2.2']);
    assert.deepEqual(discovery.parseNetworkTargets('10.0.0.5/32'), ['10.0.0.5']);
    const two = discovery.parseNetworkTargets('192.168.2, 192.168.3.7;192.168.4.0/30');
    assert.equal(two.length, 257);
    assert.ok(two.includes('192.168.3.7'));
    assert.ok(two.includes('192.168.4.2'));
    assert.deepEqual(discovery.parseNetworkTargets('   '), []);
    assert.deepEqual(discovery.parseNetworkTargets(null), []);
    assert.throws(() => discovery.parseNetworkTargets('192.168.2.300'), /Invalid/);
    assert.throws(() => discovery.parseNetworkTargets('nope'), /Invalid/);
    assert.throws(() => discovery.parseNetworkTargets('192.168.0.0/16'), /too large/);
    assert.throws(() => discovery.parseNetworkTargets('10.0.0.0/21'), /too large/);
});

test('Suchformular fragt nach dem Netzwerk', () => {
    const schema = h.discoveryNetworkSchema();
    assert.equal(schema.items.network.type, 'text');
    assert.ok(schema.items.network.help.de.includes('Docker'));
});

test('Suchformular fragt nach dem Suchport mit Standard 8085', () => {
    const schema = h.discoveryNetworkSchema();
    assert.equal(schema.items.port.type, 'number');
    assert.equal(schema.items.port.min, 1);
    assert.equal(schema.items.port.max, 65535);
    assert.ok(schema.items.port.help.de.includes('8085'));
});

test('Formular für gefundene PCs enthält Auswahl und Token', () => {
    const schema = h.discoveryFormSchema([
        { name: 'Buero', host: '192.168.2.20', port: 8085 },
        { name: 'Wohnzimmer', host: '192.168.2.21', port: 8086 },
    ]);
    assert.equal(schema.items.name.type, 'text');
    const options = schema.items.device.options;
    assert.equal(options.length, 2);
    assert.equal(options[0].value, '192.168.2.20:8085');
    assert.match(options[1].label, /Wohnzimmer/);
    assert.equal(schema.items.token.type, 'password');
});

test('Netzwerksuche findet einen antwortenden PC per UDP', async () => {
    const server = dgram.createSocket('udp4');
    server.on('message', (msg, rinfo) => {
        const request = JSON.parse(msg.toString('utf8'));
        if (request.service === 'winctrl' && request.discover === 1) {
            const reply = Buffer.from(
                JSON.stringify({ service: 'winctrl', discover: 1, name: 'Test-PC', port: 18085, app_version: '0.2.0' }),
            );
            server.send(reply, rinfo.port, rinfo.address);
        }
    });
    await new Promise(resolve => server.bind(0, '127.0.0.1', resolve));
    try {
        const found = await discovery.discoverPcs({
            port: server.address().port,
            hosts: ['127.0.0.1'],
            timeoutMs: 300,
            ...nodeTimers,
        });
        assert.equal(found.length, 1);
        assert.equal(found[0].name, 'Test-PC');
        assert.equal(found[0].host, '127.0.0.1');
        assert.equal(found[0].port, 18085);
        assert.equal(found[0].appVersion, '0.2.0');
    } finally {
        server.close();
    }
});

test('Unicast-Suche über ein Netzwerk findet einen antwortenden PC', async () => {
    const server = dgram.createSocket('udp4');
    server.on('message', (msg, rinfo) => {
        const request = JSON.parse(msg.toString('utf8'));
        if (request.service === 'winctrl' && request.discover === 1) {
            const reply = Buffer.from(
                JSON.stringify({ service: 'winctrl', discover: 1, name: 'Netz-PC', port: 8085, app_version: '0.2.1' }),
            );
            server.send(reply, rinfo.port, rinfo.address);
        }
    });
    await new Promise(resolve => server.bind(0, '127.0.0.1', resolve));
    try {
        const found = await discovery.discoverPcs({
            port: server.address().port,
            hosts: discovery.parseNetworkTargets('127.0.0.0/30'),
            timeoutMs: 300,
            ...nodeTimers,
        });
        assert.equal(found.length, 1);
        assert.equal(found[0].name, 'Netz-PC');
        assert.equal(found[0].host, '127.0.0.1');
    } finally {
        server.close();
    }
});

test('Netzwerksuche ohne Antwort liefert eine leere Liste', async () => {
    const found = await discovery.discoverPcs({ port: 1, hosts: ['127.0.0.1'], timeoutMs: 150, ...nodeTimers });
    assert.deepEqual(found, []);
});

test('Aktionsantwort mit screenshot-Objekt löst Abruf aus', () => {
    assert.equal(h.hasNewScreenshot({ status: 2, screenshot: { url: '/screenshot/last' } }), true);
    for (const data of [null, { status: 2 }, { status: 2, screenshot: null }, { status: 2, screenshot: 'ja' }]) {
        assert.equal(h.hasNewScreenshot(data), false);
    }
});
test('Dateiname folgt dem Content-Type', () => {
    assert.equal(h.screenshotFileName('image/png'), 'screenshot.png');
    assert.equal(h.screenshotFileName('image/jpeg; charset=binary'), 'screenshot.jpg');
    assert.equal(h.screenshotFileName('IMAGE/BMP'), 'screenshot.bmp');
});
test('Fremde Content-Types werden nicht gespeichert', () => {
    for (const type of ['', 'application/json', 'text/html', 'image/svg+xml']) {
        assert.throws(() => h.screenshotFileName(type), /content type/);
    }
});
test('Aufnahmezeit mit Zeitzone wird zu Millisekunden', () => {
    assert.equal(h.parseCaptureTime('2026-11-29T12:00:00+01:00'), Date.UTC(2026, 10, 29, 11, 0, 0));
    assert.equal(h.parseCaptureTime(''), null);
    assert.equal(h.parseCaptureTime('kaputt'), null);
});
test('Fehlermeldungen beim Screenshot-Abruf', () => {
    assert.equal(h.describeScreenshotFailure(403, ''), 'Token was rejected.');
    assert.equal(
        h.describeScreenshotFailure(404, JSON.stringify({ status: 0, response: 'Noch kein Screenshot vorhanden' })),
        'No screenshot available on the PC yet.',
    );
    assert.match(
        h.describeScreenshotFailure(404, JSON.stringify({ status: 0, response: 'Unbekannte oder deaktivierte Aktion' })),
        /does not support screenshots/,
    );
    assert.match(h.describeScreenshotFailure(500, 'x'), /HTTP status 500/);
});
