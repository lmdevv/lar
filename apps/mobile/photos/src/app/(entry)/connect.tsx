import { ConnectForm } from "@/components/entry/connect-form";
import { useConnectionControls } from "@/session/connection";

export default function Connect() {
  const { connect } = useConnectionControls();

  return <ConnectForm onConnected={connect} />;
}
