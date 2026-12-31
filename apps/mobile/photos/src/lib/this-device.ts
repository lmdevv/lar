import { mobileDeviceName } from "@lar-media/mobile-core/device-name";
import type { DeviceFamily } from "@lar-media/mobile-core/server-release";
import * as Device from "expo-device";
import { Platform } from "react-native";

/** `iPad` on an iPad, else `iPhone`: the app is built for iOS only. */
export const DEVICE_FAMILY: DeviceFamily =
  Platform.OS === "ios" && Platform.isPad ? "iPad" : "iPhone";

/** The name Photos registers for this phone or tablet. */
export const deviceName = (): string =>
  mobileDeviceName(Device.deviceName ?? Device.modelName, DEVICE_FAMILY, "Photos");
