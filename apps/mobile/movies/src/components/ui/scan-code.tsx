import { QrCode } from "@lar-media/mobile-core/qr-code";
import { View } from "react-native";

/** The side of a QR code another phone scans off this screen, in points. */
const QR_SIZE = 224;

/** A QR code drawn black on white with rounded corners, which reads as a code in either theme. */
export function ScanCode({ value, label }: { readonly value: string; readonly label: string }) {
  return (
    <View className="self-center overflow-hidden rounded-control">
      <QrCode value={value} label={label} size={QR_SIZE} />
    </View>
  );
}
