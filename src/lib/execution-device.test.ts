import { describe, expect, it } from 'vitest';
import { ApiError } from './errors.js';
import { describeDevice, parseDeviceFlag, TOUCH_DEVICE_PRESETS } from './execution-device.js';

describe('parseDeviceFlag', () => {
  it.each(['1440x900', 'desktop-1440x900', ' 1440X900 '])('reads %j as a desktop window', value => {
    expect(parseDeviceFlag(value)).toEqual({
      platform: 'desktop',
      viewport: { width: 1440, height: 900 },
      screen: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
  });

  it('reads a phone by name as the whole device', () => {
    expect(parseDeviceFlag('iphone-16')).toEqual({
      platform: 'iphone',
      viewport: { width: 393, height: 659 },
      screen: { width: 393, height: 852 },
      deviceScaleFactor: 3,
    });
  });

  it.each(['iphone-99', '1440', '1440x', '100x100', '5000x900'])('refuses %j', value => {
    expect(() => parseDeviceFlag(value)).toThrow(ApiError);
  });
});

describe('describeDevice', () => {
  it('names every preset in the words --device takes back', () => {
    for (const [name, device] of Object.entries(TOUCH_DEVICE_PRESETS)) {
      expect(parseDeviceFlag(describeDevice(device).split(' ')[0]!)).toEqual(device);
      expect(describeDevice(device)).toContain(name);
    }
    expect(describeDevice(parseDeviceFlag('1440x900'))).toBe('desktop 1440x900');
  });

  it('describes a device that is no preset by its platform and viewport', () => {
    expect(
      describeDevice({
        platform: 'iphone',
        viewport: { width: 400, height: 700 },
        screen: { width: 400, height: 800 },
        deviceScaleFactor: 2,
      }),
    ).toBe('iphone 400x700 @2x');
  });
});
