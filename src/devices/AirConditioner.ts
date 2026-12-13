import { AccessoryContext, BaseDevice, isDeviceOnlineForHomeKit } from '../baseDevice.js';
import { LGThinQHomebridgePlatform } from '../platform.js';
import { CharacteristicValue, Logger, PlatformAccessory, Service } from 'homebridge';
import { Device } from '../lib/Device.js';
import { EnumValue, RangeValue, ValueType } from '../lib/DeviceModel.js';
import { normalizeBoolean, normalizeNumber } from '../utils/normalize.js';
import { cToF, fToC } from '../utils/temperature.js';
import { hasSnapshotKey, snapshotBoolean, snapshotNumber } from './helpers.js';

export enum ACModelType {
  AWHP = 'AWHP',
  RAC = 'RAC',
}

export const FAN_SPEED_AUTO = 8;
export const AIR_CONDITIONER_TEMPERATURE_KEEP_ALIVE_INTERVAL_MS = 60000;
export const AIR_CONDITIONER_TEMPERATURE_KEEP_ALIVE_MAX_FAILURES = 3;

export enum FanSpeed {
  LOW = 2,
  LOW_MEDIUM = 3,
  MEDIUM = 4,
  MEDIUM_HIGH = 5,
  HIGH = 6
}

const HOMEKIT_FAN_SPEED_DEFAULT = 50;
const HOMEKIT_FAN_SPEED_MAX = 100;
const LG_FAN_SPEED_MIN = FanSpeed.LOW;
const LG_FAN_SPEED_MAX = FanSpeed.HIGH;

enum OpMode {
  AUTO = 6,
  COOL = 0,
  HEAT = 4,
  FAN = 2,
  DRY = 1,
  AIR_CLEAN = 5,
}

export type Config = {
  ac_swing_mode: string,
  ac_air_quality: boolean,
  ac_mode: string,
  ac_temperature_sensor: boolean,
  ac_humidity_sensor: boolean,
  ac_led_control: boolean,
  ac_fan_control: boolean,
  ac_jet_control: boolean,
  ac_lh_mode: boolean,
  ac_temperature_unit: string,
  ac_buttons: { name: string, op_mode: string }[],
  ac_air_clean: boolean,
  ac_energy_save: boolean,
}

export type AirConditionerAirQualityState = {
  isOn: boolean;
  overall: number;
  PM2: number;
  PM10: number;
};

export type AirConditionerState = {
  opMode: number;
  isPowerOn: boolean;
  currentRelativeHumidity: number;
  currentTemperature: number;
  targetTemperature: number;
  airQuality: AirConditionerAirQualityState | null;
  windStrength: number;
  isWindStrengthAuto: boolean;
  isSwingOn: boolean;
  isLightOn: boolean;
  currentConsumption: number;
  type: ACModelType | string;
};

export type AirConditionerTargetHeaterCoolerStateValues = {
  AUTO: number;
  HEAT: number;
  COOL: number;
};

export type AirConditionerCurrentHeaterCoolerStateValues = {
  INACTIVE: number;
  HEATING: number;
  COOLING: number;
};

export type AirConditionerTargetFanStateValues = {
  AUTO: number;
  MANUAL?: number;
};

export type AirConditionerActiveValues = {
  ACTIVE: number;
  INACTIVE: number;
};

export type AirConditionerSwingModeValues = {
  SWING_ENABLED: number;
  SWING_DISABLED: number;
};

export type AirConditionerCommandPayload = {
  dataKey: string | null;
  dataValue: CharacteristicValue | null;
  dataSetList?: Record<string, unknown> | null;
  dataGetList?: unknown;
};

export type AirConditionerSwingCommand = {
  payload: AirConditionerCommandPayload;
  command?: 'Set' | 'Operation';
  ctrlKey?: string;
  snapshotUpdates: Record<string, string>;
};

export type AirConditionerFeatureCommand = {
  payload: {
    dataKey: string;
    dataValue: number;
  };
  snapshotUpdates: Record<string, number>;
};

export type AirConditionerKeepAliveCommand = {
  deviceId: string;
  payload: AirConditionerCommandPayload;
  command: 'Set';
  ctrlKey: string;
  ctrlPath: string;
};

export type AirConditionerHeaterCoolerCharacteristicUpdate = {
  currentState: number;
  targetState?: number;
};

export type AirConditionerFanCharacteristicUpdate = {
  rotationSpeed: number;
  swingMode: number;
};

export type AirConditionerFanV2CharacteristicUpdate = {
  active: number;
  targetFanState: number;
  rotationSpeed?: number;
  swingMode: number;
};

export type AirConditionerAirQualityCharacteristicUpdate = {
  airQuality: number;
  PM2?: number;
  PM10?: number;
};

export type AirConditionerSensorCharacteristicUpdate = {
  value: number;
  statusActive: boolean;
};

export type AirConditionerThresholdTemperatureUpdate = {
  heatingThresholdTemperature?: number;
  coolingThresholdTemperature?: number;
};

export type AirConditionerTargetHeaterCoolerSetup = {
  validValues: number[];
  initialValue: number;
};

export type AirConditionerTemperatureRangeProps = {
  minValue: number;
  maxValue: number;
  minStep: number;
};

export type AirConditionerFanRotationSpeedProps = {
  minValue: number;
  maxValue: number;
  minStep: number;
};

function isFahrenheitAirConditioner(config: Config): boolean {
  return (config.ac_temperature_unit || '').toLowerCase() === 'f';
}

function convertTemperatureCelsiusFromLGToHomekit(
  temperature: number,
  device: Device,
  config: Config,
  logger: Logger,
): number {
  const tempNum = Number(temperature);
  if (!isFahrenheitAirConditioner(config)) {
    return tempNum;
  }
  try {
    const mapped = device.deviceModel.lookupMonitorValue && device.deviceModel.lookupMonitorValue('TempCelToFah', String(tempNum));
    if (typeof mapped !== 'undefined' && mapped !== null) {
      const n = Number(mapped);
      if (!isNaN(n)) {
        return Math.round(fToC(n) * 100) / 100;
      }
    }
  } catch (e) {
    logger.warn('Temperature mapping lookup failed, falling back to direct conversion.', e);
  }
  const c = Math.round(fToC(tempNum) * 100) / 100;
  return c;
}

function convertTemperatureCelsiusFromHomekitToLG(
  temperatureInCelsius: CharacteristicValue,
  device: Device,
  config: Config,
  logger: Logger,
): number {
  const tempNum = Number(temperatureInCelsius);
  if (!isFahrenheitAirConditioner(config)) {
    return tempNum;
  }
  const temperatureInFahrenheit = Math.round(cToF(tempNum));
  try {
    const mapped = device.deviceModel.lookupMonitorValue && device.deviceModel.lookupMonitorValue('TempFahToCel', String(temperatureInFahrenheit));
    if (typeof mapped !== 'undefined' && mapped !== null) {
      const n = Number(mapped);
      if (!isNaN(n)) {
        return n;
      }
    }
  } catch (e) {
    logger.warn('Temperature mapping lookup failed, falling back to direct conversion.', e);
  }
  return temperatureInFahrenheit;
}

function readAirQualityState(data: any, isPowerOn: boolean): AirConditionerAirQualityState | null {
  if (!hasSnapshotKey(data, 'airState.quality.overall') &&
    !hasSnapshotKey(data, 'airState.quality.PM2') &&
    !hasSnapshotKey(data, 'airState.quality.PM10')) {
    return null;
  }

  return {
    isOn: isPowerOn || snapshotBoolean(data, 'airState.quality.sensorMon'),
    overall: snapshotNumber(data, 'airState.quality.overall'),
    PM2: snapshotNumber(data, 'airState.quality.PM2'),
    PM10: snapshotNumber(data, 'airState.quality.PM10'),
  };
}

function readWindStrength(data: any): number {
  const raw = data && data['airState.windStrength'];
  const num = Number(raw);
  if (!isNaN(num)) {
    if (num === FAN_SPEED_AUTO) {
      return HOMEKIT_FAN_SPEED_DEFAULT;
    }
    if (num >= LG_FAN_SPEED_MIN && num <= LG_FAN_SPEED_MAX) {
      return Math.round(((num - LG_FAN_SPEED_MIN) / (LG_FAN_SPEED_MAX - LG_FAN_SPEED_MIN)) * HOMEKIT_FAN_SPEED_MAX) || 1;
    }
  }
  return HOMEKIT_FAN_SPEED_DEFAULT;
}

export function readAirConditionerState(data: any, device: Device, config: Config, logger: Logger): AirConditionerState {
  const snapshot = data ?? {};
  const isPowerOn = snapshotBoolean(snapshot, 'airState.operation');
  const humidity = snapshotNumber(snapshot, 'airState.humidity.current');
  const consumption = snapshotNumber(snapshot, 'airState.energy.onCurrent', NaN);
  const vStep = Math.floor(snapshotNumber(snapshot, 'airState.wDir.vStep') / 100),
    hStep = Math.floor(snapshotNumber(snapshot, 'airState.wDir.hStep') / 100);

  return {
    opMode: snapshotNumber(snapshot, 'airState.opMode', OpMode.COOL),
    isPowerOn,
    currentRelativeHumidity: humidity > 100 ? humidity / 10 : humidity,
    currentTemperature: convertTemperatureCelsiusFromLGToHomekit(
      snapshotNumber(snapshot, 'airState.tempState.current'),
      device,
      config,
      logger,
    ),
    targetTemperature: convertTemperatureCelsiusFromLGToHomekit(
      snapshotNumber(snapshot, 'airState.tempState.target'),
      device,
      config,
      logger,
    ),
    airQuality: readAirQualityState(snapshot, isPowerOn),
    windStrength: readWindStrength(snapshot),
    isWindStrengthAuto: Number(snapshot['airState.windStrength']) === FAN_SPEED_AUTO,
    isSwingOn: !!(vStep + hStep),
    isLightOn: snapshotBoolean(snapshot, 'airState.lightingState.displayControl'),
    currentConsumption: Number.isNaN(consumption) ? 0 : consumption / 100,
    type: device.deviceModel.data.Info?.modelType || ACModelType.RAC,
  };
}

