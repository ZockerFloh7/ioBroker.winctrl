'use strict';

const {
    SCREENSHOT_PATH,
    makeBaseUrl,
    normalizeTrigger,
    applyTriggerToUrl,
    isWinCtrlPing,
    interpretResponse,
    hasNewScreenshot,
    screenshotFileName,
    parseCaptureTime,
    describeScreenshotFailure,
} = require('./helpers');

const REQUEST_TIMEOUT_MS = 600000;
const HEARTBEAT_MS = 30000;
const SCREENSHOT_TIMEOUT_MS = 30000;
const SCREENSHOT_MAX_BYTES = 50 * 1024 * 1024;

class DeviceRunner {
    constructor(adapter, device) {
        this.adapter = adapter;
        this.device = device;
        this.busy = false;
        this.pinging = false;
        this.fetchingScreenshot = false;
        this.heartbeat = null;
        this.controllers = new Set();
        this.baseUrl = '';
        this.connection = null;
    }

    get prefix() {
        return this.device.id;
    }

    async start() {
        await this.setState('info.connection', false);
        try {
            this.baseUrl = makeBaseUrl(this.device.host, this.device.port);
            if (!String(this.device.token || '').trim()) {
                throw new Error('Token is missing in the device settings.');
            }
        } catch (error) {
            this.adapter.log.error(`${this.device.name}: ${error.message}`);
            await this.setState('lastError', error.message);
            return;
        }
        const previous = await this.adapter.getStateAsync(`${this.prefix}.status`);
        if (previous && previous.val === 1) {
            await this.writeResult(
                0,
                'Adapter restarted; result of the previous run is unknown.',
                0,
                'The previous run was not observed to completion.',
            );
        }
        await this.checkConnection();
        this.heartbeat = this.adapter.setInterval(() => {
            void this.checkConnection().catch(error => this.adapter.log.debug(`${this.device.name}: ${error.message}`));
        }, HEARTBEAT_MS);
    }

    async stop() {
        if (this.heartbeat) {
            this.adapter.clearInterval(this.heartbeat);
            this.heartbeat = null;
        }
        for (const controller of this.controllers) {
            controller.abort();
        }
        this.controllers.clear();
        try {
            await this.setState('info.connection', false);
        } catch {
            /* adapter is stopping */
        }
    }

    setState(name, value) {
        if (name === 'info.connection') {
            return this.setConnection(value);
        }
        return this.adapter.setStateAsync(`${this.prefix}.${name}`, { val: value, ack: true });
    }

    async setConnection(connected) {
        this.connection = connected;
        await this.adapter.setStateAsync(`${this.prefix}.info.connection`, { val: connected, ack: true });
        if (typeof this.adapter.setDeviceConnection === 'function') {
            await this.adapter.setDeviceConnection(this.device.id, connected);
        }
    }

    async request(path, timeoutMs, binary = false) {
        const controller = new AbortController();
        this.controllers.add(controller);
        const timer = this.adapter.setTimeout(() => controller.abort(), timeoutMs);
        try {
            const url = applyTriggerToUrl(new URL(this.baseUrl), path);
            const res = await fetch(url, {
                method: 'GET',
                redirect: 'error',
                signal: controller.signal,
                headers: {
                    Authorization: `Bearer ${this.device.token}`,
                    Accept: binary ? 'image/*, application/json' : 'application/json',
                },
            });
            // Timer deliberately remains active while reading the body.
            if (binary) {
                return {
                    code: res.status,
                    body: Buffer.from(await res.arrayBuffer()),
                    contentType: res.headers.get('content-type') || '',
                    captureTime: res.headers.get('x-winctrl-screenshot-time') || '',
                };
            }
            const text = await res.text();
            let data = null;
            try {
                data = JSON.parse(text);
            } catch {
                /* handled by caller */
            }
            return { code: res.status, data, text };
        } catch (error) {
            if (controller.signal.aborted) {
                throw new Error(
                    this.adapter.stopping
                        ? 'Adapter is stopping.'
                        : `Request timed out after ${timeoutMs / 1000} seconds; the Windows action may still be running.`,
                );
            }
            // Do not log URL/config/headers or nested errors containing credentials.
            throw new Error(`WinCtrl request failed (${error.code || error.name || 'network error'}).`);
        } finally {
            this.adapter.clearTimeout(timer);
            this.controllers.delete(controller);
        }
    }

