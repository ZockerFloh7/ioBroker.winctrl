'use strict';

const { DeviceManagement } = require('@iobroker/dm-utils');

class WinctrlDeviceManagement extends DeviceManagement {
    getInstanceInfo() {
        return {
            apiVersion: 'v3',
            actions: [
                {
                    id: 'addDevice',
                    icon: 'add',
                    title: { en: 'Add PC', de: 'PC hinzufügen' },
                    description: {
                        en: 'Add a Windows PC with the WinCtrl companion',
                        de: 'Windows-PC mit WinCtrl Companion hinzufügen',
                    },
                    handler: async context => {
                        await this.adapter.addDeviceByForm(context);
                        return { refresh: 'devices' };
                    },
                },
                {
                    id: 'discoverDevices',
                    icon: 'search',
                    title: { en: 'Search PCs', de: 'PCs suchen' },
                    description: {
                        en: 'Search for WinCtrl PCs in the local network',
                        de: 'Nach WinCtrl-PCs im lokalen Netzwerk suchen',
                    },
                    handler: async context => this.adapter.discoverDevices(context),
                },
            ],
        };
    }

    loadDevices(context) {
        const devices = this.adapter.getDevicesList();
        context.setTotalDevices(devices.length);
        for (const device of devices) {
            context.addDevice({
                id: device.id,
                identifier: `${device.host}:${device.port}`,
                name: device.name,
                status: {
                    connection: {
                        stateId: `${this.adapter.namespace}.${device.id}.info.connection`,
                        mapping: { true: 'connected', false: 'disconnected' },
                    },
                },
                actions: [
                    {
                        id: 'screenshot',
                        icon: 'photo_camera',
                        description: { en: 'Fetch the last screenshot', de: 'Letzten Screenshot holen' },
                        needsConnection: true,
                        handler: async deviceId => {
                            const runner = this.adapter.runners.get(deviceId);
                            if (runner) {
                                await runner.fetchScreenshot();
                            }
                            return { refresh: 'devices' };
                        },
                    },
                    {
                        id: 'edit',
                        icon: 'settings',
                        description: { en: 'Edit settings', de: 'Einstellungen bearbeiten' },
                        handler: async (deviceId, actionContext) => {
                            await this.adapter.editDeviceByForm(deviceId, actionContext);
                            return { refresh: 'devices' };
                        },
                    },
                    {
                        id: 'delete',
                        icon: 'delete',
                        description: { en: 'Remove', de: 'Entfernen' },
                        handler: async (deviceId, actionContext) => {
                            const confirmed = await actionContext.showConfirmation({
                                en: 'Remove this PC? Its data points and the stored screenshot are deleted.',
                                de: 'Diesen PC entfernen? Seine Datenpunkte und der gespeicherte Screenshot werden gelöscht.',
                            });
                            if (confirmed) {
                                await this.adapter.removeDevice(deviceId);
                            }
                            return { refresh: 'devices' };
                        },
                    },
                ],
            });
        }
    }
}

module.exports = { WinctrlDeviceManagement };