export function targetOpModeFromHomeKit(
  value: CharacteristicValue,
  currentOpMode: number,
  targetState: AirConditionerTargetHeaterCoolerStateValues,
): number {
  switch (value) {
  case targetState.AUTO:
    return OpMode.AUTO;
  case targetState.HEAT:
    return OpMode.HEAT;
  case targetState.COOL:
    return OpMode.COOL;
  default:
    return currentOpMode;
  }
}

export function targetHeaterCoolerSetupForConfig(
  acMode: string,
  targetState: AirConditionerTargetHeaterCoolerStateValues,
): AirConditionerTargetHeaterCoolerSetup | null {
  if (acMode === 'BOTH') {
    return {
      validValues: [
        targetState.AUTO,
        targetState.COOL,
        targetState.HEAT,
      ],
      initialValue: targetState.COOL,
    };
  }

  if (acMode === 'COOLING') {
    return {
      validValues: [
        targetState.COOL,
      ],
      initialValue: targetState.COOL,
    };
  }

  if (acMode === 'HEATING') {
    return {
      validValues: [
        targetState.HEAT,
      ],
      initialValue: targetState.HEAT,
    };
  }

  return null;
}

export function temperatureRangePropsFromRange(
  range: RangeValue | null | undefined,
  convertTemperature: (temperature: number) => number,
): AirConditionerTemperatureRangeProps | null {
  if (!range) {
    return null;
  }

  return {
    minValue: convertTemperature(range.min),
    maxValue: convertTemperature(range.max),
    minStep: range.step || 0.01,
  };
}

export function fanRotationSpeedProps(): AirConditionerFanRotationSpeedProps {
  return {
    minValue: 0,
    maxValue: HOMEKIT_FAN_SPEED_MAX,
    minStep: 1,
  };
}

export function heaterCoolerCharacteristicUpdateFromState(
  state: Pick<AirConditionerState, 'isPowerOn' | 'opMode' | 'currentTemperature' | 'targetTemperature'>,
  currentState: AirConditionerCurrentHeaterCoolerStateValues,
  targetState: AirConditionerTargetHeaterCoolerStateValues,
): AirConditionerHeaterCoolerCharacteristicUpdate | null {
  if (!state.isPowerOn) {
    return {
      currentState: currentState.INACTIVE,
    };
  }

  if (state.opMode === OpMode.COOL) {
    return {
      currentState: currentState.COOLING,
      targetState: targetState.COOL,
    };
  }

  if (state.opMode === OpMode.HEAT) {
    return {
      currentState: currentState.HEATING,
      targetState: targetState.HEAT,
    };
  }

  if ([OpMode.AUTO, -1].includes(state.opMode)) {
    if (state.currentTemperature < state.targetTemperature) {
      return {
        currentState: currentState.HEATING,
        targetState: targetState.HEAT,
      };
    }

    return {
      currentState: currentState.COOLING,
      targetState: targetState.COOL,
    };
  }

  return null;
}

export function windStrengthFromTargetFanState(
  value: CharacteristicValue,
  targetFanState: AirConditionerTargetFanStateValues,
): number {
  const vNum = normalizeNumber(value);
  const isAuto = (vNum !== null) ? (vNum === targetFanState.AUTO) : normalizeBoolean(value);
  return isAuto ? FAN_SPEED_AUTO : FanSpeed.HIGH;
}

export function fanCharacteristicUpdateFromState(
  state: Pick<AirConditionerState, 'windStrength' | 'isSwingOn'>,
  swingMode: AirConditionerSwingModeValues,
): AirConditionerFanCharacteristicUpdate {
  return {
    rotationSpeed: state.windStrength,
    swingMode: state.isSwingOn ? swingMode.SWING_ENABLED : swingMode.SWING_DISABLED,
  };
}

export function fanV2CharacteristicUpdateFromState(
  state: Pick<AirConditionerState, 'isPowerOn' | 'isSwingOn' | 'windStrength' | 'isWindStrengthAuto'>,
  active: AirConditionerActiveValues,
  targetFanState: Required<AirConditionerTargetFanStateValues>,
  swingMode: AirConditionerSwingModeValues,
): AirConditionerFanV2CharacteristicUpdate {
  const update: AirConditionerFanV2CharacteristicUpdate = {
    active: state.isPowerOn ? active.ACTIVE : active.INACTIVE,
    targetFanState: state.isWindStrengthAuto ? targetFanState.AUTO : targetFanState.MANUAL,
    swingMode: state.isSwingOn ? swingMode.SWING_ENABLED : swingMode.SWING_DISABLED,
  };

  if (!state.isWindStrengthAuto) {
    update.rotationSpeed = state.windStrength;
  }

  return update;
}

export function isSwingModeEnabled(swingMode: string): boolean {
  return swingMode !== 'NONE';
}

export function airQualityCharacteristicUpdateFromState(
  state: Pick<AirConditionerState, 'airQuality'>,
  enabled = true,
): AirConditionerAirQualityCharacteristicUpdate | null {
  if (!enabled || !state.airQuality || !state.airQuality.isOn) {
    return null;
  }

  const update: AirConditionerAirQualityCharacteristicUpdate = {
    airQuality: state.airQuality.overall,
  };

  if (state.airQuality.PM2) {
    update.PM2 = state.airQuality.PM2;
  }

  if (state.airQuality.PM10) {
    update.PM10 = state.airQuality.PM10;
  }

  return update;
}

export function temperatureSensorCharacteristicUpdateFromState(
  state: Pick<AirConditionerState, 'currentTemperature' | 'isPowerOn'>,
  enabled = true,
): AirConditionerSensorCharacteristicUpdate | null {
  if (!enabled) {
    return null;
  }

  return {
    value: state.currentTemperature,
    statusActive: state.isPowerOn,
  };
}

export function humiditySensorCharacteristicUpdateFromState(
  state: Pick<AirConditionerState, 'currentRelativeHumidity' | 'isPowerOn'>,
  enabled = true,
): AirConditionerSensorCharacteristicUpdate | null {
  if (!enabled) {
    return null;
  }

  return {
    value: state.currentRelativeHumidity,
    statusActive: state.isPowerOn,
  };
}

export function thresholdTemperatureUpdateFromState(
  targetTemperature: number,
  currentStateValue: CharacteristicValue | null | undefined,
  currentState: AirConditionerCurrentHeaterCoolerStateValues,
): AirConditionerThresholdTemperatureUpdate | null {
  if (currentStateValue === currentState.HEATING) {
    return {
      heatingThresholdTemperature: targetTemperature,
    };
  }

  if (currentStateValue === currentState.COOLING) {
    return {
      coolingThresholdTemperature: targetTemperature,
    };
  }

  return null;
}

export function windStrengthFromRotationSpeed(value: CharacteristicValue): number | null {
  const vNum = normalizeNumber(value);
  if (vNum === null) {
    return null;
  }

  const speedPercent = Math.max(0, Math.min(HOMEKIT_FAN_SPEED_MAX, vNum));
  return Math.round(LG_FAN_SPEED_MIN + (speedPercent / HOMEKIT_FAN_SPEED_MAX) * (LG_FAN_SPEED_MAX - LG_FAN_SPEED_MIN));
}

export function swingCommandsForMode(value: CharacteristicValue, swingMode: string): AirConditionerSwingCommand[] {
  if (!isSwingModeEnabled(swingMode)) {
    return [];
  }

  const swingValue = value ? '100' : '0';

  if (swingMode === 'BOTH') {
    return [{
      payload: {
        dataKey: null,
        dataValue: null,
        dataSetList: {
          'airState.wDir.vStep': swingValue,
          'airState.wDir.hStep': swingValue,
        },
        dataGetList: null,
      },
      command: 'Set',
      ctrlKey: 'favoriteCtrl',
      snapshotUpdates: {
        'airState.wDir.vStep': swingValue,
        'airState.wDir.hStep': swingValue,
      },
    }];
  }

  if (swingMode === 'VERTICAL') {
    return [{
      payload: {
        dataKey: 'airState.wDir.vStep',
        dataValue: swingValue,
      },
      snapshotUpdates: {
        'airState.wDir.vStep': swingValue,
      },
    }];
  }

  if (swingMode === 'HORIZONTAL') {
    return [{
      payload: {
        dataKey: 'airState.wDir.hStep',
        dataValue: swingValue,
      },
      snapshotUpdates: {
        'airState.wDir.hStep': swingValue,
      },
    }];
  }

  return [];
}

export function featureToggleValue(
  snapshot: Record<string, unknown> | undefined,
  snapshotKey: string,
  enabled = true,
): boolean | undefined {
  if (!enabled) {
    return undefined;
  }

  return Boolean(snapshot?.[snapshotKey]);
}

export function modelFeatureToggleValue(
  snapshot: Record<string, unknown> | undefined,
  snapshotKey: string,
  model: string,
  enabledModels: readonly string[],
  enabled = true,
): boolean | undefined {
  if (!enabled || !enabledModels.includes(model)) {
    return undefined;
  }

  return featureToggleValue(snapshot, snapshotKey);
}

