import type { PlatformGrant } from "@lar-media/sdk/promise";
import { Option, Schema } from "effect";
import { Base64Url } from "effect/encoding";

import type { Keychain } from "./keychain";
import type { ServerConnection } from "./server";

/** A person's account id on the core. */
export type UserId = PlatformGrant["userId"];

const UserIdText = Schema.String.pipe(Schema.brand("Id<users>"));

/**
 * What the phone's shared keychain holds for every Lar app on it (D48): the server, the person
 * signed in on the phone, and the phone's device grant for them. No session lives here: each app
 * exchanges the grant for a session of its own.
 */
export interface PhoneAccount {
  /** The media server's address, such as `https://cinema.home`. */
  readonly server: string;
  readonly userId: UserId;
  /** The grant `core.devices.deviceGrants.issue` showed, `dg_` and its secret. */
  readonly grant: string;
}

const PhoneAccountJson = Schema.fromJsonString(
  Schema.Struct({ server: Schema.String, userId: UserIdText, grant: Schema.String }),
);

/** What this app keeps in its own keychain about its sign-in on one server. */
export interface AppRecord {
  /** The app's device code, `dv_` and its secret, once the app enrolled on this server. */
  readonly device: string | null;
  /**
   * Who this app last signed in as on this server, or null before it ever signed in. Signing out
   * keeps it, so the sign-in screen can name the person.
   */
  readonly person: { readonly userId: UserId; readonly username: string } | null;
  /**
   * True once this app began any sign-in of its own on this server: written before the call that
   * opens a session, so a crash at any later point leaves it set. From then on the app never
   * exchanges the phone's grant again, and an app whose session ends asks for the password (D59).
   */
  readonly opened: boolean;
}

const AppRecordJson = Schema.fromJsonString(
  Schema.Struct({
    device: Schema.NullOr(Schema.String),
    person: Schema.NullOr(Schema.Struct({ userId: UserIdText, username: Schema.String })),
    opened: Schema.Boolean,
  }),
);

const ConnectionJson = Schema.fromJsonString(
  Schema.Struct({ mediaUrl: Schema.String, convexUrl: Schema.String, moviesUrl: Schema.String }),
);

const PHONE_KEY = "lar.phone";

const CONNECTION_KEY = "lar.server";

const SHARED_SERVER_KEY = "lar.server.shared";

const DISCONNECTED_KEY = "lar.disconnected";

/**
 * The keychain key for `parts`, such as a server's address and a user id, under the fixed `name`.
 * expo-secure-store refuses a key with anything but letters, digits, `.`, `-` and `_`, on reads and
 * writes alike. Each part is written in unpadded base64url, which uses only letters, digits, `-`
 * and `_`, and the parts are joined with dots, so distinct parts always give distinct keys: no two
 * servers, and no two people on one, share a record.
 */
export const keychainKey = (name: string, ...parts: ReadonlyArray<string>): string =>
  [name, ...parts.map((part) => Base64Url.encode(part))].join(".");

const appKey = (server: string): string => keychainKey("lar.app", server);

/**
 * Where the SDK keeps this app's session for the server at `mediaUrl`, in the app's own keychain
 * (D48). Each server has its own key, so a token saved late for one server never reaches another.
 */
export const sessionKeyFor = (mediaUrl: string): string => keychainKey("lar.session", mediaUrl);

const readJson = <A>(
  keychain: Keychain,
  key: string,
  schema: Schema.Codec<A, string>,
): A | null => {
  const stored = keychain.read(key);

  return stored === null ? null : Option.getOrNull(Schema.decodeOption(schema)(stored));
};

/** The phone's shared account, or null when no app on it signed in with a password. */
export const readPhoneAccount = (shared: Keychain): PhoneAccount | null =>
  readJson(shared, PHONE_KEY, PhoneAccountJson);

/**
 * Keeps the phone's shared account for every app on it, or forgets it with null. Throws
 * `KeychainWriteFailed` when the keychain refuses it.
 */
export const writePhoneAccount = (shared: Keychain, account: PhoneAccount | null): void => {
  shared.writeDurably(
    PHONE_KEY,
    account === null ? null : Schema.encodeSync(PhoneAccountJson)(account),
  );
};

const NO_RECORD: AppRecord = { device: null, person: null, opened: false };

/** What this app keeps about its sign-in on `server`. */
export const readAppRecord = (own: Keychain, server: string): AppRecord =>
  readJson(own, appKey(server), AppRecordJson) ?? NO_RECORD;

/**
 * Keeps what this app knows about its sign-in on `server`. Throws `KeychainWriteFailed` when the
 * keychain refuses it: the D59 mark must be stored, not only held in memory.
 */
export const writeAppRecord = (own: Keychain, server: string, record: AppRecord): void => {
  own.writeDurably(appKey(server), Schema.encodeSync(AppRecordJson)(record));
};

/** The server this app connects to, or null before anyone connected it. */
export const readConnection = (own: Keychain): ServerConnection | null =>
  readJson(own, CONNECTION_KEY, ConnectionJson);

/** Remembers the server this app connects to, or forgets it with null. */
export const writeConnection = (own: Keychain, connection: ServerConnection | null): void => {
  own.write(
    CONNECTION_KEY,
    connection === null ? null : Schema.encodeSync(ConnectionJson)(connection),
  );
};

/**
 * The server address another Lar app on this device connected to, or null when none recorded one.
 * Used when an app connects or signs in by device code, which cannot issue a cross-app grant.
 */
export const readSharedServer = (shared: Keychain): string | null => shared.read(SHARED_SERVER_KEY);

/** Records the server address in the device's shared keychain group, or clears it with null. */
export const writeSharedServer = (shared: Keychain, serverUrl: string | null): void => {
  shared.write(SHARED_SERVER_KEY, serverUrl);
};

/**
 * Whether this install explicitly disconnected from its server, suppressing automatic rejoin from
 * the shared keychain group on the next launch until the user connects again.
 */
export const readManuallyDisconnected = (own: Keychain): boolean =>
  own.read(DISCONNECTED_KEY) === "1";

/** Records or clears the explicit disconnect flag in this app's own keychain. */
export const writeManuallyDisconnected = (own: Keychain, disconnected: boolean): void => {
  own.write(DISCONNECTED_KEY, disconnected ? "1" : null);
};
