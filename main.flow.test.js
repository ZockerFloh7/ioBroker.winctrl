'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

function stubModule(name, exports) {
    const resolved = require.resolve(name);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

const logs = { debug: [], info: [], warn: [], error: [] };

class FakeAdapter {
    constructor(options = {}) {
        this.config = options.config || {};
        this.namespace = 'winctrl.0';
        this.states = new Map();
        this.objects = new Map();
        this.files = new Map();
        this.subscriptions = [];
        this.handlers = {};
        this.log = {
            debug: message => logs.debug.push(message),
            info: message => logs.info.push(message),
            warn: message => logs.warn.push(message),
            error: message => logs.error.push(message),
        };
    }

    on(event, handler) {
        this.handlers[event] = handler;
    }

    async setStateAsync(id, state) {
        this.states.set(id, { ...state });
    }

    async getStateAsync(id) {
        return this.states.get(id) || null;
    }

    async setObjectAsync(id, object) {
        this.objects.set(id, object);
    }

    async setObjectNotExistsAsync(id, object) {
        if (!this.objects.has(id)) {
            this.objects.set(id, object);
        }
    }

    async setForeignObjectNotExistsAsync(id, object) {
        if (!this.objects.has(id)) {
            this.objects.set(id, object);
        }
    }

    async delObjectAsync(id, options = {}) {
        if (options.recursive) {
            for (const key of [...this.objects.keys()]) {
                if (key === id || key.startsWith(`${id}.`)) {
                    this.objects.delete(key);
                }
            }
        } else {
            this.objects.delete(id);
        }
    }

    async delFileAsync(namespace, fileName) {
        this.files.delete(`${namespace}/${fileName}`);
    }

    async subscribeStatesAsync(pattern) {
        this.subscriptions.push(pattern);
    }

    setInterval(callback, ms) {
        return setInterval(callback, ms);
    }

    clearInterval(timer) {
        clearInterval(timer);
    }

    setTimeout(callback, ms) {
        return setTimeout(callback, ms);
    }

    clearTimeout(timer) {
        clearTimeout(timer);
    }
}

stubModule('@iobroker/adapter-core', { Adapter: FakeAdapter });

const realDiscovery = require('./lib/discovery');
let searchResult = [];
let searchError = null;
const searchCalls = [];

stubModule('./lib/discovery', {
    ...realDiscovery,
    discoverPcs: async options => {
        searchCalls.push(options);
        if (searchError) {
            throw searchError;
        }
        return searchResult;
    },
});

const { normalizeDevice } = require('./lib/helpers');
const createWinctrl = require('./main.js');

function resetSearch() {
    searchCalls.length = 0;
    searchResult = [];
    searchError = null;
}

function makeAdapter() {
    const adapter = createWinctrl({ config: {} });
    adapter.started = [];
    adapter.startRunner = async device => {
        adapter.started.push(device);
    };
    return adapter;
}

function makeContext(formResults) {
    const queue = [...formResults];
    const result = {
        forms: [],
        messages: [],
    };
    result.context = {
        showForm: async (schema, options) => {
            result.forms.push({ schema, options });
            return queue.length ? queue.shift() : null;
        },
        showMessage: async message => {
            result.messages.push(message);
        },
    };
    return result;
}

test('PC aus der Suche mit eigenem Namen hinzufügen', async () => {
    resetSearch();
    searchResult = [{ name: 'DESKTOP-7T5VKP4', host: '192.168.2.110', port: 8085, appVersion: '0.1.3' }];
    const adapter = makeAdapter();
    const t = makeContext([
        { network: '', port: 8085 },
        { name: ' HPC ', device: '192.168.2.110:8085', token: ' secret ' },
    ]);

    const result = await adapter.discoverDevices(t.context);

    assert.deepEqual(result, { refresh: 'devices' });
    assert.equal(searchCalls.length, 1);
    assert.equal(searchCalls[0].port, 8085);
    assert.equal(searchCalls[0].hosts, undefined);
    assert.equal(typeof searchCalls[0].setInterval, 'function');
    assert.equal(typeof searchCalls[0].setTimeout, 'function');
    assert.equal(t.messages.length, 0);
    assert.equal(t.forms.length, 2);
    assert.equal(t.forms[1].schema.items.name.type, 'text');
    assert.equal(t.forms[1].options.data.name, '');
    assert.equal(t.forms[1].options.data.device, '192.168.2.110:8085');
    assert.deepEqual(JSON.parse(adapter.states.get('devices').val), [
        { id: 'hpc', name: 'HPC', host: '192.168.2.110', port: 8085, token: 'secret' },
    ]);
    assert.equal(adapter.started.length, 1);
    assert.equal(adapter.started[0].id, 'hpc');
});

test('Leerer Name nutzt den PC-Namen aus der Suche', async () => {
    resetSearch();
    searchResult = [{ name: 'Buero-PC', host: '192.168.2.20', port: 8090, appVersion: '0.1.3' }];
    const adapter = makeAdapter();
    const t = makeContext([
        { network: '', port: 8085 },
        { name: '   ', device: '192.168.2.20:8090', token: 't' },
    ]);

    await adapter.discoverDevices(t.context);

    assert.deepEqual(JSON.parse(adapter.states.get('devices').val), [
        { id: 'buero_pc', name: 'Buero-PC', host: '192.168.2.20', port: 8090, token: 't' },
    ]);
});

test('Doppelter Name aus der Suche bekommt eine neue Kennung', async () => {
    resetSearch();
    searchResult = [{ name: 'HPC', host: '192.168.2.111', port: 8085, appVersion: '0.1.3' }];
    const adapter = makeAdapter();
    await adapter.saveDevicesList([
        normalizeDevice({ id: 'hpc', name: 'HPC', host: '192.168.2.110', port: 8085, token: 't' }),
    ]);
    const t = makeContext([
        { network: '', port: 8085 },
        { name: 'HPC', device: '192.168.2.111:8085', token: 't' },
    ]);

    await adapter.discoverDevices(t.context);

    const saved = JSON.parse(adapter.states.get('devices').val);
    assert.equal(saved.length, 2);
    assert.deepEqual(saved[1], { id: 'hpc_2', name: 'HPC', host: '192.168.2.111', port: 8085, token: 't' });
});

test('Gemerktes Netzwerk und gemerkter Suchport werden im Formular vorbelegt', async () => {
    resetSearch();
    searchResult = [];
    const adapter = makeAdapter();
    await adapter.setStateAsync('info.discoveryNetwork', { val: '192.168.2', ack: true });
    await adapter.setStateAsync('info.discoveryPort', { val: 9000, ack: true });
    const t = makeContext([null]);

    await adapter.discoverDevices(t.context);

    assert.equal(t.forms.length, 1);
    assert.deepEqual(t.forms[0].options.data, { network: '192.168.2', port: 9000 });
    assert.equal(searchCalls.length, 0);
    assert.deepEqual(t.messages, []);
});

test('Neues Netzwerk und neuer Suchport werden gespeichert und verwendet', async () => {
    resetSearch();
    searchResult = [{ name: 'OFFICE', host: '192.168.3.2', port: 8090, appVersion: '' }];
    const adapter = makeAdapter();
    const t = makeContext([
        { network: '192.168.3.0/30', port: 9100 },
        { name: '', device: '192.168.3.2:8090', token: 't' },
    ]);

    await adapter.discoverDevices(t.context);

    assert.equal(searchCalls.length, 1);
    assert.equal(searchCalls[0].port, 9100);
    assert.deepEqual(searchCalls[0].hosts, ['192.168.3.1', '192.168.3.2']);
    assert.equal(adapter.states.get('info.discoveryNetwork').val, '192.168.3.0/30');
    assert.equal(adapter.states.get('info.discoveryPort').val, 9100);
    assert.deepEqual(JSON.parse(adapter.states.get('devices').val), [
        { id: 'office', name: 'OFFICE', host: '192.168.3.2', port: 8090, token: 't' },
    ]);
});

test('Ungültiger Suchport wird abgelehnt und nichts gespeichert', async () => {
    resetSearch();
    const adapter = makeAdapter();
    const t = makeContext([{ network: '', port: 70000 }]);

    const result = await adapter.discoverDevices(t.context);

    assert.deepEqual(result, { refresh: 'devices' });
    assert.equal(searchCalls.length, 0);
    assert.equal(adapter.states.has('devices'), false);
    assert.equal(adapter.states.has('info.discoveryPort'), false);
    assert.equal(adapter.started.length, 0);
    assert.equal(t.messages.length, 1);
    assert.match(t.messages[0].de, /Suchport/);
});

test('Ungültiges Netzwerk wird abgelehnt und die Suche nicht gestartet', async () => {
    resetSearch();
    const adapter = makeAdapter();
    const t = makeContext([{ network: 'kaputt', port: 8085 }]);

    await adapter.discoverDevices(t.context);

    assert.equal(searchCalls.length, 0);
    assert.equal(adapter.states.has('devices'), false);
    assert.equal(adapter.states.has('info.discoveryNetwork'), false);
    assert.match(t.messages[0], /Invalid network or IP address/);
});

test('Fehlender Token wird gemeldet und kein PC angelegt', async () => {
    resetSearch();
    searchResult = [{ name: 'DESKTOP-7T5VKP4', host: '192.168.2.110', port: 8085, appVersion: '0.1.3' }];
    const adapter = makeAdapter();
    const t = makeContext([
        { network: '', port: 8085 },
        { name: '', device: '192.168.2.110:8085', token: '   ' },
    ]);

    await adapter.discoverDevices(t.context);

    assert.equal(searchCalls.length, 1);
    assert.equal(adapter.states.has('devices'), false);
    assert.equal(adapter.started.length, 0);
    assert.match(t.messages[0], /token/i);
});

test('Abbruch im Netzwerkdialog startet keine Suche', async () => {
    resetSearch();
    const adapter = makeAdapter();
    const t = makeContext([null]);

    const result = await adapter.discoverDevices(t.context);

    assert.deepEqual(result, { refresh: 'devices' });
    assert.equal(searchCalls.length, 0);
    assert.deepEqual(t.messages, []);
});

test('Suche ohne Treffer meldet die Einstellungen als Hilfe', async () => {
    resetSearch();
    searchResult = [];
    const adapter = makeAdapter();
    const t = makeContext([{ network: '', port: 8085 }]);

    await adapter.discoverDevices(t.context);

    assert.equal(searchCalls.length, 1);
    assert.equal(t.forms.length, 1);
    assert.equal(adapter.states.has('devices'), false);
    assert.match(t.messages[0].de, /Kein WinCtrl-PC gefunden/);
    assert.match(t.messages[0].de, /Suchport/);
});

test('Bereits vorhandene PCs werden nicht erneut angeboten', async () => {
    resetSearch();
    searchResult = [{ name: 'DESKTOP-7T5VKP4', host: '192.168.2.110', port: 8085, appVersion: '0.1.3' }];
    const adapter = makeAdapter();
    await adapter.saveDevicesList([
        normalizeDevice({ id: 'desktop_7t5vkp4', name: 'DESKTOP-7T5VKP4', host: '192.168.2.110', port: 8085, token: 't' }),
    ]);
    const t = makeContext([{ network: '', port: 8085 }]);

    await adapter.discoverDevices(t.context);

    assert.equal(t.forms.length, 1);
    assert.equal(adapter.started.length, 0);
    assert.match(t.messages[0].de, /schon in der Geräteliste/);
});

test('Unbekannter PC im Formular wird abgelehnt', async () => {
    resetSearch();
    searchResult = [{ name: 'DESKTOP-7T5VKP4', host: '192.168.2.110', port: 8085, appVersion: '0.1.3' }];
    const adapter = makeAdapter();
    const t = makeContext([
        { network: '', port: 8085 },
        { name: '', device: '192.168.2.99:8085', token: 't' },
    ]);

    await adapter.discoverDevices(t.context);

    assert.equal(adapter.states.has('devices'), false);
    assert.equal(adapter.started.length, 0);
    assert.match(t.messages[0], /Select a PC from the list/);
});

test('Suchfehler wird gemeldet', async () => {
    resetSearch();
    searchError = new Error('socket failed');
    const adapter = makeAdapter();
    const t = makeContext([{ network: '', port: 8085 }]);

    await adapter.discoverDevices(t.context);

    assert.equal(t.forms.length, 1);
    assert.equal(adapter.states.has('devices'), false);
    assert.match(t.messages[0], /Search failed: socket failed/);
});

test('Datenpunkte eines PCs liegen nur unter seinem Präfix', async () => {
    const adapter = makeAdapter();
    const device = normalizeDevice({
        id: 'hpc',
        name: 'Home PC',
        host: '192.168.2.110',
        port: 8085,
        token: 't',
    });

    await adapter.ensureDeviceObjects(device);

    const expected = [
        'hpc',
        'hpc.info',
        'hpc.screenshot',
        'hpc.info.connection',
        'hpc.command',
        'hpc.status',
        'hpc.response',
        'hpc.httpStatus',
        'hpc.lastError',
        'hpc.lastCommand',
        'hpc.screenshot.fetch',
        'hpc.screenshot.file',
        'hpc.screenshot.time',
        'hpc.screenshot.error',
    ];
    assert.deepEqual([...adapter.objects.keys()].sort(), [...expected].sort());
    for (const id of adapter.objects.keys()) {
        assert.ok(id === 'hpc' || id.startsWith('hpc.'), `Unerwarteter Datenpunkt auf Wurzelebene: ${id}`);
    }
    for (const rootState of ['command', 'status', 'response', 'httpStatus', 'lastError', 'lastCommand', 'screenshot.fetch']) {
        assert.equal(adapter.objects.has(rootState), false, `Wurzel-Datenpunkt ${rootState} darf nicht angelegt werden`);
    }

    assert.equal(adapter.objects.get('hpc').type, 'device');
    assert.deepEqual(adapter.objects.get('hpc').common, { name: 'Home PC' });
    assert.deepEqual(adapter.objects.get('hpc').native, { host: '192.168.2.110', port: 8085 });
    assert.equal(adapter.objects.get('hpc.info').type, 'channel');
    assert.equal(adapter.objects.get('hpc.screenshot').type, 'channel');

    const command = adapter.objects.get('hpc.command');
    assert.equal(command.type, 'state');
    assert.equal(command.common.write, true);
    assert.equal(command.common.read, true);
    assert.match(command.common.desc, /\/text_einfuegen\?text=Hello/);
    assert.equal(adapter.objects.get('hpc.status').common.states[2], 'success');
    assert.deepEqual(adapter.objects.get('hpc.status').common.states, { 0: 'failed', 1: 'running', 2: 'success' });
    assert.equal(adapter.objects.get('hpc.screenshot.fetch').common.role, 'button');
    assert.equal(adapter.objects.get('hpc.screenshot.fetch').common.read, false);
    assert.equal(adapter.objects.get('hpc.screenshot.fetch').common.write, true);
    assert.match(adapter.objects.get('hpc.screenshot.file').common.desc, /winctrl\.0\/hpc\.png/);
    assert.deepEqual(adapter.subscriptions, ['hpc.*']);
});

test('Anzeigename ändern lässt den Datenpunkt-Präfix unverändert', async () => {
    const adapter = makeAdapter();
    await adapter.ensureDeviceObjects(
        normalizeDevice({ id: 'hpc', name: 'Home PC', host: '192.168.2.110', port: 8085, token: 't' }),
    );
    adapter.objects.get('hpc.command').common.name = 'Custom command name';

    await adapter.ensureDeviceObjects(
        normalizeDevice({ id: 'hpc', name: 'Büro PC', host: '192.168.2.111', port: 8086, token: 't' }),
    );

    assert.deepEqual(adapter.objects.get('hpc').common, { name: 'Büro PC' });
    assert.deepEqual(adapter.objects.get('hpc').native, { host: '192.168.2.111', port: 8086 });
    assert.equal(adapter.objects.get('hpc.command').common.name, 'Custom command name');
    assert.equal([...adapter.objects.keys()].some(id => id.startsWith('büro')), false);
    assert.deepEqual(adapter.subscriptions, ['hpc.*', 'hpc.*']);
});
