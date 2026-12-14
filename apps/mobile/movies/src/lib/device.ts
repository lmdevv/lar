import { mobileDeviceName } from "@lar-media/mobile-core/device-name";
import * as Device from "expo-device";

/** The name Movies registers for this phone. */
export const deviceName = (): string =>
  mobileDeviceName(Device.deviceName ?? Device.modelName, "iPhone", "Movies");