export function coolModeFeatureCommandFromState(
  state: Pick<AirConditionerState, 'isPowerOn' | 'opMode'>,
  value: CharacteristicValue,
  dataKey: string,
): AirConditionerFeatureCommand | null {
  if (!(state.isPowerOn && state.opMode === OpMode.COOL)) {
    return null;
  }

  const dataValue = normalizeBoolean(value) ? 1 : 0;
  return {
    payload: {
      dataKey,
      dataValue,
    },
    snapshotUpdates: {
      [dataKey]: dataValue,
    },
  };
}

/**
 * Apple Home labels a Switch service with the accessory name unless ConfiguredName is set.
 * Set it only when absent so names the user chose in the Home app survive restarts.
 */
function setConfiguredNameOnce(service: Service, Characteristic: typeof import('homebridge').Characteristic, name: string) {
  if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
    service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    service.setCharacteristic(Characteristic.ConfiguredName, name);
  }
}

const LOW_HEATING_STEP_DELAY_MS = 3000;

export type LowHeatingStep = {
  label: string;
  payload: AirConditionerCommandPayload;
  command?: 'Set' | 'Operation';
  ctrlKey?: string;
  snapshotUpdates: Record<string, number>;
};

/**
 * LH only takes effect while the unit is on and in HEAT mode, so turning it on first
 * powers the unit on and selects HEAT when needed. Turning it off is a single command.
 */
export function lowHeatingCommandsFromState(
  state: Pick<AirConditionerState, 'isPowerOn' | 'opMode'>,
  value: CharacteristicValue,
): LowHeatingStep[] {
  const dataValue = normalizeBoolean(value) ? 1 : 0;
  const steps: LowHeatingStep[] = [];

  if (dataValue && !state.isPowerOn) {
    steps.push({
      label: 'power on',
      payload: { dataKey: 'airState.operation', dataValue: 1 },
      command: 'Operation',
      snapshotUpdates: { 'airState.operation': 1 },
    });
  }
  if (dataValue && state.opMode !== OpMode.HEAT) {
    steps.push({
      label: 'heat mode',
      payload: { dataKey: 'airState.opMode', dataValue: OpMode.HEAT },
      snapshotUpdates: { 'airState.opMode': OpMode.HEAT },
    });
  }
  steps.push({
    label: 'LH mode',
    payload: { dataKey: null, dataValue: null, dataSetList: { 'airState.wMode.lowHeating': dataValue } },
    command: 'Set',
    ctrlKey: 'wModeCtrl',
    snapshotUpdates: { 'airState.wMode.lowHeating': dataValue },
  });
  return steps;
}

export function temperatureKeepAliveCommandForDevice(
  device: Pick<Device, 'id' | 'online'>,
): AirConditionerKeepAliveCommand | null {
  if (!isDeviceOnlineForHomeKit(device)) {
    return null;
  }

  return {
    deviceId: device.id,
    payload: {
      dataKey: 'airState.mon.timeout',
      dataValue: '70',
    },
    command: 'Set',
    ctrlKey: 'allEventEnable',
    ctrlPath: 'control',
  };
}


/**
 * Represents an LG ThinQ Air Conditioner device.
 * This class extends the `baseDevice` class and provides functionality to control and monitor
 * various features of an air conditioner, such as temperature, fan speed, swing mode, and more.
 */
export default class AirConditioner extends BaseDevice {
  protected service: Service;
  protected serviceAirQuality: Service | undefined;
  protected serviceSensor: Service | undefined;
  protected serviceHumiditySensor: Service | undefined;
  protected serviceLight: Service | undefined;
  protected serviceFanV2: Service | undefined;

  // more feature
  protected serviceJetMode: Service | undefined; // jet mode
  protected serviceLowHeating: Service | undefined; // LH (low heating) mode
  protected serviceQuietMode: Service | undefined;
  protected serviceEnergySaveMode: Service | undefined;
  protected serviceAirClean: Service | undefined;
  protected jetModeModels = ['RAC_056905'];
  protected quietModeModels = ['WINF_056905'];
  protected energySaveModeModels = ['WINF_056905', 'RAC_056905'];
  protected airCleanModels = ['RAC_056905'];
  protected currentTargetState = 2; // default target: COOL

  private temperatureKeepAliveInterval: ReturnType<typeof setInterval> | undefined;
  private temperatureKeepAliveFailureCount = 0;

  protected serviceLabelButtons: Service | undefined;

  constructor(
    public readonly platform: LGThinQHomebridgePlatform,
    public readonly accessory: PlatformAccessory<AccessoryContext>,
    logger: Logger,
  ) {
    super(platform, accessory, logger);

    const device: Device = this.accessory.context.device;

    const {
      Service: {
        HeaterCooler,
      },
    } = this.platform;
    this.service = this.accessory.getService(HeaterCooler) || this.accessory.addService(HeaterCooler, device.name);

    this.createHeaterCoolerService();
    this.service.addOptionalCharacteristic(this.platform.customCharacteristics.TotalConsumption);

    if (this.config.ac_air_quality as boolean && this.Status.airQuality) {
      this.createAirQualityService();
    } else if (this.serviceAirQuality) {
      accessory.removeService(this.serviceAirQuality);
    }

    this.setupTemperatureSensorService(accessory);
    this.setupHumiditySensorService(accessory);
    this.setupLedControlService(accessory);
    this.setupFanControlService(accessory);
    this.setupFeatureSwitchServices(device, accessory);

    this.setupButton(device);

    this.startTemperatureKeepAlive(device);
  }

  private configureSwingModeCharacteristic(service: Service | undefined) {
    if (!service) {
      return;
    }

    const { SwingMode } = this.platform.Characteristic;

    if (!isSwingModeEnabled(this.config.ac_swing_mode)) {
      if (service.testCharacteristic(SwingMode)) {
        service.removeCharacteristic(service.getCharacteristic(SwingMode));
      }
      return;
    }

    service.getCharacteristic(SwingMode)
      .onGet(this.onlineGet(() => this.Status.isSwingOn ? SwingMode.SWING_ENABLED : SwingMode.SWING_DISABLED))
      .onSet(this.setSwingMode.bind(this))
      .updateValue(this.Status.isSwingOn ? SwingMode.SWING_ENABLED : SwingMode.SWING_DISABLED);
  }

  private startTemperatureKeepAlive(device: Device) {
    this.stopTemperatureKeepAlive();
    this.temperatureKeepAliveInterval = setInterval(() => {
      const keepAliveCommand = temperatureKeepAliveCommandForDevice(device);
      if (!keepAliveCommand) {
        return;
      }

      this.platform.ThinQ?.deviceControl(
        keepAliveCommand.deviceId,
        keepAliveCommand.payload,
        keepAliveCommand.command,
        keepAliveCommand.ctrlKey,
        keepAliveCommand.ctrlPath,
      ).then(success => {
        if (success) {
          this.temperatureKeepAliveFailureCount = 0;
          return;
        }
        this.handleTemperatureKeepAliveFailure(device);
      }).catch(error => {
        this.handleTemperatureKeepAliveFailure(device, error);
      });
    }, AIR_CONDITIONER_TEMPERATURE_KEEP_ALIVE_INTERVAL_MS);

    this.platform.api.on('shutdown', () => {
      this.stopTemperatureKeepAlive();
    });
  }

  private stopTemperatureKeepAlive() {
    if (this.temperatureKeepAliveInterval) {
      clearInterval(this.temperatureKeepAliveInterval);
      this.temperatureKeepAliveInterval = undefined;
    }
  }

  private handleTemperatureKeepAliveFailure(device: Device, error?: unknown) {
    this.temperatureKeepAliveFailureCount += 1;
    if (this.temperatureKeepAliveFailureCount >= AIR_CONDITIONER_TEMPERATURE_KEEP_ALIVE_MAX_FAILURES) {
      const message = `[${device.name}] AC temperature keep-alive command failed `
        + `${this.temperatureKeepAliveFailureCount} consecutive times; disabling keep-alive for this device.`;
      this.logger.debug(
        message,
        error,
      );
      this.stopTemperatureKeepAlive();
      return;
    }

    this.logger.debug(
      `[${device.name}] AC temperature keep-alive command failed; will retry.`,
      error,
    );
  }

