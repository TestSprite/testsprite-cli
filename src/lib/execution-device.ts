/**
 * The device a project's runs execute on, as `project settings` reads and
 * writes it. The server takes the whole device and validates its shape; the
 * names are this table, a copy of the Portal's device picker.
 */
import { localValidationError } from './errors.js';

export interface DeviceSize {
  width: number;
  height: number;
}

export interface ExecutionDevice {
  /** Open string: a platform added server-side is printed as it is. */
  platform: string;
  /** The layout viewport, in CSS px. */
  viewport: DeviceSize;
  screen: DeviceSize;
  deviceScaleFactor: number;
}

const MIN_WIDTH = 320;
const MAX_WIDTH = 3840;
const MIN_HEIGHT = 240;
const MAX_HEIGHT = 2160;

function touch(
  platform: string,
  viewport: [number, number],
  screen: [number, number],
  deviceScaleFactor: number,
): ExecutionDevice {
  return {
    platform,
    viewport: { width: viewport[0], height: viewport[1] },
    screen: { width: screen[0], height: screen[1] },
    deviceScaleFactor,
  };
}

/** Phones and tablets by name. A desktop has no row: it is its window size. */
export const TOUCH_DEVICE_PRESETS: Readonly<Record<string, ExecutionDevice>> = {
  'ipad-portrait': touch('ipad', [810, 1080], [810, 1080], 2),
  'ipad-landscape': touch('ipad', [1080, 810], [1080, 810], 2),
  'ipad-pro-11-portrait': touch('ipad', [834, 1194], [834, 1194], 2),
  'ipad-pro-11-landscape': touch('ipad', [1194, 834], [1194, 834], 2),
  'galaxy-tab-s9-portrait': touch('android-tablet', [640, 1024], [640, 1024], 2.5),
  'galaxy-tab-s9-landscape': touch('android-tablet', [1024, 640], [1024, 640], 2.5),
  'iphone-16': touch('iphone', [393, 659], [393, 852], 3),
  'iphone-17-pro': touch('iphone', [402, 681], [402, 874], 3),
  'iphone-17-pro-max': touch('iphone', [440, 763], [440, 956], 3),
  'iphone-16e': touch('iphone', [390, 651], [390, 844], 3),
  'iphone-16-landscape': touch('iphone', [734, 343], [393, 852], 3),
  'pixel-7': touch('android-phone', [412, 839], [412, 915], 2.625),
  'galaxy-s8': touch('android-phone', [360, 740], [360, 740], 3),
};

export const DEVICE_FLAG_FORMAT = `a desktop window as <width>x<height> (${MIN_WIDTH}-${MAX_WIDTH} by ${MIN_HEIGHT}-${MAX_HEIGHT}), or one of ${Object.keys(TOUCH_DEVICE_PRESETS).join(', ')}`;

/** The device `--device <value>` names: a phone or tablet preset, or a desktop window size. */
export function parseDeviceFlag(value: string): ExecutionDevice {
  const name = value.trim().toLowerCase();
  if (Object.hasOwn(TOUCH_DEVICE_PRESETS, name)) return TOUCH_DEVICE_PRESETS[name]!;
  const size = /^(?:desktop-)?(\d{1,5})x(\d{1,5})$/.exec(name);
  if (!size) throw localValidationError('device', `must be ${DEVICE_FLAG_FORMAT}`);
  const width = Number(size[1]);
  const height = Number(size[2]);
  if (width < MIN_WIDTH || width > MAX_WIDTH || height < MIN_HEIGHT || height > MAX_HEIGHT) {
    throw localValidationError(
      'device',
      `a desktop window is ${MIN_WIDTH}-${MAX_WIDTH} wide and ${MIN_HEIGHT}-${MAX_HEIGHT} tall`,
    );
  }
  const window = { width, height };
  return { platform: 'desktop', viewport: window, screen: window, deviceScaleFactor: 1 };
}

function sameSize(a: DeviceSize, b: DeviceSize): boolean {
  return a.width === b.width && a.height === b.height;
}

/**
 * How a device reads on one line, in the words `--device` takes back: a
 * desktop as its window size, a phone or tablet as its preset's name. A device
 * that is neither is described by its platform and viewport.
 */
export function describeDevice(device: ExecutionDevice): string {
  const { width, height } = device.viewport;
  if (device.platform === 'desktop') return `desktop ${width}x${height}`;
  const preset = Object.entries(TOUCH_DEVICE_PRESETS).find(
    ([, known]) =>
      known.platform === device.platform &&
      sameSize(known.viewport, device.viewport) &&
      sameSize(known.screen, device.screen) &&
      known.deviceScaleFactor === device.deviceScaleFactor,
  );
  const size = `${width}x${height} @${device.deviceScaleFactor}x`;
  return preset ? `${preset[0]} (${size})` : `${device.platform} ${size}`;
}
