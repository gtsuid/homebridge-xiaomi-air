const { MiotDevice } = require('./Base');

// HomeKit warns once a characteristic has been waiting for three seconds.
const CHARACTERISTIC_READ_TIMEOUT = 2500;

class MiotAirConditioner extends MiotDevice {
    constructor(platform, config, { model, name: defaultName, profile, writable, modes, targetTemperatureStep }) {
        const name = config.airConditionerName || defaultName;
        super(platform, config, {
            name,
            family: profile.family,
            profiles: { [model]: profile },
            writable,
            readModes: Object.values(modes),
            writeModes: [modes.COOL]
        });
        this.model = model;
        this.modes = modes;
        this.properties = profile.properties;
        this.targetTemperatureStep = targetTemperatureStep;
        const [, , , , fanLevelMax] = this.properties.fanLevel;
        this.fanLevelMax = fanLevelMax;
        this.Service = platform.Service;
        this.C = platform.Characteristic;
        this.fanSpeedProperty = 'fanLevel';
        this.controlQueue = Promise.resolve();
        this.unsupportedSwingAxes = new Set();
        return [{
            name,
            uuid_base: `${config.ip}:air-conditioner`,
            getServices: () => [this.information(), this.heaterCooler(name)]
        }];
    }

    information() {
        return new this.Service.AccessoryInformation()
            .setCharacteristic(this.C.Manufacturer, 'Xiaomi')
            .setCharacteristic(this.C.Model, this.model)
            .setCharacteristic(this.C.SerialNumber, this.serialNumber)
            .setCharacteristic(this.C.FirmwareRevision, this.firmwareRevision);
    }

