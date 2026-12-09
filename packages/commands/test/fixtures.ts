import { v } from "convex/values";
import { Schema } from "effect";

import { action, mutation, query } from "../src/command.ts";
import type { Command } from "../src/command.ts";
import { jsonSchemaDocumentOf } from "../src/media.ts";
import type { MediaDeclaration } from "../src/media.ts";

export const fixtures = [
  query("core.server.info", {
    summary: "Show this server's name and version",
    scope: "public",
    args: {},
    result: v.object({ name: v.string(), version: v.string() }),
  }),
  mutation("core.server.rename", {
    summary: "Rename this server",
    does: "edits",
    scope: "account",
    refusesKeys: true,
    tool: "never",
    args: { name: v.string(), note: v.optional(v.string()) },
    result: v.null(),
  }),
  action("music.playlists.load", {
    summary: "Load a playlist from a file or another service",
    does: "adds",
    scope: "music:edit",
    args: {
      source: v.union(v.literal("spotify"), v.literal("file")),
      tracks: v.array(v.object({ title: v.string(), seconds: v.number() })),
      tags: v.record(v.string(), v.boolean()),
      owner: v.id("users"),
      size: v.int64(),
      cover: v.optional(v.bytes()),
      "dry-run": v.literal(true),
      version: v.literal(2n),
    },
    result: v.union(v.object({ playlistId: v.id("playlists") }), v.null()),
  }),
] as const satisfies ReadonlyArray<Command>;

export const mediaFixtures = [
  {
    name: "media.backups.restore",
    kind: "action",
    does: "deletes",
    scope: "admin",
    refusesKeys: false,
    tool: "household",
    summary: "Restore the database from a backup; every session signs in again",
    args: jsonSchemaDocumentOf(
      Schema.Struct({ backupId: Schema.String, note: Schema.optionalKey(Schema.String) }),
    ),
    result: jsonSchemaDocumentOf(
      Schema.Struct({
        ok: Schema.Literal(true),
        restoredAt: Schema.NullOr(Schema.Finite),
        levels: Schema.Array(Schema.Literals(["full", "partial"])),
        details: Schema.Record(Schema.String, Schema.Json),
      }),
    ),
  },
  {
    name: "media.imports.connect",
    kind: "action",
    does: "adds",
    scope: "admin",
    refusesKeys: false,
    summary: "Connect to a server to import from",
    secrets: [{ field: "credentials", variable: "LAR_ARG_CREDENTIALS", stdin: true, json: true }],
    args: jsonSchemaDocumentOf(
      Schema.Struct({ url: Schema.String, credentials: Schema.Struct({ token: Schema.String }) }),
    ),
    result: jsonSchemaDocumentOf(Schema.Struct({ connectionId: Schema.String })),
  },
] as const satisfies ReadonlyArray<MediaDeclaration>;
