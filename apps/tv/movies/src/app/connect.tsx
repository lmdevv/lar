import { useConnection } from "@lar-media/mobile-core/connection";
import { TvConnectScreen } from "@lar-media/tv-ui/connect-screen";

/** Server address onboarding screen for Lar Movies TV. */
export default function ConnectRoute() {
  const { connect } = useConnection();

  return <TvConnectScreen appName="Lar Movies" onConnected={connect} />;
}