    withReadDeadline(read, fallback) {
        let response;
        return () => {
            if (response) return response;

            // Retain the response until the LAN work settles, even after HomeKit stops waiting.
            const pending = Promise.resolve().then(read);
            const clear = () => { response = undefined; };
            pending.then(clear, clear);
            let timer;
            const deadline = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('AC characteristic read timed out')), CHARACTERISTIC_READ_TIMEOUT);
            });
            response = Promise.race([pending, deadline]).catch(error => {
                const value = fallback?.();
                if (value !== undefined) return value;
                const hap = this.platform.api?.hap;
                if (hap) throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                throw error;
            }).finally(() => clearTimeout(timer));
            return response;
        };
    }

    controlWrite(action, write) {
        return value => {
            this.platform.log.debug?.(`[${this.displayName}] ${action}: ${value}`);
            const result = this.controlQueue.then(() => write(value));
            this.controlQueue = result.catch(() => {});
            return result.catch(error => {
                this.platform.log.warn?.(`[${this.displayName}] ${action} failed: ${error.message}`);
                const hap = this.platform.api?.hap;
                if (hap) throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                throw error;
            });
        };
    }

    async selectCoolingMode() {
        if (await this.readPower() && await this.read('mode') !== this.modes.COOL) {
            await this.write('mode', this.modes.COOL);
        }
    }

    async setPower(on, service) {
        await this.write('power', on);
        this.power = on;
        if (!on) {
            this.swingStartedPower = false;
            service.updateCharacteristic(this.C.SwingMode, this.C.SwingMode.SWING_DISABLED);
        }
        // Publish the acknowledged power change even if selecting Cool subsequently fails.
        service.updateCharacteristic(this.C.Active, on ? this.C.Active.ACTIVE : this.C.Active.INACTIVE);
        service.updateCharacteristic(this.C.CurrentHeaterCoolerState,
            on ? this.C.CurrentHeaterCoolerState.IDLE : this.C.CurrentHeaterCoolerState.INACTIVE);
        if (on && await this.read('mode') !== this.modes.COOL) {
            await this.write('mode', this.modes.COOL);
        }
    }

    async writeSwing(enabled, service) {
        // Pair the off request with the power-on initiated by the Home tile's swing request.
        if (!enabled && this.swingStartedPower) {
            await this.setPower(false, service);
            return;
        }
        // An inactive unit already has no swing. Avoid firmware rejecting an off-state write.
        if (!await this.readPower()) {
            if (!enabled) return;
            await this.setPower(true, service);
            this.swingStartedPower = true;
        }
        let supported = 0;
        for (const property of ['verticalSwing', 'horizontalSwing']) {
            if (this.unsupportedSwingAxes.has(property)) continue;
            try {
                await this.write(property, enabled);
                supported++;
            } catch (error) {
                // Firmware can expose an axis in its spec without allowing it over LAN.
                if (![-4002, -4003].includes(error.miotCode)) throw error;
                this.unsupportedSwingAxes.add(property);
                this.platform.log.debug?.(`[${this.displayName}] ${error.message}`);
            }
        }
        if (!supported) throw new Error('Neither swing axis accepts local control');
    }

    async readSwing() {
        for (const property of ['verticalSwing', 'horizontalSwing']) {
            if (!this.unsupportedSwingAxes.has(property) && await this.read(property)) {
                return this.C.SwingMode.SWING_ENABLED;
            }
        }
        if (this.unsupportedSwingAxes.size === 2) throw new Error('Neither swing axis accepts local control');
        return this.C.SwingMode.SWING_DISABLED;
    }

    readPower() {
        this.powerRead ??= this.read('power')
            .then(value => {
                this.power = value;
                return value;
            })
            .finally(() => { this.powerRead = undefined; });
        return this.powerRead;
    }

    async readTargetTemperature() {
        if (this.power === false && this.targetTemperature !== undefined) {
            return this.targetTemperature;
        }

        // Reuse a pending LAN read so repeated HomeKit requests don't grow the queue.
        this.targetTemperatureRead ??= this.read('targetTemperature')
            .then(value => {
                this.targetTemperature = value;
                return value;
            })
            .finally(() => { this.targetTemperatureRead = undefined; });

        try {
            return await this.targetTemperatureRead;
        } catch (error) {
            if (this.targetTemperature !== undefined) return this.targetTemperature;
            throw error;
        }
    }

    async currentState() {
        const state = this.C.CurrentHeaterCoolerState;
        if (!await this.readPower()) return state.INACTIVE;
        if (await this.read('mode') !== this.modes.COOL) return state.IDLE;
        // Some firmware may expose the standard properties but omit compressor telemetry over LAN.
        const frequency = await this.read('compressorFrequency').catch(() => undefined);
        const cooling = frequency === undefined
            ? await this.read('temperature') > await this.readTargetTemperature()
            : frequency > 0;
        return cooling ? state.COOLING : state.IDLE;
    }

    async readFanSpeed() {
        const preferred = this.fanSpeedProperty;
        const value = await this.read(preferred).catch(() => undefined);
        if (value !== undefined) return { property: preferred, value };

        const property = preferred === 'fanLevel' ? 'fanPercent' : 'fanLevel';
        return { property, value: await this.read(property) };
    }

    async writeFanSpeed(percent) {
        const { property } = await this.readFanSpeed();
        if (property === 'fanLevel') {
            const level = percent === 0 ? 0 : Math.max(1, Math.round(percent * this.fanLevelMax / 100));
            try {
                await this.write('fanLevel', level);
                this.fanSpeedProperty = 'fanLevel';
                return;
            } catch (error) {
                // Retry via fan-percent only when the device explicitly rejects the property.
                if (![-4002, -4003, -4005].includes(error.miotCode)) throw error;
                await this.read('fanPercent');
            }
        }
        await this.write('fanPercent', Math.round(percent));
        this.fanSpeedProperty = 'fanPercent';
    }

    heaterCooler(name) {
        const C = this.C;
        const service = new this.Service.HeaterCooler(name);
        const target = service.getCharacteristic(C.TargetHeaterCoolerState)
            .setProps({ validValues: [C.TargetHeaterCoolerState.COOL] })
            .onGet(() => C.TargetHeaterCoolerState.COOL)
            .onSet(this.controlWrite('Select Cool', () => this.selectCoolingMode()));
        target.updateValue(C.TargetHeaterCoolerState.COOL);

        service.getCharacteristic(C.Active)
            .onGet(this.withReadDeadline(async () => await this.readPower() ? C.Active.ACTIVE : C.Active.INACTIVE))
            .onSet(this.controlWrite('Set power', value => this.setPower(value === C.Active.ACTIVE, service)));
        service.getCharacteristic(C.CurrentHeaterCoolerState)
            .onGet(this.withReadDeadline(() => this.currentState()));
        const [, , , minTemperature, maxTemperature] = this.properties.temperature;
        const [, , , minTarget, maxTarget] = this.properties.targetTemperature;
        const step = this.targetTemperatureStep;
        service.getCharacteristic(C.CurrentTemperature)
            .setProps({ minValue: minTemperature, maxValue: maxTemperature })
            .onGet(this.withReadDeadline(() => this.read('temperature')));
        service.getCharacteristic(C.CoolingThresholdTemperature)
            .setProps({ minValue: minTarget, maxValue: maxTarget, minStep: step })
            .onGet(this.withReadDeadline(() => this.readTargetTemperature(), () => this.targetTemperature))
            .onSet(this.controlWrite('Set temperature', async value => {
                const setpoint = Math.round(value / step) * step;
                await this.write('targetTemperature', setpoint);
                this.targetTemperature = setpoint;
            }));
        service.getCharacteristic(C.RotationSpeed)
            .onGet(this.withReadDeadline(async () => {
                const { property, value } = await this.readFanSpeed();
                return property === 'fanLevel' ? Math.round(value * 100 / this.fanLevelMax) : Math.min(value, 100);
            }))
            .onSet(this.controlWrite('Set fan speed', value => this.writeFanSpeed(value)));
        service.getCharacteristic(C.SwingMode)
            .onGet(this.withReadDeadline(() => this.readSwing()))
            .onSet(this.controlWrite('Set swing', value => this.writeSwing(value === C.SwingMode.SWING_ENABLED, service)));
        return service;
    }
}

module.exports = MiotAirConditioner;
