'use strict';

const utils = require('@iobroker/adapter-core');
const { DeviceRunner } = require('./lib/runner');
const { WinctrlDeviceManagement } = require('./lib/device-manager');
const { DISCOVERY_PORT, discoverPcs, parseNetworkTargets } = require('./lib/discovery');
const {
    makeBaseUrl,
    uniqueDeviceId,
    normalizeDevice,
    deviceFormSchema,
    discoveryNetworkSchema,
    discoveryFormSchema,
} = require('./lib/helpers');

const DEVICES_STATE = 'devices';

class Winctrl extends utils.Adapter {
    constructor(options) {
        super({ ...options, name: 'winctrl' });
        this.stopping = false;
        this.devices = new Map();
        this.runners = new Map();
        this.connectedDevices = new Set();
        this.connectionState = null;
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        await this.setForeignObjectNotExistsAsync(this.namespace, {
            type: 'meta',
            common: { name: 'WinCtrl files', type: 'meta.user' },
            native: {},
        });
        await this.setObjectNotExistsAsync('info', {
            type: 'channel',
            common: { name: 'Information' },
            native: {},
        });
        await this.setObjectNotExistsAsync('info.connection', {
            type: 'state',
            common: {
                name: 'Connection to a Windows PC',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('info.discoveryNetwork', {
            type: 'state',
            common: {
                name: 'Network used for the last PC search',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('info.discoveryPort', {
            type: 'state',
            common: {
                name: 'UDP port used for the last PC search',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
                def: DISCOVERY_PORT,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(DEVICES_STATE, {
            type: 'state',
            common: {
                name: 'Configured Windows PCs',
                type: 'string',
                role: 'json',
                read: true,
                write: false,
                def: '[]',
                expert: true,
            },
            native: {},
        });
        await this.setAdapterConnection(false);
        await this.subscribeStatesAsync('*');
        // The device manager handles all sendTo messages starting with "dm:".
        this.deviceManagement = new WinctrlDeviceManagement(this, true);

        await this.readDevices();
        if (this.devices.size === 0) {
            await this.migrateLegacyConfig();
        }
        for (const device of this.devices.values()) {
            await this.startRunner(device);
        }
    }

    getDevicesList() {
        return [...this.devices.values()];
    }

    async readDevices() {
        const state = await this.getStateAsync(DEVICES_STATE);
        let list = [];
        if (state && typeof state.val === 'string' && state.val.trim()) {
            try {
                const parsed = JSON.parse(state.val);
                if (Array.isArray(parsed)) {
                    list = parsed.filter(item => item && typeof item === 'object' && item.id);
                }
            } catch (error) {
                this.log.error(`Device list is not valid JSON: ${error.message}`);
            }
        }
        this.devices = new Map(list.map(device => [String(device.id), normalizeDevice(device)]));
    }

    // Older versions stored one PC in the instance settings. Move it to the device list
    // on the first start, so an update does not lose the configured PC.
    async migrateLegacyConfig() {
        const host = String(this.config.clientIp || '').trim();
        const token = String(this.config.token || '').trim();
        if (!host || !token) {
            return;
        }
        const device = normalizeDevice({
            id: uniqueDeviceId(host, []),
            name: host,
            host,
            port: this.config.port || 8085,
            token,
        });
        this.log.info(`Moving the PC from the instance settings into the device list: ${device.name}`);
        await this.saveDevicesList([device]);
    }

    async saveDevicesList(list) {
        this.devices = new Map(list.map(device => [device.id, device]));
        await this.setStateAsync(DEVICES_STATE, { val: JSON.stringify(list), ack: true });
    }

    async startRunner(device) {
        const existing = this.runners.get(device.id);
        if (existing) {
            await existing.stop();
        }
        await this.ensureDeviceObjects(device);
        const runner = new DeviceRunner(this, device);
        this.runners.set(device.id, runner);
        await runner.start();
    }

    async stopRunner(deviceId) {
        const runner = this.runners.get(deviceId);
        if (runner) {
            await runner.stop();
            this.runners.delete(deviceId);
            this.connectedDevices.delete(deviceId);
            await this.updateAdapterConnection();
        }
    }

    // The instance state is true while at least one configured PC answers.
    async setDeviceConnection(deviceId, connected) {
        if (connected) {
            this.connectedDevices.add(deviceId);
        } else {
            this.connectedDevices.delete(deviceId);
        }
        await this.updateAdapterConnection();
    }

    async updateAdapterConnection() {
        if (this.stopping) {
            return;
        }
        let connected = false;
        for (const deviceId of this.runners.keys()) {
            if (this.connectedDevices.has(deviceId)) {
                connected = true;
                break;
            }
        }
        await this.setAdapterConnection(connected);
    }

    async setAdapterConnection(connected) {
        if (this.connectionState === connected) {
            return;
        }
        this.connectionState = connected;
        await this.setStateAsync('info.connection', { val: connected, ack: true });
    }

    async deleteDevice(deviceId) {
        await this.stopRunner(deviceId);
        await this.delObjectAsync(deviceId, { recursive: true });
        for (const extension of ['png', 'jpg', 'bmp']) {
            try {
                await this.delFileAsync(this.namespace, `${deviceId}.${extension}`);
            } catch {
                /* file does not exist */
            }
        }
        await this.saveDevicesList(this.getDevicesList().filter(device => device.id !== deviceId));
    }

    async ensureDeviceObjects(device) {
        const prefix = device.id;
        await this.setObjectAsync(prefix, {
            type: 'device',
            common: { name: device.name },
            native: { host: device.host, port: device.port },
        });
        await this.setObjectNotExistsAsync(`${prefix}.info`, {
            type: 'channel',
            common: { name: 'Information' },
            native: {},
        });
        await this.setObjectNotExistsAsync(`${prefix}.screenshot`, {
            type: 'channel',
            common: { name: 'Screenshot' },
            native: {},
        });
        const states = {
            'info.connection': {
                name: 'Connection to the Windows PC',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
                def: false,
            },
            command: {
                name: 'Command / trigger',
                type: 'string',
                role: 'text',
                read: true,
                write: true,
                def: '',
                desc: 'netflix or /netflix, also paths such as media/pause and triggers with parameters such as /text_einfuegen?text=Hello',
            },
            status: {
                name: 'Execution status',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
                min: 0,
                max: 2,
                def: 0,
                states: { 0: 'failed', 1: 'running', 2: 'success' },
            },
            response: {
                name: 'Response / return value',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            httpStatus: {
                name: 'HTTP status code (0 = no response)',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
                def: 0,
            },
            lastError: {
                name: 'Last execution error',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            lastCommand: {
                name: 'Last trigger sent',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            'screenshot.fetch': {
                name: 'Fetch the last screenshot from the PC',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
                desc: 'Fetched automatically after an action that took a screenshot',
            },
            'screenshot.file': {
                name: 'Screenshot in the ioBroker file storage',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
                desc: `e.g. winctrl.0/${prefix}.png`,
            },
            'screenshot.time': {
                name: 'Capture time of the stored screenshot',
                type: 'number',
                role: 'value.time',
                read: true,
                write: false,
                def: 0,
            },
            'screenshot.error': {
                name: 'Last screenshot fetch error',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
        };
        for (const [name, common] of Object.entries(states)) {
            await this.setObjectNotExistsAsync(`${prefix}.${name}`, {
                type: 'state',
                common,
                native: {},
            });
        }
        await this.subscribeStatesAsync(`${prefix}.*`);
    }

    async onStateChange(id, state) {
        if (this.stopping || !state || state.ack) {
            return;
        }
        const prefix = `${this.namespace}.`;
        if (!id.startsWith(prefix)) {
            return;
        }
        const rest = id.slice(prefix.length);
        const dot = rest.indexOf('.');
        if (dot <= 0) {
            return;
        }
        const runner = this.runners.get(rest.slice(0, dot));
        if (!runner) {
            return;
        }
        const name = rest.slice(dot + 1);
        if (name === 'command') {
            await runner.execute(state.val, state.ts);
        } else if (name === 'screenshot.fetch') {
            await runner.fetchScreenshot(true);
        }
    }

    async onUnload(callback) {
        this.stopping = true;
        try {
            for (const runner of this.runners.values()) {
                await runner.stop();
            }
            this.runners.clear();
            this.connectedDevices.clear();
            await this.setAdapterConnection(false);
        } catch (error) {
            this.log.debug(`Unload: ${error.message}`);
        }
        callback();
    }
}

Winctrl.prototype.discoverDevices = async function discoverDevices(context) {
    let savedNetwork = '';
    try {
        const state = await this.getStateAsync('info.discoveryNetwork');
        savedNetwork = state && typeof state.val === 'string' ? state.val : '';
    } catch (error) {
        this.log.debug(`Discovery network could not be read: ${error.message}`);
    }
    let savedPort = DISCOVERY_PORT;
    try {
        const state = await this.getStateAsync('info.discoveryPort');
        const port = Number(state && state.val);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
            savedPort = port;
        }
    } catch (error) {
        this.log.debug(`Discovery port could not be read: ${error.message}`);
    }
    const input = await context.showForm(discoveryNetworkSchema(), {
        data: { network: savedNetwork, port: savedPort },
        title: { en: 'Search PCs in the network', de: 'PCs im Netzwerk suchen' },
        // A new search must work with an unchanged network, so keep OK enabled.
        ignoreApplyDisabled: true,
    });
    if (!input) {
        return { refresh: 'devices' };
    }
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        await context.showMessage({
            en: 'Enter a search port between 1 and 65535.',
            de: 'Bitte einen Suchport zwischen 1 und 65535 eingeben.',
        });
        return { refresh: 'devices' };
    }
    if (port !== savedPort) {
        try {
            await this.setStateAsync('info.discoveryPort', { val: port, ack: true });
        } catch (error) {
            this.log.debug(`Discovery port could not be saved: ${error.message}`);
        }
    }
    const networkText = String(input.network || '').trim();
    let hosts = [];
    if (networkText) {
        try {
            hosts = parseNetworkTargets(networkText);
        } catch (error) {
            await context.showMessage(error.message);
            return { refresh: 'devices' };
        }
        try {
            await this.setStateAsync('info.discoveryNetwork', { val: networkText, ack: true });
        } catch (error) {
            this.log.debug(`Discovery network could not be saved: ${error.message}`);
        }
    }
    let found;
    try {
        found = await discoverPcs({
            ...(hosts.length ? { hosts } : {}),
            port,
            setInterval: this.setInterval.bind(this),
            clearInterval: this.clearInterval.bind(this),
            setTimeout: this.setTimeout.bind(this),
            clearTimeout: this.clearTimeout.bind(this),
        });
    } catch (error) {
        await context.showMessage(`Search failed: ${error.message}`);
        return { refresh: 'devices' };
    }
    if (!found.length) {
        await context.showMessage({
            en: 'No WinCtrl PC found. Check that the command server uses 0.0.0.0, Windows Firewall allows inbound UDP port 8085 (or the search port you entered), and the network address is correct. In Docker with bridge networking, enter your LAN network, for example 192.168.2.',
            de: 'Kein WinCtrl-PC gefunden. Prüfe, ob der Kommandoserver auf 0.0.0.0 eingestellt ist, die Windows-Firewall eingehend UDP-Port 8085 (oder deinen eingegebenen Suchport) erlaubt und die Netzwerkangabe stimmt. In Docker mit Bridge-Netzwerk das LAN-Netz angeben, zum Beispiel 192.168.2.',
        });
        return { refresh: 'devices' };
    }
    const list = this.getDevicesList();
    const choices = found.filter(
        device => !list.some(item => item.host === device.host && Number(item.port) === device.port),
    );
    if (!choices.length) {
        await context.showMessage({
            en: 'All PCs found are already in the device list.',
            de: 'Alle gefundenen PCs stehen schon in der Geräteliste.',
        });
        return { refresh: 'devices' };
    }
    const data = await context.showForm(discoveryFormSchema(choices), {
        data: { name: '', device: `${choices[0].host}:${choices[0].port}`, token: '' },
        title: { en: 'Add PC from network search', de: 'PC aus der Netzwerksuche hinzufügen' },
    });
    if (!data) {
        return { refresh: 'devices' };
    }
    const chosen = choices.find(device => `${device.host}:${device.port}` === String(data.device));
    if (!chosen) {
        await context.showMessage('Select a PC from the list.');
        return { refresh: 'devices' };
    }
    const token = String(data.token || '').trim();
    if (!token) {
        await context.showMessage('Enter the token configured in the companion.');
        return { refresh: 'devices' };
    }
    const name = String(data.name || '').trim() || chosen.name;
    const device = normalizeDevice({
        id: uniqueDeviceId(
            name,
            list.map(item => item.id),
        ),
        name,
        host: chosen.host,
        port: chosen.port,
        token,
    });
    await this.saveDevicesList([...list, device]);
    await this.startRunner(device);
    this.log.info(`Added PC from network search: ${device.name} (${device.host}:${device.port})`);
    return { refresh: 'devices' };
};

Winctrl.prototype.addDeviceByForm = async function addDeviceByForm(context) {
    const list = this.getDevicesList();
    const data = await context.showForm(deviceFormSchema(), {
        data: { name: '', host: '', port: 8085, token: '' },
    });
    if (!data) {
        return;
    }
    try {
        makeBaseUrl(data.host, data.port);
    } catch (error) {
        await context.showMessage(error.message);
        return;
    }
    if (!String(data.token || '').trim()) {
        await context.showMessage('Enter the token configured in the companion.');
        return;
    }
    const host = String(data.host).trim();
    const device = normalizeDevice({
        id: uniqueDeviceId(
            data.name || host,
            list.map(item => item.id),
        ),
        name: String(data.name || '').trim() || host,
        host,
        port: data.port,
        token: String(data.token).trim(),
    });
    await this.saveDevicesList([...list, device]);
    await this.startRunner(device);
};

Winctrl.prototype.editDeviceByForm = async function editDeviceByForm(deviceId, context) {
    const list = this.getDevicesList();
    const current = list.find(item => item.id === deviceId);
    if (!current) {
        await context.showMessage('This PC is no longer in the list.');
        return;
    }
    const data = await context.showForm(deviceFormSchema(), {
        data: {
            name: current.name,
            host: current.host,
            port: current.port,
            token: current.token,
        },
    });
    if (!data) {
        return;
    }
    try {
        makeBaseUrl(data.host, data.port);
    } catch (error) {
        await context.showMessage(error.message);
        return;
    }
    const updated = normalizeDevice({
        ...current,
        name: String(data.name || '').trim() || current.name,
        host: String(data.host).trim(),
        port: data.port,
        token: String(data.token || '').trim() || current.token,
    });
    await this.saveDevicesList(list.map(item => (item.id === deviceId ? updated : item)));
    await this.startRunner(updated);
};

Winctrl.prototype.removeDevice = async function removeDevice(deviceId) {
    await this.deleteDevice(deviceId);
};

if (require.main !== module) {
    module.exports = options => new Winctrl(options);
    module.exports.helpers = require('./lib/helpers');
} else {
    new Winctrl();
}
