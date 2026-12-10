import { DIAGNOSTICS_ROUTES } from "@lar-media/contracts/diagnostics";
import { Schema } from "effect";

const decodeClientError = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      annotations: Schema.Struct({
        app: Schema.String,
        kind: Schema.String,
        errorMessage: Schema.String,
      }),
    }),
  ),
);

/**
 * The apps' error reports in the retained log as `<app> <kind> <message>`, read with an admin's core
 * session token.
 */
export const clientErrors = async (
  mediaUrl: string,
  token: string | null,
): Promise<ReadonlyArray<string>> => {
  if (token === null) throw new Error("Reading the log needs a signed-in admin");

  const response = await fetch(`${mediaUrl}${DIAGNOSTICS_ROUTES.logs}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ grep: "Client.error" }),
  });

  return (await response.text())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => decodeClientError(line).annotations)
    .map(({ app, kind, errorMessage }) => `${app} ${kind} ${errorMessage}`);
};
