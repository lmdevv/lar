import { TvUserPickerScreen } from "@lar-media/tv-ui/picker-screen";

import { useTvSession } from "@/session/tv-session";

/** ADR 0006 shared-device user tile picker for Lar Movies TV. */
export default function PickerRoute() {
  const { settled, pickerControls, disconnect } = useTvSession();

  if (settled === null || settled.kind !== "picker" || pickerControls === null) return null;

  return (
    <TvUserPickerScreen
      question="Who’s watching?"
      picker={settled.picker}
      controls={pickerControls}
      onChangeServer={disconnect}
    />
  );
}
