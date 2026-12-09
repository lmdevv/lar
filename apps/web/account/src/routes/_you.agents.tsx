import { createFileRoute } from "@tanstack/react-router";

import { MEDIA_BASE_URL, PLATFORM_URL } from "@/env";
import { ConnectAgentScreen } from "@/screens/people/agents";

export const Route = createFileRoute("/_you/agents")({
  head: () => ({ meta: [{ title: "Connect an agent · Lar" }] }),
  component: () => <ConnectAgentScreen mcpUrl={`${MEDIA_BASE_URL}/mcp`} coreUrl={PLATFORM_URL} />,
});
