import { createPlatform } from "@lar-media/sdk/promise";
import { PlatformClientProvider } from "@lar-media/sdk/react";
import { Brand } from "effect";
import { act } from "react";
import { create } from "react-test-renderer";
import { expect, it, onTestFinished, vi } from "vitest";

import type { UserId } from "./records";
import { useSharedDevicePicker } from "./shared-device-react";
import type { SharedDevicePickerControls } from "./shared-device-react";

const aiko = Brand.nominal<UserId>()("u_aiko");

const PICKER = {
  mode: "shared",
  deviceId: "d_tv",
  name: "Living room",
  holder: null,
  tiles: [
    {
      userId: aiko,
      username: "aiko",
      kid: false,
      code: "ready",
      lock: { state: "locked", because: ["kid-listed"], opensWith: "self" },
    },
  ],
  approval: null,
};

const PENDING = {
  approvalId: "a_1",
  intent: "open",
  userId: aiko,
  state: "pending",
  expiresAt: Date.now() + 60_000,
};

/** Waits for `check` while the HTTP connection asks for the picker again every second. */
const eventually = (check: () => void): Promise<void> =>
  vi.waitFor(
    async () => {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
      check();
    },
    { timeout: 4000 },
  );

/** The picker hook on a server that holds approval requests for `answer` and tiles for `refuse`. */
const mountPicker = async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  let approval: typeof PENDING | null = null;

  const asked = Promise.withResolvers<{
    readonly approvalId: string;
    readonly expiresAt: number;
  }>();

  const refused = Promise.withResolvers<void>();

  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const request = new Request(url, options);

    if (request.url.startsWith("https://signin.example")) {
      await refused.promise;

      return Response.json({ code: "forbidden", message: "No" }, { status: 403 });
    }

    const body = await request.text();

    return Response.json({
      status: "success",
      value: body.includes("approvals:request") ? await asked.promise : { ...PICKER, approval },
    });
  });

  const platform = createPlatform({
    url: "https://platform.example",
    signInUrl: "https://signin.example",
    connection: "http",
  });

  let latest: SharedDevicePickerControls | null = null;

  const Probe = () => {
    latest = useSharedDevicePicker("tv-code");

    return null;
  };

  const screen = await act(async () =>
    create(
      <PlatformClientProvider platform={platform}>
        <Probe />
      </PlatformClientProvider>,
    ),
  );

  onTestFinished(async () => {
    await act(async () => screen.unmount());
    vi.unstubAllGlobals();
  });

  const controls = (): SharedDevicePickerControls => {
    if (latest === null) throw new Error("The hook has not rendered");

    return latest;
  };

  await act(async () => vi.waitFor(() => expect(controls().pickerStatus).toBe("ready")));

  return {
    controls,
    answer: () => asked.resolve({ approvalId: "a_1", expiresAt: Date.now() + 60_000 }),
    refuse: () => refused.resolve(),
    show: (next: typeof PENDING | null) => {
      approval = next;
    },
  };
};

it("waits for the approval it asked for", async () => {
  const { controls, answer } = await mountPicker();

  await act(async () => {
    answer();
    await controls().requestApproval({ intent: "open", userId: aiko }, aiko);
  });

  expect(controls().pendingApproval?.targetUserId).toBe(aiko);
  expect(controls().busy).toBe(false);
});

it("stops waiting once the server drops the approval the picker was showing", async () => {
  const { controls, answer, show } = await mountPicker();

  show(PENDING);
  await eventually(() => expect(controls().picker).toHaveProperty("approval.approvalId", "a_1"));

  await act(async () => {
    answer();
    await controls().requestApproval({ intent: "open", userId: aiko }, aiko);
  });
  expect(controls().pendingApproval?.approvalId).toBe("a_1");

  show(null);
  await eventually(() => expect(controls().pendingApproval).toBeNull());
  expect(controls().error).toBe("Approval expired. Request a new one to try again.");
}, 10_000);

it("drops an approval request that answers after the person backs out", async () => {
  const { controls, answer } = await mountPicker();
  let request: Promise<unknown> = Promise.resolve();

  await act(async () => {
    request = controls().requestApproval({ intent: "open", userId: aiko }, aiko);
  });
  expect(controls().busy).toBe(true);

  await act(async () => controls().cancelApprovalWait());
  expect(controls().busy).toBe(false);

  await act(async () => {
    answer();
    await request;
  });

  expect(controls().pendingApproval).toBeNull();
});

it("shows the next unlock under way while the one backed out of still answers", async () => {
  const { controls, refuse } = await mountPicker();
  let unlocks: Promise<unknown> = Promise.resolve();

  await act(async () => {
    unlocks = controls().openTile(aiko);
  });
  await act(async () => controls().cancelApprovalWait());
  expect(controls().busy).toBe(false);

  await act(async () => {
    unlocks = Promise.all([unlocks, controls().openTile(aiko)]);
  });
  expect(controls().busy).toBe(true);

  await act(async () => {
    refuse();
    await unlocks;
  });
  expect(controls().busy).toBe(false);
  expect(controls().error).not.toBeNull();
});