  private setupTemperatureSensorService(accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        TemperatureSensor,
      },
      Characteristic,
    } = this.platform;

    this.serviceSensor = accessory.getService(TemperatureSensor);
    if (this.config.ac_temperature_sensor as boolean) {
      this.serviceSensor = this.serviceSensor || accessory.addService(TemperatureSensor);
      this.serviceSensor.updateCharacteristic(Characteristic.StatusActive, false);
      this.serviceSensor.addLinkedService(this.service);
    } else if (this.serviceSensor) {
      accessory.removeService(this.serviceSensor);
      this.serviceSensor = undefined;
    }
  }

  private setupHumiditySensorService(accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        HumiditySensor,
      },
      Characteristic,
    } = this.platform;

    this.serviceHumiditySensor = accessory.getService(HumiditySensor);
    if (this.config.ac_humidity_sensor as boolean) {
      this.serviceHumiditySensor = this.serviceHumiditySensor || accessory.addService(HumiditySensor);
      this.serviceHumiditySensor.updateCharacteristic(Characteristic.StatusActive, false);
      this.serviceHumiditySensor.addLinkedService(this.service);
    } else if (this.serviceHumiditySensor) {
      accessory.removeService(this.serviceHumiditySensor);
      this.serviceHumiditySensor = undefined;
    }
  }

  private setupLedControlService(accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        Lightbulb,
      },
      Characteristic,
    } = this.platform;

    this.serviceLight = accessory.getService(Lightbulb);
    if (this.config.ac_led_control as boolean) {
      this.serviceLight = this.serviceLight || accessory.addService(Lightbulb);
      this.serviceLight.getCharacteristic(Characteristic.On)
        .onSet(this.setLight.bind(this))
        .updateValue(false); // off as default
      this.serviceLight.addLinkedService(this.service);
    } else if (this.serviceLight) {
      accessory.removeService(this.serviceLight);
      this.serviceLight = undefined;
    }
  }

  private setupFanControlService(accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        Fanv2,
      },
    } = this.platform;

    this.serviceFanV2 = accessory.getService(Fanv2);
    if (this.config.ac_fan_control as boolean) {
      this.createFanService();
    } else if (this.serviceFanV2) {
      accessory.removeService(this.serviceFanV2);
      this.serviceFanV2 = undefined;
    }
  }

  private setupFeatureSwitchServices(device: Device, accessory: PlatformAccessory<AccessoryContext>) {
    this.setupJetModeService(device, accessory);
    this.setupLowHeatingService(device, accessory);
    this.setupQuietModeService(device, accessory);
    this.setupEnergySaveService(device, accessory);
    this.setupAirCleanService(device, accessory);
  }

  private setupJetModeService(device: Device, accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        Switch,
      },
      Characteristic,
    } = this.platform;

    this.serviceJetMode = accessory.getService('Jet Mode');
    if (this.config.ac_jet_control as boolean && this.isJetModeEnabled(device.model)) {
      this.serviceJetMode = this.serviceJetMode || accessory.addService(Switch, 'Jet Mode', 'Jet Mode');
      setConfiguredNameOnce(this.serviceJetMode, Characteristic, device.name + ' Jet Mode');
      this.serviceJetMode.getCharacteristic(Characteristic.On)
        .onSet(this.setJetModeActive.bind(this));
    } else if (this.serviceJetMode) {
      accessory.removeService(this.serviceJetMode);
      this.serviceJetMode = undefined;
    }
  }

  private setupLowHeatingService(device: Device, accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        Switch,
      },
      Characteristic,
    } = this.platform;

    this.serviceLowHeating = accessory.getService('LH Mode');
    if (this.config.ac_lh_mode as boolean) {
      this.serviceLowHeating = this.serviceLowHeating || accessory.addService(Switch, 'LH Mode', 'LH Mode');
      setConfiguredNameOnce(this.serviceLowHeating, Characteristic, device.name + ' LH Mode');
      this.serviceLowHeating.getCharacteristic(Characteristic.On)
        .onSet(this.setLowHeatingActive.bind(this));
    } else if (this.serviceLowHeating) {
      accessory.removeService(this.serviceLowHeating);
      this.serviceLowHeating = undefined;
    }
  }

  private setupQuietModeService(device: Device, accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        Switch,
      },
      Characteristic,
    } = this.platform;

    this.serviceQuietMode = accessory.getService('Quiet mode');
    if (this.quietModeModels.includes(device.model)) {
      this.serviceQuietMode = this.serviceQuietMode || accessory.addService(Switch, 'Quiet mode', 'Quiet mode');
      this.serviceQuietMode.updateCharacteristic(Characteristic.Name, 'Quiet mode');
      setConfiguredNameOnce(this.serviceQuietMode, Characteristic, 'Quiet mode');
      this.serviceQuietMode.getCharacteristic(Characteristic.On)
        .onSet(this.setQuietModeActive.bind(this));
    } else if (this.serviceQuietMode) {
      accessory.removeService(this.serviceQuietMode);
      this.serviceQuietMode = undefined;
    }
  }

  private setupEnergySaveService(device: Device, accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        Switch,
      },
      Characteristic,
    } = this.platform;

    this.serviceEnergySaveMode = accessory.getService('Energy save');
    if (this.energySaveModeModels.includes(device.model) && this.config.ac_energy_save as boolean) {
      this.serviceEnergySaveMode = this.serviceEnergySaveMode || accessory.addService(Switch, 'Energy save', 'Energy save');
      setConfiguredNameOnce(this.serviceEnergySaveMode, Characteristic, device.name + ' Energy save');
      this.serviceEnergySaveMode.getCharacteristic(Characteristic.On)
        .onSet(this.setEnergySaveActive.bind(this));
    } else if (this.serviceEnergySaveMode) {
      accessory.removeService(this.serviceEnergySaveMode);
      this.serviceEnergySaveMode = undefined;
    }
  }

  private setupAirCleanService(device: Device, accessory: PlatformAccessory<AccessoryContext>) {
    const {
      Service: {
        Switch,
      },
      Characteristic,
    } = this.platform;

    this.serviceAirClean = accessory.getService('Air Purify');
    if (this.airCleanModels.includes(device.model) && this.config.ac_air_clean as boolean) {
      this.serviceAirClean = this.serviceAirClean || accessory.addService(Switch, 'Air Purify', 'Air Purify');
      setConfiguredNameOnce(this.serviceAirClean, Characteristic, device.name + ' Air Purify');
      this.serviceAirClean.getCharacteristic(Characteristic.On)
        .onSet(this.setAirCleanActive.bind(this));
    } else if (this.serviceAirClean) {
      accessory.removeService(this.serviceAirClean);
      this.serviceAirClean = undefined;
    }
  }

  protected createFanService() {
    const {
      Service: {
        Fanv2,
      },
      Characteristic,
    } = this.platform;

    const device: Device = this.accessory.context.device;

    // fan controller
    this.serviceFanV2 = this.accessory.getService(Fanv2) || this.accessory.addService(Fanv2);
    this.serviceFanV2.addLinkedService(this.service);

    this.serviceFanV2.getCharacteristic(Characteristic.Active)
      .onGet(this.onlineGet(() => this.Status.isPowerOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE))
      .onSet((value: CharacteristicValue) => {
        const isOn = value as boolean;
        if ((this.Status.isPowerOn && isOn) || (!this.Status.isPowerOn && !isOn)) {
          return;
        }

        // do not allow change status via home app, revert to prev status in 0.1s
        setTimeout(() => {

          this.serviceFanV2?.updateCharacteristic(Characteristic.Active, this.Status.isPowerOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE);
          this.serviceFanV2?.updateCharacteristic(Characteristic.RotationSpeed, this.Status.windStrength);
        }, 100);
      })
      .updateValue(Characteristic.Active.INACTIVE);

    this.serviceFanV2.addOptionalCharacteristic(Characteristic.ConfiguredName);
    this.serviceFanV2.setCharacteristic(Characteristic.ConfiguredName, device.name + ' Fan');
    this.serviceFanV2.getCharacteristic(Characteristic.CurrentFanState)
      .onGet(this.onlineGet(() => this.Status.isPowerOn ? Characteristic.CurrentFanState.BLOWING_AIR : Characteristic.CurrentFanState.INACTIVE))
      .setProps({
        validValues: [Characteristic.CurrentFanState.INACTIVE, Characteristic.CurrentFanState.BLOWING_AIR],
      })
      .updateValue(Characteristic.CurrentFanState.INACTIVE);
    this.serviceFanV2.getCharacteristic(Characteristic.TargetFanState)
      .onSet(this.setFanState.bind(this));
    this.serviceFanV2.getCharacteristic(Characteristic.RotationSpeed)
      .setProps(fanRotationSpeedProps())
      .onSet(this.setFanSpeed.bind(this));
    this.configureSwingModeCharacteristic(this.serviceFanV2);
  }

  protected createAirQualityService() {
    const {
      Service: {
        AirQualitySensor,
      },
    } = this.platform;

    this.serviceAirQuality = this.accessory.getService(AirQualitySensor) || this.accessory.addService(AirQualitySensor);
  }

  protected createHeaterCoolerService() {
    const device: Device = this.accessory.context.device;
    const { Characteristic } = this.platform;
    this.service.setCharacteristic(Characteristic.Name, device.name);
    this.service.getCharacteristic(Characteristic.Active)
      .onGet(this.onlineGet(() => this.Status.isPowerOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE))
      .onSet(this.setActive.bind(this));
    this.service.getCharacteristic(Characteristic.CurrentHeaterCoolerState)
      .onGet(this.onlineGet(() => {
        const update = heaterCoolerCharacteristicUpdateFromState(
          this.Status,
          Characteristic.CurrentHeaterCoolerState,
          Characteristic.TargetHeaterCoolerState,
        );
        return update?.currentState ?? Characteristic.CurrentHeaterCoolerState.INACTIVE;
      }));

    const targetSetup = targetHeaterCoolerSetupForConfig(this.config.ac_mode, Characteristic.TargetHeaterCoolerState);
    if (targetSetup) {
      this.service.getCharacteristic(Characteristic.TargetHeaterCoolerState)
        .setProps({
          validValues: targetSetup.validValues,
        })
        .updateValue(targetSetup.initialValue);
    }

    this.service.getCharacteristic(Characteristic.TargetHeaterCoolerState)
      .onGet(this.onlineGet(() => this.currentTargetState))
      .onSet(this.setTargetState.bind(this));

    const status = this.Status;
    if (status.currentTemperature) {
      this.service.updateCharacteristic(Characteristic.CurrentTemperature, status.currentTemperature);
    }

    this.service.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(this.onlineGet(() => this.Status.currentTemperature));


    const convertTemperature = status.convertTemperatureCelsiusFromLGToHomekit.bind(status);
    const heatingTemperatureProps = temperatureRangePropsFromRange(
      status.getTemperatureRange(status.getTemperatureRangeForHeating()),
      convertTemperature,
    );

    if (heatingTemperatureProps) {
      this.service.getCharacteristic(Characteristic.HeatingThresholdTemperature)
        .setProps(heatingTemperatureProps);
    }

    const coolingTemperatureProps = temperatureRangePropsFromRange(
      status.getTemperatureRange(status.getTemperatureRangeForCooling()),
      convertTemperature,
    );

    if (coolingTemperatureProps) {
      this.service.getCharacteristic(Characteristic.CoolingThresholdTemperature)
        .setProps(coolingTemperatureProps);
    }

    this.service.getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .onGet(this.onlineGet(() => this.Status.targetTemperature))
      .onSet(this.setTargetTemperature.bind(this));
    this.service.getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .onGet(this.onlineGet(() => this.Status.targetTemperature))
      .onSet(this.setTargetTemperature.bind(this));

    if (!this.config.ac_fan_control) {
      this.service.getCharacteristic(Characteristic.RotationSpeed)
        .setProps(fanRotationSpeedProps())
        .onGet(this.onlineGet(() => this.Status.windStrength))
        .onSet(this.setFanSpeed.bind(this));
    }
    this.configureSwingModeCharacteristic(this.service);
  }


  public get config(): Config {
    return {
      ac_swing_mode: 'BOTH',
      ac_air_quality: false,
      ac_mode: 'BOTH',
      ac_temperature_sensor: false,
      ac_humidity_sensor: false,
      ac_led_control: false,
      ac_fan_control: false,
      ac_jet_control: false,
      ac_lh_mode: false,
      ac_temperature_unit: 'C',
      ac_buttons: [],
      ac_air_clean: true,
      ac_energy_save: true,
      ...super.config,
    };
  }

  public get Status() {
    return new ACStatus(this.accessory.context.device.snapshot, this.accessory.context.device, this.config, this.logger);
  }

  private async setCoolModeFeatureActive(
    value: CharacteristicValue,
    featureName: string,
    errorMessage: string,
    dataKey: string,
    updateAccessoryCharacteristic: () => void,
  ) {
    this.requireDeviceOnline();
    const status = this.Status;
    const command = coolModeFeatureCommandFromState(status, value, dataKey);
    if (!command) {
      this.logger.debug(`${featureName} mode is not supported in the current state. Power: ${status.isPowerOn}, Mode: ${status.opMode}`);
      return;
    }

    const device: Device = this.accessory.context.device;
    try {
      await this.platform.ThinQ?.deviceControl(device.id, command.payload);
      for (const [key, snapshotValue] of Object.entries(command.snapshotUpdates)) {
        this.accessory.context.device.data.snapshot[key] = snapshotValue;
      }
      updateAccessoryCharacteristic();
    } catch (error) {
      this.logger.error(errorMessage, error);
    }
  }

  /**
   * Sets the energy-saving mode for the air conditioner.
   *
   * @param value - A boolean indicating whether to enable or disable energy-saving mode.
   */
  async setEnergySaveActive(value: CharacteristicValue) {
    await this.setCoolModeFeatureActive(
      value,
      'Energy save',
      'Error setting energy save mode:',
      'airState.powerSave.basic',
      this.updateAccessoryenergySaveModeModelsCharacteristic.bind(this),
    );
  }

  /**
   * Sets the air purification mode for the air conditioner.
   *
   * @param value - A boolean indicating whether to enable or disable air purification mode.
   */
  async setAirCleanActive(value: CharacteristicValue) {
    await this.setCoolModeFeatureActive(
      value,
      'Air clean',
      'Error setting air clean mode:',
      'airState.wMode.airClean',
      this.updateAccessoryairCleanModelsCharacteristic.bind(this),
    );
  }

  /**
   * Sets the quiet mode for the air conditioner.
   *
   * @param value - A boolean indicating whether to enable or disable quiet mode.
   */
  async setQuietModeActive(value: CharacteristicValue) {
    await this.setCoolModeFeatureActive(
      value,
      'Quiet',
      'Error setting quiet mode:',
      'airState.miscFuncState.silentAWHP',
      this.updateAccessoryquietModeModelsCharacteristic.bind(this),
    );
  }

  /**
   * Sets the jet mode active state for the air conditioner device.
   *
   * @param value - The desired state of jet mode, where `true` activates jet mode and `false` deactivates it.
   * @returns The resulting state of jet mode after the operation.
   *
   * @remarks
   * - Jet mode can only be activated if the device is powered on and the operation mode (`opMode`) is set to 0.
   * - If the operation fails, an error is logged, and the method returns the opposite state of the requested value.
   * - If jet mode is not supported in the current state, the method logs a debug message and returns `INACTIVE`.
   *
   * @throws Logs an error if there is an issue with the device control operation.
   */
  async setJetModeActive(value: CharacteristicValue) {
    await this.setCoolModeFeatureActive(
      value,
      'Jet',
      'Error setting jet mode:',
      'airState.wMode.jet',
      this.updateAccessoryJetModeCharacteristic.bind(this),
    );
  }

  /**
   * Sets LH (low heating) mode.
   *
   * LG only honours `airState.wMode.lowHeating` through `wModeCtrl` with a `dataSetList`
   * (the single dataKey/dataValue form is accepted but ignored), and only while the unit is
   * on and in HEAT mode. Turning LH on therefore powers the unit on and selects HEAT first.
   * The commands run in the background so the HAP handler is not blocked.
   */
  async setLowHeatingActive(value: CharacteristicValue) {
    this.requireDeviceOnline();
    const device: Device = this.accessory.context.device;
    const steps = lowHeatingCommandsFromState(this.Status, value);

    for (const step of steps) {
      for (const [key, snapshotValue] of Object.entries(step.snapshotUpdates)) {
        device.data.snapshot[key] = snapshotValue;
      }
    }
    this.updateAccessoryCharacteristic(device);

    void (async () => {
      for (const [index, step] of steps.entries()) {
        if (index > 0) {
          await new Promise((resolve) => setTimeout(resolve, LOW_HEATING_STEP_DELAY_MS));
        }
        const accepted = await this.platform.ThinQ?.deviceControl(
          device.id, step.payload, step.command ?? 'Set', step.ctrlKey ?? 'basicCtrl');
        if (!accepted) {
          this.logger.warn(`LH Mode: ${step.label} was not accepted`);
          return;
        }
      }
    })().catch((error) => this.logger.error('Error setting LH mode:', error));
  }

  /**
   * Sets the fan state of the air conditioner to either AUTO or MANUAL mode.
   *
   * @param value - The desired fan state, represented as a `CharacteristicValue`.
   *                It can be either `TargetFanState.AUTO` or `TargetFanState.MANUAL`.
   * @returns The updated fan state, which will match the input value if the operation succeeds,
   *          or the opposite state if the operation fails or the power is off.
   *
   * @remarks
   * - If the air conditioner is powered off, the method logs a debug message and returns
   *   the opposite of the requested fan state.
   * - If the air conditioner is powered on, it attempts to update the fan state via the
   *   ThinQ API. On success, the fan state is updated in the device's context. On failure,
   *   an error is logged, and the opposite fan state is returned.
   * - The AUTO mode corresponds to a wind strength value of 8, while MANUAL mode corresponds
   *   to a high fan speed.
   *
   * @throws This method does not throw errors directly but logs them if the ThinQ API call fails.
   */
  async setFanState(value: CharacteristicValue) {
    this.requireDeviceOnline();
    const status = this.Status;
    if (!status.isPowerOn) {
      this.logger.debug('Power is off, cannot set fan state');
      return;
    }
    const device: Device = this.accessory.context.device;
    const { TargetFanState } = this.platform.Characteristic;
    try {
      const windStrength = windStrengthFromTargetFanState(value, TargetFanState);
      await this.platform.ThinQ?.deviceControl(device.id, {
        dataKey: 'airState.windStrength',
        dataValue: windStrength,
      });
      this.accessory.context.device.data.snapshot['airState.windStrength'] = windStrength;
      this.updateAccessoryFanStateCharacteristics();
      this.updateAccessoryFanV2Characteristic();
    } catch (error) {
      this.logger.error('Error setting fan state:', error);
    }
  }


  /**
   * Updates the accessory characteristics based on the current device state.
   *
   * @param device - The device object containing the current state.
   */
  public updateAccessoryCharacteristic(device: Device) {
    super.updateAccessoryCharacteristic(device);
    this.updateAccessoryActiveCharacteristic();
    this.updateAccessoryCurrentTemperatureCharacteristic();
    this.updateAccessoryStateCharacteristics();
    this.updateAccessoryTemperatureCharacteristics();
    this.updateAccessoryFanStateCharacteristics();
    this.updateAccessoryTotalConsumptionCharacteristic();
    this.updateAccessoryAirQualityCharacteristic();
    this.updateAccessoryTemperatureSensorCharacteristic();
    this.updateAccessoryHumiditySensorCharacteristic();
    this.updateAccessoryFanV2Characteristic();
    this.updateAccessoryLedControlCharacteristic();
    this.updateAccessoryJetModeCharacteristic();
    this.updateAccessoryLowHeatingCharacteristic();
    this.updateAccessoryquietModeModelsCharacteristic();
    this.updateAccessoryenergySaveModeModelsCharacteristic();
    this.updateAccessoryairCleanModelsCharacteristic();
  }

  /**
   * Updates the "Active" characteristic of the accessory's service to reflect the current power status.
   * 
   * This method checks the power status of the device (`isPowerOn`) and updates the "Active" characteristic
   * accordingly. If the device is powered on, the characteristic is set to `ACTIVE`, otherwise it is set to `INACTIVE`.
   */
  public updateAccessoryActiveCharacteristic() {
    this.service.updateCharacteristic(this.platform.Characteristic.Active,
      this.Status.isPowerOn ? this.platform.Characteristic.Active.ACTIVE : this.platform.Characteristic.Active.INACTIVE);
  }

  /**
   * Updates the `CurrentTemperature` characteristic of the accessory's service
   * with the current temperature value from the device's status.
   *
   * This method ensures that the Homebridge platform reflects the most recent
   * temperature reading from the air conditioner.
   */
  public updateAccessoryCurrentTemperatureCharacteristic() {
    this.service.updateCharacteristic(this.platform.Characteristic.CurrentTemperature, this.Status.currentTemperature);
  }

  /**
   * Updates the state characteristics of the accessory based on the current status of the air conditioner.
   * 
   * This method synchronizes the accessory's characteristics with the current operational state of the air conditioner,
   * including power status, operating mode, and temperature settings. It updates the `CurrentHeaterCoolerState` and 
   * `TargetHeaterCoolerState` characteristics accordingly.
   * 
   * Behavior:
   * - If the air conditioner is powered off, the state is set to `INACTIVE`.
   * - If the operating mode is `COOL`, the state is set to `COOLING` and the target state to `COOL`.
   * - If the operating mode is `HEAT`, the state is set to `HEATING` and the target state to `HEAT`.
   * - If the operating mode is `AUTO` or undefined (`-1`), the state is determined based on the current and target temperatures:
   *   - If the current temperature is below the target temperature, the state is set to `HEATING` and the target state to `HEAT`.
   *   - Otherwise, the state is set to `COOLING` and the target state to `COOL`.
   * - For other modes, no specific behavior is defined.
   * 
   * @remarks
   * This method assumes that the `Status` object contains the necessary properties (`isPowerOn`, `opMode`, `currentTemperature`, 
   * and `targetTemperature`) and that the `service` object provides the `updateCharacteristic` method.
   */
  public updateAccessoryStateCharacteristics() {
    const update = heaterCoolerCharacteristicUpdateFromState(
      this.Status,
      this.platform.Characteristic.CurrentHeaterCoolerState,
      this.platform.Characteristic.TargetHeaterCoolerState,
    );
    if (!update) {
      return;
    }

    this.service.updateCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState, update.currentState);
    if (update.targetState !== undefined) {
      this.service.updateCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState, update.targetState);
    }
  }

  /**
   * Updates the accessory's temperature characteristics based on the current state
   * of the heater or cooler. Depending on whether the device is in heating or cooling
   * mode, it updates the corresponding threshold temperature characteristic.
   *
   * - If the current state is `HEATING`, the `HeatingThresholdTemperature` characteristic
   *   is updated with the target temperature.
   * - If the current state is `COOLING`, the `CoolingThresholdTemperature` characteristic
   *   is updated with the target temperature, and a debug log is generated.
   *
   * @remarks
   * This method relies on the `Status.targetTemperature` property to determine the
   * target temperature and the `CurrentHeaterCoolerState` characteristic to determine
   * the current operating mode of the device.
   */
  public updateAccessoryTemperatureCharacteristics() {
    const update = thresholdTemperatureUpdateFromState(
      this.Status.targetTemperature,
      this.service.getCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState).value,
      this.platform.Characteristic.CurrentHeaterCoolerState,
    );
    if (!update) {
      return;
    }

    if (update.heatingThresholdTemperature !== undefined) {
      this.service.updateCharacteristic(this.platform.Characteristic.HeatingThresholdTemperature, update.heatingThresholdTemperature);
    }

    if (update.coolingThresholdTemperature !== undefined) {
      this.logger.debug('Setting cooling target temperature = ', update.coolingThresholdTemperature);
      this.service.updateCharacteristic(this.platform.Characteristic.CoolingThresholdTemperature, update.coolingThresholdTemperature);
    }
  }

  /**
   * Updates the fan state characteristics of the accessory.
   * 
   * This method updates the `RotationSpeed` and `SwingMode` characteristics
   * of the accessory's service based on the current status of the device.
   * 
   * - `RotationSpeed` is updated using the `windStrength` value from the device status.
   * - `SwingMode` is updated based on whether the swing mode is enabled or disabled.
   * 
   * @remarks
   * The `SwingMode` characteristic is set to `SWING_ENABLED` if the swing mode is on,
   * otherwise it is set to `SWING_DISABLED`.
   */
  public updateAccessoryFanStateCharacteristics() {
    const update = fanCharacteristicUpdateFromState(this.Status, this.platform.Characteristic.SwingMode);
    this.service.updateCharacteristic(this.platform.Characteristic.RotationSpeed, update.rotationSpeed);
    if (isSwingModeEnabled(this.config.ac_swing_mode)) {
      this.service.updateCharacteristic(this.platform.Characteristic.SwingMode, update.swingMode);
    }
  }

  /**
   * Updates the Total Consumption characteristic of the accessory with the current consumption value.
   * This method retrieves the current consumption from the device's status and updates the
   * corresponding custom characteristic in the Homebridge service.
   *
   * @remarks
   * Ensure that the `TotalConsumption` custom characteristic is properly defined in the platform
   * and that the `Status.currentConsumption` value is up-to-date before calling this method.
   */
  public updateAccessoryTotalConsumptionCharacteristic() {
    this.service.updateCharacteristic(this.platform.customCharacteristics.TotalConsumption, this.Status.currentConsumption);
  }

  /**
   * Updates the air quality characteristics of the accessory based on the current air quality status.
   * This method checks if the air quality feature is enabled and updates the corresponding characteristics
   * in the Homebridge service with the current air quality readings.
   *
   * @remarks
   * The method updates the `AirQuality`, `PM2_5Density`, and `PM10Density` characteristics if the air quality
   * data is available and the air quality feature is enabled.
   */
  public updateAccessoryAirQualityCharacteristic() {
    // air quality
    const update = airQualityCharacteristicUpdateFromState(this.Status, this.config.ac_air_quality);
    if (update && this.serviceAirQuality) {
      this.serviceAirQuality.updateCharacteristic(this.platform.Characteristic.AirQuality, update.airQuality);
      if (update.PM2 !== undefined) {
        this.serviceAirQuality.updateCharacteristic(this.platform.Characteristic.PM2_5Density, update.PM2);
      }

      if (update.PM10 !== undefined) {
        this.serviceAirQuality.updateCharacteristic(this.platform.Characteristic.PM10Density, update.PM10);
      }
    }
  }

  /**
   * Updates the temperature sensor characteristics of the accessory.
   * 
   * This method checks if the air conditioner temperature sensor is enabled in the configuration
   * and if the temperature sensor service (`serviceSensor`) is available. If both conditions are met,
   * it updates the following characteristics:
   * 
   * - `CurrentTemperature`: Reflects the current temperature reported by the air conditioner.
   * - `StatusActive`: Indicates whether the air conditioner is powered on.
   * 
   * @remarks
   * Ensure that the `config.ac_temperature_sensor` is properly set and that the `serviceSensor` is initialized
   * before calling this method to avoid runtime errors.
   */
  public updateAccessoryTemperatureSensorCharacteristic() {
    const update = temperatureSensorCharacteristicUpdateFromState(this.Status, this.config.ac_temperature_sensor);
    if (update && this.serviceSensor) {
      this.serviceSensor.updateCharacteristic(this.platform.Characteristic.CurrentTemperature, update.value);
      this.serviceSensor.updateCharacteristic(this.platform.Characteristic.StatusActive, update.statusActive);
    }
  }

  /**
   * Updates the characteristics of the humidity sensor accessory.
   * 
   * This method updates the `CurrentRelativeHumidity` and `StatusActive` characteristics
   * of the humidity sensor service if the humidity sensor is enabled in the configuration
   * (`ac_humidity_sensor`) and the `serviceHumiditySensor` is defined.
   * 
   * - `CurrentRelativeHumidity` is updated with the current relative humidity value from the device status.
   * - `StatusActive` is updated based on whether the air conditioner is powered on.
   */
  public updateAccessoryHumiditySensorCharacteristic() {
    // humidity sensor
    const update = humiditySensorCharacteristicUpdateFromState(this.Status, this.config.ac_humidity_sensor);
    if (update && this.serviceHumiditySensor) {
      this.serviceHumiditySensor.updateCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity, update.value);
      this.serviceHumiditySensor.updateCharacteristic(this.platform.Characteristic.StatusActive, update.statusActive);
    }
  }

  /**
   * Updates the characteristics of the Fan V2 service for the accessory.
   * 
   * This method synchronizes the accessory's Fan V2 service characteristics with the current
   * status of the air conditioner, including power state, swing mode, wind strength, and
   * whether the fan is in auto or manual mode.
   * 
   * The following characteristics are updated:
   * - `Active`: Indicates whether the fan is active or inactive based on the power state.
   * - `TargetFanState`: Sets the fan state to AUTO or MANUAL depending on the wind strength mode.
   * - `RotationSpeed`: Updates the fan's rotation speed if in manual mode.
   * - `SwingMode`: Indicates whether the swing mode is enabled or disabled.
   * 
   * This method only performs updates if the `ac_fan_control` configuration is enabled and
   * the `serviceFanV2` is defined.
   */
  public updateAccessoryFanV2Characteristic() {
    // handle fan service
    if (this.config.ac_fan_control && this.serviceFanV2) {
      const update = fanV2CharacteristicUpdateFromState(
        this.Status,
        this.platform.Characteristic.Active,
        this.platform.Characteristic.TargetFanState,
        this.platform.Characteristic.SwingMode,
      );
      this.serviceFanV2.updateCharacteristic(this.platform.Characteristic.Active, update.active);
      this.serviceFanV2.updateCharacteristic(this.platform.Characteristic.TargetFanState, update.targetFanState);
      if (update.rotationSpeed !== undefined) {
        this.serviceFanV2.updateCharacteristic(this.platform.Characteristic.RotationSpeed, update.rotationSpeed);
      }
      if (isSwingModeEnabled(this.config.ac_swing_mode)) {
        this.serviceFanV2.updateCharacteristic(this.platform.Characteristic.SwingMode, update.swingMode);
      }
    }
  }

  /**
   * Updates the LED control characteristic of the accessory.
   * 
   * This method checks the current status of the accessory's light and updates
   * the corresponding characteristic in the Homebridge service if the LED control
   * configuration is enabled and the serviceLight is defined.
   * 
   * @remarks
   * - The `isLightOn` status is retrieved from the accessory's current status.
   * - The `ac_led_control` configuration determines whether the LED control feature is enabled.
   * - The `serviceLight` represents the Homebridge service responsible for the light characteristic.
   */
  public updateAccessoryLedControlCharacteristic() {
    const value = this.config.ac_led_control ? this.Status.isLightOn : undefined;
    if (value !== undefined && this.serviceLight) {
      this.serviceLight.updateCharacteristic(this.platform.Characteristic.On, value);
    }
  }
  public updateAccessoryJetModeCharacteristic() {
    // more feature
    const device = this.accessory.context.device;
    const value = modelFeatureToggleValue(device.snapshot, 'airState.wMode.jet', device.model, this.jetModeModels);
    if (value !== undefined && this.serviceJetMode) {
      this.serviceJetMode.updateCharacteristic(this.platform.Characteristic.On, value);
    }
  }
  public updateAccessoryLowHeatingCharacteristic() {
    const value = featureToggleValue(
      this.accessory.context.device.snapshot, 'airState.wMode.lowHeating', this.config.ac_lh_mode);
    if (value !== undefined && this.serviceLowHeating) {
      this.serviceLowHeating.updateCharacteristic(this.platform.Characteristic.On, value);
    }
  }
  public updateAccessoryquietModeModelsCharacteristic() {
    const device = this.accessory.context.device;
    const value = modelFeatureToggleValue(device.snapshot, 'airState.miscFuncState.silentAWHP', device.model, this.quietModeModels);
    if (value !== undefined && this.serviceQuietMode) {
      this.serviceQuietMode.updateCharacteristic(this.platform.Characteristic.On, value);
    }
  }
  public updateAccessoryenergySaveModeModelsCharacteristic() {
    const device = this.accessory.context.device;
    const value = modelFeatureToggleValue(
      device.snapshot,
      'airState.powerSave.basic',
      device.model,
      this.energySaveModeModels,
      this.config.ac_energy_save,
    );
    if (value !== undefined) {
      this.serviceEnergySaveMode?.updateCharacteristic(this.platform.Characteristic.On, value);
    }
  }
  public updateAccessoryairCleanModelsCharacteristic() {
    const device = this.accessory.context.device;
    const value = modelFeatureToggleValue(
      device.snapshot,
      'airState.wMode.airClean',
      device.model,
      this.airCleanModels,
      this.config.ac_air_clean,
    );
    if (value !== undefined) {
      this.serviceAirClean?.updateCharacteristic(this.platform.Characteristic.On, value);
    }
  }

  async setLight(value: CharacteristicValue) {
    this.requireDeviceOnline();
    const status = this.Status;
    if (!status.isPowerOn) {
      this.logger.debug('Power is off, cannot set light state');
      return;
    }
    try {
      const device: Device = this.accessory.context.device;
      await this.platform.ThinQ?.deviceControl(device.id, {
        dataKey: 'airState.lightingState.displayControl',
        dataValue: value ? 1 : 0,
      });
      this.accessory.context.device.data.snapshot['airState.lightingState.displayControl'] = value ? 1 : 0;
      this.updateAccessoryLedControlCharacteristic();
    } catch (error) {
      this.logger.error('Error setting light state:', error);
    }

  }

  /**
   * Sets the target state of the air conditioner based on the provided HomeKit characteristic value.
   * Maps the HomeKit target states to the corresponding LG operation modes and updates the device state.
   *
   * @param value - The target state value from HomeKit, represented as a `CharacteristicValue`.
   *                Possible values include AUTO, HEAT, and COOL.
   * @returns The updated target state value if successful, or `null` if an error occurs.
   *
   * @throws Logs an error if the operation mode cannot be updated on the device.
   */
  async setTargetState(value: CharacteristicValue) {
    this.requireDeviceOnline();
    this.logger.debug('Set target AC mode = ', value);
    this.currentTargetState = value as number;
    const {
      Characteristic: {
        TargetHeaterCoolerState,
      },
    } = this.platform;

    const opMode = targetOpModeFromHomeKit(value, this.Status.opMode, TargetHeaterCoolerState);

    if (opMode === this.Status.opMode) {
      return;
    }
    try {
      await this.setOpMode(this.accessory.context.device.id, opMode);
    } catch (error) {
      this.logger.error('Error setting target state:', error);
    }
  }

  async setActive(value: CharacteristicValue) {
    this.requireDeviceOnline();
    const device: Device = this.accessory.context.device;
    const isOn = normalizeBoolean(value);
    const isOnNumeric = isOn ? 1 : 0;
    this.logger.debug('Set power on = ', isOnNumeric, ' current status = ', this.Status.isPowerOn);
    if ((this.Status.isPowerOn && isOnNumeric === 1) || (!this.Status.isPowerOn && isOnNumeric === 0)) {
      this.logger.debug('Power state already matches incoming value; skipping deviceControl.');
      return;
    }
    try {
      const success = await this.platform.ThinQ?.deviceControl(device.id, {
        dataKey: 'airState.operation',
        dataValue: isOnNumeric,
      }, 'Operation');
      if (success) {
        this.accessory.context.device.data.snapshot['airState.operation'] = isOnNumeric;
        this.updateAccessoryActiveCharacteristic();
      }
    } catch (error) {
      this.logger.error('Error setting active state:', error);
    }
  }

  /**
   * Sets the target temperature for the air conditioner.
   * 
   * @param value - The desired target temperature as a `CharacteristicValue`.
   * 
   * @returns The target temperature if successfully set, or `null` if an error occurs or the operation is invalid.
   * 
   * @remarks
   * - If the air conditioner is powered off, the method logs an error and returns `null`.
   * - If the provided value is not a number, the method logs an error and returns `null`.
   * - The method checks whether the target temperature is within the valid range for the current mode 
   *   (cooling or heating). If the value is out of range, it logs an error and returns `null`.
   * - If the target temperature is the same as the current temperature, no action is taken, and the method logs a debug message.
   * - The temperature value is converted from HomeKit format to LG format before being sent to the device.
   * - If the operation fails, an error is logged, and the method returns `null`.
   * 
   * @throws This method does not throw exceptions but logs errors instead.
   */
  async setTargetTemperature(value: CharacteristicValue) {
    this.requireDeviceOnline();
    const status = this.Status;
    if (!status.isPowerOn) {
      this.logger.error('Power is off, cannot set target temperature');
      return;
    }
    const device: Device = this.accessory.context.device;
    const vNum = normalizeNumber(value);
    if (vNum === null) {
      this.logger.error('Invalid temperature value: ', value);
      return;
    }
    // Calculate LG temperature with the status helper
    const temperatureLG = status.convertTemperatureCelsiusFromHomekitToLG(vNum);
    if (typeof temperatureLG !== 'number' || isNaN(temperatureLG)) {
      this.logger.error('Converted temperature is not a valid number:', temperatureLG);
      return;
    }

    if (temperatureLG === status.targetTemperature) {
      this.logger.debug('Target temperature is identical to current setting; skipping.');
      return;
    }

    try {
      await this.platform.ThinQ?.deviceControl(device.id, {
        dataKey: 'airState.tempState.target',
        dataValue: temperatureLG,
      });
      this.accessory.context.device.data.snapshot['airState.tempState.target'] = temperatureLG;
      this.updateAccessoryTemperatureCharacteristics();
      return;
    } catch (error) {
      this.logger.error('Error setting target temperature:', error);
    }
  }

  /**
   * Sets the fan speed of the air conditioner.
   *
   * @param value - The desired fan speed value, which is expected to be a number.
   *                The value is rounded and constrained to a minimum of 1.
   * @returns The provided fan speed value if the operation is successful, or `null` if the power is off
   *          or an error occurs during the operation.
   *
   * @remarks
   * - If the air conditioner is not powered on (`this.Status.isPowerOn` is `false`), the method exits early and returns `null`.
   * - The fan speed value is mapped to a corresponding wind strength value using the `FanSpeed` enumeration.
   * - The method sends a control command to the ThinQ platform to update the fan speed.
   * - If the operation is successful, the updated wind strength value is stored in the device's snapshot.
   * - Any errors encountered during the operation are logged, and the method returns `null`.
   *
   * @throws This method does not throw exceptions directly but logs errors internally if the operation fails.
   */
  async setFanSpeed(value: CharacteristicValue) {
    this.requireDeviceOnline();
    if (!this.Status.isPowerOn) {
      return;
    }
    const vNum = normalizeNumber(value);
    if (vNum === null) {
      return;
    }
    const windStrength = windStrengthFromRotationSpeed(vNum);
    if (windStrength === null) {
      return;
    }

    this.logger.debug('Set fan speed = ', Math.max(1, Math.round(vNum)));
    const device: Device = this.accessory.context.device;
    try {
      await this.platform.ThinQ?.deviceControl(device.id, {
        dataKey: 'airState.windStrength',
        dataValue: windStrength,
      });
      this.accessory.context.device.data.snapshot['airState.windStrength'] = windStrength;
    } catch (error) {
      this.logger.error('Error setting fan speed:', error);
    }
  }

  async setSwingMode(value: CharacteristicValue) {
    this.requireDeviceOnline();
    if (!isSwingModeEnabled(this.config.ac_swing_mode)) {
      this.logger.debug('Swing mode is disabled in config.');
      return;
    }

    if (!this.Status.isPowerOn) {
      this.logger.debug('Power is off, cannot set swing mode');
      return;
    }

    const device: Device = this.accessory.context.device;
    try {
      for (const swingCommand of swingCommandsForMode(value, this.config.ac_swing_mode)) {
        await this.platform.ThinQ?.deviceControl(device.id, swingCommand.payload, swingCommand.command, swingCommand.ctrlKey);
        for (const [key, snapshotValue] of Object.entries(swingCommand.snapshotUpdates)) {
          this.accessory.context.device.data.snapshot[key] = snapshotValue;
        }
      }
      this.updateAccessoryFanStateCharacteristics();
      this.updateAccessoryFanV2Characteristic();
    } catch (error) {
      this.logger.error('Error setting swing mode:', error);
    }

  }

  async setOpMode(deviceId: string, opMode: number): Promise<boolean> {
    this.requireDeviceOnline();
    return await this.platform.ThinQ?.deviceControl(deviceId, {
      dataKey: 'airState.opMode',
      dataValue: opMode,
    });
  }

  protected isJetModeEnabled(model: string) {
    return this.jetModeModels.includes(model); // cool mode only
  }

  public setupButton(device: Device) {
    if (!this.config.ac_buttons.length) {
      return;
    }

    this.serviceLabelButtons = this.accessory.getService('Buttons')
      || this.accessory.addService(this.platform.Service.ServiceLabel, 'Buttons', 'Buttons');

    // remove all buttons before
    for (let i = 0; i < this.serviceLabelButtons.linkedServices.length; i++) {
      this.accessory.removeService(this.serviceLabelButtons.linkedServices[i]);
    }

    for (let i = 0; i < this.config.ac_buttons.length; i++) {
      this.setupButtonOpmode(device, this.config.ac_buttons[i].name, parseInt(this.config.ac_buttons[i].op_mode));
    }
  }

  protected setupButtonOpmode(device: Device, name: string, opMode: number) {
    const {
      Service: {
        Switch,
      },
      Characteristic,
    } = this.platform;

    if (!this.serviceLabelButtons) {
      this.logger.error('ServiceLabelButtons not found cant setup button');
      return;
    }

    const serviceButton = this.accessory.getService(name) || this.accessory.addService(Switch, name, name);
    serviceButton.addOptionalCharacteristic(Characteristic.ConfiguredName);
    serviceButton.setCharacteristic(Characteristic.ConfiguredName, name);
    serviceButton.getCharacteristic(this.platform.Characteristic.On)
      .onGet(this.onlineGet(() => {
        return this.Status.opMode === opMode;
      }))
      .onSet((value: CharacteristicValue) => {
        this.handleButtonOpmode(value, opMode);
      });

    this.serviceLabelButtons.addLinkedService(serviceButton);
  }

  /**
   * Handles the operation mode button press for the air conditioner.
   *
   * @param value - The characteristic value indicating the button state (true for pressed, false for released).
   * @param opMode - The operation mode to set when the button is pressed.
   * 
   * When the button is pressed (`value` is true) and the current operation mode (`this.Status.opMode`)
   * is different from the provided `opMode`, the method updates the operation mode to the provided `opMode`.
   * 
   * When the button is released (`value` is false), the method resets the operation mode to `OpMode.COOL`,
   * updates the accessory state characteristics, and restores the target state to the current target state.
   * 
   * @returns A promise that resolves when the operation mode and related states are successfully updated.
   */
  async handleButtonOpmode(value: CharacteristicValue, opMode: number) {
    this.requireDeviceOnline();
    if (value as boolean) {
      if (this.Status.opMode !== opMode) {
        await this.setOpMode(this.accessory.context.device.id, opMode);
        this.accessory.context.device.data.snapshot['airState.opMode'] = opMode;
      }
    } else {
      await this.setOpMode(this.accessory.context.device.id, OpMode.COOL);
      this.accessory.context.device.data.snapshot['airState.opMode'] = OpMode.COOL;
      await this.setTargetState(this.currentTargetState);
    }
  }
}