    async checkConnection() {
        if (this.adapter.stopping || this.pinging || this.busy || !this.baseUrl) {
            return;
        }
        this.pinging = true;
        try {
            const res = await this.request('/ping', 4000);
            if (!this.adapter.stopping && !this.busy) {
                await this.setState('info.connection', isWinCtrlPing(res));
            }
        } catch {
            if (!this.adapter.stopping && !this.busy) {
                await this.setState('info.connection', false);
            }
        } finally {
            this.pinging = false;
        }
    }

    async fetchScreenshot(fromButton = false) {
        if (this.fetchingScreenshot || !this.baseUrl) {
            return;
        }
        this.fetchingScreenshot = true;
        try {
            const res = await this.request(SCREENSHOT_PATH, SCREENSHOT_TIMEOUT_MS, true);
            if (this.adapter.stopping) {
                return;
            }
            if (res.code !== 200) {
                throw new Error(describeScreenshotFailure(res.code, res.body.toString('utf8')));
            }
            if (res.body.length > SCREENSHOT_MAX_BYTES) {
                throw new Error(`Screenshot is larger than ${SCREENSHOT_MAX_BYTES / 1024 / 1024} MB.`);
            }
            const fileName = screenshotFileName(res.contentType, this.prefix);
            await this.adapter.writeFileAsync(this.adapter.namespace, fileName, res.body);
            // State changes come after the file, so a listener on screenshot.time sees the new image.
            await Promise.all([
                this.setState('screenshot.file', `${this.adapter.namespace}/${fileName}`),
                this.setState('screenshot.error', ''),
            ]);
            await this.setState('screenshot.time', parseCaptureTime(res.captureTime) ?? Date.now());
            this.adapter.log.debug(
                `${this.device.name}: screenshot stored as ${this.adapter.namespace}/${fileName} (${res.body.length} bytes).`,
            );
        } catch (error) {
            if (!this.adapter.stopping) {
                await this.setState('screenshot.error', error.message);
                this.adapter.log.warn(`${this.device.name}: screenshot: ${error.message}`);
            }
        } finally {
            this.fetchingScreenshot = false;
            if (fromButton && !this.adapter.stopping) {
                const button = await this.adapter.getStateAsync(`${this.prefix}.screenshot.fetch`);
                if (button) {
                    await this.setState('screenshot.fetch', button.val);
                }
            }
        }
    }

    async writeResult(status, response, httpCode, error) {
        await Promise.all([
            this.setState('status', status),
            this.setState('response', response),
            this.setState('httpStatus', httpCode),
            this.setState('lastError', error || ''),
        ]);
    }

    async execute(value, ts) {
        if (this.busy) {
            this.adapter.log.warn(`${this.device.name}: command not executed, the previous request is still running.`);
            return;
        }
        if (!this.baseUrl) {
            return;
        }
        this.busy = true;
        try {
            const trigger = normalizeTrigger(value);
            await Promise.all([
                this.setState('status', 1),
                this.setState('response', ''),
                this.setState('lastError', ''),
                this.setState('httpStatus', 0),
                this.setState('lastCommand', trigger),
            ]);
            const res = await this.request(trigger, REQUEST_TIMEOUT_MS);
            if (this.adapter.stopping) {
                return;
            }
            const data = res.data;
            if (res.code === 401 || res.code === 403) {
                await this.setState('info.connection', false);
                await this.writeResult(0, 'Token was rejected.', res.code, 'Authentication failed.');
            } else if (data && [0, 1, 2].includes(data.status)) {
                await this.setState('info.connection', true);
                const result = interpretResponse(res);
                if (result.status === 2 && hasNewScreenshot(data)) {
                    // Before the result, so the image is in place when status becomes 2.
                    await this.fetchScreenshot();
                    if (this.adapter.stopping) {
                        return;
                    }
                }
                await this.writeResult(result.status, result.response, res.code, result.error);
            } else {
                await this.writeResult(
                    0,
                    'Invalid WinCtrl response (JSON expected).',
                    res.code,
                    'No valid status response received. Check the Windows app and token.',
                );
                await this.setState('info.connection', false);
            }
        } catch (error) {
            if (this.adapter.stopping) {
                return;
            }
            await this.writeResult(0, error.message, 0, error.message);
        } finally {
            // Confirm only if no newer command was written in the meantime.
            if (!this.adapter.stopping) {
                try {
                    const latest = await this.adapter.getStateAsync(`${this.prefix}.command`);
                    if (latest && !latest.ack && latest.ts === ts && latest.val === value) {
                        await this.setState('command', value);
                    }
                } catch (error) {
                    this.adapter.log.debug(`${this.device.name}: acknowledgement: ${error.message}`);
                }
            }
            this.busy = false;
        }
    }
}

module.exports = { DeviceRunner };
