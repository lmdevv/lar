import { mobileDeviceName } from "@lar-media/mobile-core/device-name";
import * as Device from "expo-device";

import { DEVICE_FAMILY } from "./this-device";

/** The name Music registers for this phone or tablet. */
export const deviceName = (): string =>
  mobileDeviceName(Device.deviceName ?? Device.modelName, DEVICE_FAMILY, "Music");