export class ACStatus {
  private readonly state: AirConditionerState;

  constructor(protected data: any, protected device: Device, protected config: Config, private logger: Logger) {
    this.data = data ?? {};
    this.state = readAirConditionerState(this.data, device, config, logger);
  }

  /**
   * detect fahrenheit unit device by country code
   * list: us
   */
  public get isFahrenheitUnit() {
    return isFahrenheitAirConditioner(this.config);
  }

  /**
   * Converts temperature from Homekit to LG format.
   * @param temperatureInCelsius The temperature in Celsius to convert.
   * @returns The converted temperature in LG format.
   */
  public convertTemperatureCelsiusFromHomekitToLG(temperatureInCelsius: CharacteristicValue): number {
    return convertTemperatureCelsiusFromHomekitToLG(temperatureInCelsius, this.device, this.config, this.logger);
  }

  /**
   * algorithm conversion LG vs Homekit is different
   * so we need to handle it before submit to homekit
   */
  public convertTemperatureCelsiusFromLGToHomekit(temperature: number): number {
    return convertTemperatureCelsiusFromLGToHomekit(temperature, this.device, this.config, this.logger);
  }

  public get opMode() {
    return this.state.opMode;
  }

  public get isPowerOn() {
    return this.state.isPowerOn;
  }

