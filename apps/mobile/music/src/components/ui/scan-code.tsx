import { QrCode } from "@lar-media/mobile-core/qr-code";
import { View } from "react-native";

/** The side of a QR code another phone scans off this screen, in points. */
const QR_SIZE = 224;

/**
 * A QR code another phone scans off this screen, drawn black on white with rounded corners in
 * either theme, since some cameras read no light-on-dark code.
 */
export function ScanCode({ value, label }: { readonly value: string; readonly label: string }) {
  return (
    <View className="self-center overflow-hidden rounded-lg">
      <QrCode value={value} label={label} size={QR_SIZE} />
    </View>
  );
}
