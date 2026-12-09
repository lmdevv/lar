import { contextBridge, ipcRenderer } from "electron";

import { SETUP_CHANNELS, isConnectAnswer } from "./setup-api";
import type { LarSetup } from "./setup-api";

if (window.location.protocol === "file:") {
  const setup: LarSetup = {
    connect: async (text) => {
      const answer: unknown = await ipcRenderer.invoke(SETUP_CHANNELS.connect, text);

      if (isConnectAnswer(answer)) return answer;

      throw new Error("The app answered connecting with something other than a connect answer");
    },
    retry: async () => {
      await ipcRenderer.invoke(SETUP_CHANNELS.retry);
    },
    changeServer: async () => {
      await ipcRenderer.invoke(SETUP_CHANNELS.changeServer);
    },
  };

  contextBridge.exposeInMainWorld("larSetup", setup);
}