  public get currentRelativeHumidity() {
    return this.state.currentRelativeHumidity;
  }

  public get currentTemperature() {
    return this.state.currentTemperature;
  }

  public get targetTemperature() {
    return this.state.targetTemperature;
  }

  public get airQuality() {
    return this.state.airQuality;
  }

  // Should return 0 - 100 int
  public get windStrength() {
    return this.state.windStrength;
  }

  public get isWindStrengthAuto() {
    return this.state.isWindStrengthAuto;
  }

  public get isSwingOn() {
    return this.state.isSwingOn;
  }

  public get isLightOn() {
    return this.state.isLightOn;
  }

  public get currentConsumption() {
    return this.state.currentConsumption;
  }

  public get type() {
    return this.state.type;
  }

  /**
   * Retrieves the temperature range based on the provided minimum and maximum range values.
   *
   * @param [minRange, maxRange] - A tuple containing the minimum and maximum range values as `EnumValue` objects.
   * @returns A `RangeValue` object representing the temperature range, including its type, minimum, maximum, and step values.
   *
   * The method first attempts to calculate the temperature range using the provided `minRange` and `maxRange` values.
   * If these values are not sufficient to determine a valid range, it falls back to retrieving the range from the device model's
   * `airState.tempState.limitMin` or `airState.tempState.target` properties.
   */
  public getTemperatureRange([minRange, maxRange]: [EnumValue, EnumValue]): RangeValue {
    let temperature: RangeValue = {
      type: ValueType.Range,
      min: 0,
      max: 0,
      step: 0.01,
    };

    if (minRange && maxRange) {

      const minRangeOptions: number[] = Object.values(minRange.options).filter((v): v is number => typeof v === 'number');
      const maxRangeOptions: number[] = Object.values(maxRange.options).filter((v): v is number => typeof v === 'number');

      if (minRangeOptions.length > 1) {
        temperature.min = Math.min(...minRangeOptions.filter(v => v !== 0));
      }
      if (maxRangeOptions.length > 1) {
        temperature.max = Math.max(...maxRangeOptions.filter(v => v !== 0));
      }
    }

    if (!temperature || !temperature.min || !temperature.max) {
      temperature = this.device.deviceModel.value('airState.tempState.limitMin') as RangeValue;
    }

    if (!temperature || !temperature.min || !temperature.max) {
      temperature = this.device.deviceModel.value('airState.tempState.target') as RangeValue;
    }

    return temperature;
  }

