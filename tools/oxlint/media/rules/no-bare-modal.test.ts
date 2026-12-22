import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { noBareModalRule } from "./no-bare-modal.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const modal = `import { Modal, View } from "react-native";\n`;
const provider = `import { SafeAreaProvider } from "react-native-safe-area-context";\n`;

const inMobile = (code: string) => ({
  code,
  filename: "/repo/apps/mobile/music/src/components/browse/radio-search.tsx",
});

new RuleTester().run("no-bare-modal", noBareModalRule, {
  valid: [
    inMobile(
      `${modal}${provider}<Modal animationType="slide">\n  <SafeAreaProvider><Editor /></SafeAreaProvider>\n</Modal>;`,
    ),
    inMobile(`${modal}<Modal presentationStyle="pageSheet"><Editor /></Modal>;`),
    inMobile(`${modal}<Modal presentationStyle={"formSheet"}><Editor /></Modal>;`),
    inMobile(
      `import { Modal as Sheet } from "react-native";\nimport { SafeAreaProvider as Safe } from "react-native-safe-area-context";\n<Sheet><Safe><Editor /></Safe></Sheet>;`,
    ),
    inMobile(`import { Modal } from "@/components/ui/modal";\n<Modal><Editor /></Modal>;`),
  ],
  invalid: [
    {
      // radio-search.tsx before this rule.
      ...inMobile(
        `${modal}<Modal animationType="slide" onRequestClose={() => setEdit(null)}>\n  <StationEditor library={library} station={edit} close={() => setEdit(null)} />\n</Modal>;`,
      ),
      errors: [{ messageId: "bare" }],
    },
    {
      // subtitle-search.tsx as #485 shipped it.
      ...inMobile(
        `${modal}import { SafeAreaView } from "react-native-safe-area-context";\n<Modal visible={open} onRequestClose={() => setOpen(false)} supportedOrientations={["portrait", "landscape"]}>\n  <View className="flex-1 bg-bg"><SafeAreaView style={{ flex: 1 }} /></View>\n</Modal>;`,
      ),
      errors: [{ messageId: "bare" }],
    },
    {
      ...inMobile(`${modal}<Modal presentationStyle="fullScreen"><Editor /></Modal>;`),
      errors: [{ messageId: "bare" }],
    },
    {
      ...inMobile(`${modal}<Modal presentationStyle="overFullScreen"><Editor /></Modal>;`),
      errors: [{ messageId: "bare" }],
    },
    {
      ...inMobile(`${modal}<Modal presentationStyle={style}><Editor /></Modal>;`),
      errors: [{ messageId: "bare" }],
    },
    {
      ...inMobile(
        `${modal}${provider}<Modal><Header /><SafeAreaProvider><Editor /></SafeAreaProvider></Modal>;`,
      ),
      errors: [{ messageId: "bare" }],
    },
    {
      ...inMobile(`import { Modal as Sheet } from "react-native";\n<Sheet transparent><Editor /></Sheet>;`),
      errors: [{ messageId: "bare" }],
    },
  ],
});
