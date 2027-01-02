import { useConnection } from "@lar-media/mobile-core/connection";
import { TvConnectScreen } from "@lar-media/tv-ui/connect-screen";

/** Server connection screen for Lar Music TV. */
export default function ConnectRoute() {
  const { connect } = useConnection();

  return <TvConnectScreen appName="Lar Music" onConnected={connect} />;
}