  /**
   * Retrieves the temperature range for heating based on the air conditioner's model type.
   *
   * For AWHP models, the range is determined using water temperature heating limits.
   * For other models, the range is determined using general heating limits.
   *
   * @returns A tuple containing two `EnumValue` objects:
   *          - The first element represents the minimum heating temperature.
   *          - The second element represents the maximum heating temperature.
   */
  public getTemperatureRangeForHeating(): [EnumValue, EnumValue] {
    let heatLowLimitKey, heatHighLimitKey;

    if (this.type === ACModelType.AWHP) {
      heatLowLimitKey = 'support.airState.tempState.waterTempHeatMin';
      heatHighLimitKey = 'support.airState.tempState.waterTempHeatMax';
    } else {
      heatLowLimitKey = 'support.heatLowLimit';
      heatHighLimitKey = 'support.heatHighLimit';
    }

    const tempHeatMinRange = this.device.deviceModel.value(heatLowLimitKey) as EnumValue;
    const tempHeatMaxRange = this.device.deviceModel.value(heatHighLimitKey) as EnumValue;
    return [tempHeatMinRange, tempHeatMaxRange];
  }

  /**
   * Retrieves the temperature range for cooling based on the air conditioner's model type.
   *
   * For AWHP models, the range is determined using water temperature cooling limits.
   * For other models, the range is determined using general cooling limits.
   *
   * @returns A tuple containing two `EnumValue` objects:
   *          - The first element represents the minimum cooling temperature.
   *          - The second element represents the maximum cooling temperature.
   */
  public getTemperatureRangeForCooling(): [EnumValue, EnumValue] {
    let coolLowLimitKey, coolHighLimitKey;

    if (this.type === ACModelType.AWHP) {
      coolLowLimitKey = 'support.airState.tempState.waterTempCoolMin';
      coolHighLimitKey = 'support.airState.tempState.waterTempCoolMax';
    } else {
      coolLowLimitKey = 'support.coolLowLimit';
      coolHighLimitKey = 'support.coolHighLimit';
    }

    const tempCoolMinRange = this.device.deviceModel.value(coolLowLimitKey) as EnumValue;
    const tempCoolMaxRange = this.device.deviceModel.value(coolHighLimitKey) as EnumValue;
    return [tempCoolMinRange, tempCoolMaxRange];
  }
}

