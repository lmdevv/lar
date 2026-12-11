/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as core_accounts_directory from "../core/accounts/directory.js";
import type * as core_accounts_host from "../core/accounts/host.js";
import type * as core_accounts_invites from "../core/accounts/invites.js";
import type * as core_accounts_me from "../core/accounts/me.js";
import type * as core_accounts_resetLinks from "../core/accounts/resetLinks.js";
import type * as core_accounts_users from "../core/accounts/users.js";
import type * as core_auth_apiKeys from "../core/auth/apiKeys.js";
import type * as core_auth_caller from "../core/auth/caller.js";
import type * as core_auth_deviceCodes from "../core/auth/deviceCodes.js";
import type * as core_auth_deviceGrants from "../core/auth/deviceGrants.js";
import type * as core_auth_flows from "../core/auth/flows.js";
import type * as core_auth_passes from "../core/auth/passes.js";
import type * as core_auth_password from "../core/auth/password.js";
import type * as core_auth_sessions from "../core/auth/sessions.js";
import type * as core_auth_store from "../core/auth/store.js";
import type * as core_auth_sweep from "../core/auth/sweep.js";
import type * as core_auth_tiles from "../core/auth/tiles.js";
import type * as core_backups from "../core/backups.js";
import type * as core_connect_facts from "../core/connect/facts.js";
import type * as core_connect_model from "../core/connect/model.js";
import type * as core_connect_playback from "../core/connect/playback.js";
import type * as core_connect_player from "../core/connect/player.js";
import type * as core_connect_targets from "../core/connect/targets.js";
import type * as core_devices_approvals from "../core/devices/approvals.js";
import type * as core_devices_deviceGrants from "../core/devices/deviceGrants.js";
import type * as core_devices_facts from "../core/devices/facts.js";
import type * as core_devices_picker from "../core/devices/picker.js";
import type * as core_devices_registry from "../core/devices/registry.js";
import type * as core_devices_tiles from "../core/devices/tiles.js";
import type * as core_devices_unlockCodes from "../core/devices/unlockCodes.js";
import type * as core_downloadSources from "../core/downloadSources.js";
import type * as core_downloads from "../core/downloads.js";
import type * as core_folderClaims from "../core/folderClaims.js";
import type * as core_folders from "../core/folders.js";
import type * as core_guests from "../core/guests.js";
import type * as core_guests_access from "../core/guests/access.js";
import type * as core_guests_facts from "../core/guests/facts.js";
import type * as core_guests_links from "../core/guests/links.js";
import type * as core_guests_model from "../core/guests/model.js";
import type * as core_guests_standing from "../core/guests/standing.js";
import type * as core_imports from "../core/imports.js";
import type * as core_jobs from "../core/jobs.js";
import type * as core_jobs_admin from "../core/jobs/admin.js";
import type * as core_jobs_cleanup from "../core/jobs/cleanup.js";
import type * as core_jobs_held from "../core/jobs/held.js";
import type * as core_jobs_kinds from "../core/jobs/kinds.js";
import type * as core_jobs_leases from "../core/jobs/leases.js";
import type * as core_jobs_machine from "../core/jobs/machine.js";
import type * as core_jobs_model from "../core/jobs/model.js";
import type * as core_jobs_probe from "../core/jobs/probe.js";
import type * as core_jobs_queue from "../core/jobs/queue.js";
import type * as core_jobs_store from "../core/jobs/store.js";
import type * as core_jobs_worker from "../core/jobs/worker.js";
import type * as core_lib_counters from "../core/lib/counters.js";
import type * as core_lib_deviceClock from "../core/lib/deviceClock.js";
import type * as core_lib_errors from "../core/lib/errors.js";
import type * as core_lib_inOrder from "../core/lib/inOrder.js";
import type * as core_lib_names from "../core/lib/names.js";
import type * as core_lib_paginate from "../core/lib/paginate.js";
import type * as core_lib_passwords from "../core/lib/passwords.js";
import type * as core_lib_rateLimit from "../core/lib/rateLimit.js";
import type * as core_lib_secrets from "../core/lib/secrets.js";
import type * as core_lib_serverFacing from "../core/lib/serverFacing.js";
import type * as core_lib_sha256 from "../core/lib/sha256.js";
import type * as core_lib_usernames from "../core/lib/usernames.js";
import type * as core_libraries from "../core/libraries.js";
import type * as core_limitsProbe from "../core/limitsProbe.js";
import type * as core_maintenance from "../core/maintenance.js";
import type * as core_maintenanceProbe from "../core/maintenanceProbe.js";
import type * as core_permissions_authorize from "../core/permissions/authorize.js";
import type * as core_permissions_grants from "../core/permissions/grants.js";
import type * as core_permissions_groups from "../core/permissions/groups.js";
import type * as core_permissions_items from "../core/permissions/items.js";
import type * as core_permissions_policy from "../core/permissions/policy.js";
import type * as core_restrictions from "../core/restrictions.js";
import type * as core_scans from "../core/scans.js";
import type * as core_server from "../core/server.js";
import type * as core_server_agents from "../core/server/agents.js";
import type * as core_server_backups from "../core/server/backups.js";
import type * as core_server_updates from "../core/server/updates.js";
import type * as core_serverReport from "../core/serverReport.js";
import type * as core_serverStatus from "../core/serverStatus.js";
import type * as core_serviceProbe from "../core/serviceProbe.js";
import type * as core_sessions from "../core/sessions.js";
import type * as core_settings from "../core/settings.js";
import type * as core_tickets from "../core/tickets.js";
import type * as core_ticketsProbe from "../core/ticketsProbe.js";
import type * as core_together from "../core/together.js";
import type * as core_together_access from "../core/together/access.js";
import type * as core_together_clock from "../core/together/clock.js";
import type * as core_together_members from "../core/together/members.js";
import type * as core_together_model from "../core/together/model.js";
import type * as core_together_presence from "../core/together/presence.js";
import type * as core_together_queue from "../core/together/queue.js";
import type * as core_together_sessions from "../core/together/sessions.js";
import type * as core_updateChecks from "../core/updateChecks.js";
import type * as core_updateChecks_model from "../core/updateChecks/model.js";
import type * as crons from "../crons.js";
import type * as http from "../http.js";
import type * as movies_access from "../movies/access.js";
import type * as movies_artwork from "../movies/artwork.js";
import type * as movies_bounds from "../movies/bounds.js";
import type * as movies_browse from "../movies/browse.js";
import type * as movies_budget from "../movies/budget.js";
import type * as movies_catalog from "../movies/catalog.js";
import type * as movies_collections from "../movies/collections.js";
import type * as movies_credits from "../movies/credits.js";
import type * as movies_files from "../movies/files.js";
import type * as movies_fit from "../movies/fit.js";
import type * as movies_history from "../movies/history.js";
import type * as movies_historyProbe from "../movies/historyProbe.js";
import type * as movies_imports from "../movies/imports.js";
import type * as movies_items from "../movies/items.js";
import type * as movies_matching from "../movies/matching.js";
import type * as movies_membership from "../movies/membership.js";
import type * as movies_metadata from "../movies/metadata.js";
import type * as movies_myList from "../movies/myList.js";
import type * as movies_newest from "../movies/newest.js";
import type * as movies_people from "../movies/people.js";
import type * as movies_play from "../movies/play.js";
import type * as movies_playState from "../movies/playState.js";
import type * as movies_playable from "../movies/playable.js";
import type * as movies_playback from "../movies/playback.js";
import type * as movies_present from "../movies/present.js";
import type * as movies_probe from "../movies/probe.js";
import type * as movies_purge from "../movies/purge.js";
import type * as movies_reads from "../movies/reads.js";
import type * as movies_rowsProbe from "../movies/rowsProbe.js";
import type * as movies_scanner from "../movies/scanner.js";
import type * as movies_tables from "../movies/tables.js";
import type * as movies_titles from "../movies/titles.js";
import type * as movies_totals from "../movies/totals.js";
import type * as movies_trickplay from "../movies/trickplay.js";
import type * as movies_trickplayState from "../movies/trickplayState.js";
import type * as movies_validators from "../movies/validators.js";
import type * as movies_viewing from "../movies/viewing.js";
import type * as movies_viewings from "../movies/viewings.js";
import type * as movies_write from "../movies/write.js";
import type * as music_access from "../music/access.js";
import type * as music_albums from "../music/albums.js";
import type * as music_art from "../music/art.js";
import type * as music_artists from "../music/artists.js";
import type * as music_autoplay from "../music/autoplay.js";
import type * as music_budget from "../music/budget.js";
import type * as music_catalog from "../music/catalog.js";
import type * as music_creditLedger from "../music/creditLedger.js";
import type * as music_credits from "../music/credits.js";
import type * as music_creditsProbe from "../music/creditsProbe.js";
import type * as music_dependents from "../music/dependents.js";
import type * as music_fit from "../music/fit.js";
import type * as music_heat from "../music/heat.js";
import type * as music_history from "../music/history.js";
import type * as music_items from "../music/items.js";
import type * as music_library from "../music/library.js";
import type * as music_likes from "../music/likes.js";
import type * as music_listening from "../music/listening.js";
import type * as music_lyricLookups from "../music/lyricLookups.js";
import type * as music_lyrics from "../music/lyrics.js";
import type * as music_lyricsRevision from "../music/lyricsRevision.js";
import type * as music_merged from "../music/merged.js";
import type * as music_mixes from "../music/mixes.js";
import type * as music_order from "../music/order.js";
import type * as music_person from "../music/person.js";
import type * as music_personal from "../music/personal.js";
import type * as music_phased from "../music/phased.js";
import type * as music_picking from "../music/picking.js";
import type * as music_play from "../music/play.js";
import type * as music_playback from "../music/playback.js";
import type * as music_playlists from "../music/playlists.js";
import type * as music_present from "../music/present.js";
import type * as music_probe from "../music/probe.js";
import type * as music_purge from "../music/purge.js";
import type * as music_queue from "../music/queue.js";
import type * as music_reads from "../music/reads.js";
import type * as music_scanner from "../music/scanner.js";
import type * as music_tables from "../music/tables.js";
import type * as music_totals from "../music/totals.js";
import type * as music_tracks from "../music/tracks.js";
import type * as music_validators from "../music/validators.js";
import type * as music_write from "../music/write.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  "core/accounts/directory": typeof core_accounts_directory;
  "core/accounts/host": typeof core_accounts_host;
  "core/accounts/invites": typeof core_accounts_invites;
  "core/accounts/me": typeof core_accounts_me;
  "core/accounts/resetLinks": typeof core_accounts_resetLinks;
  "core/accounts/users": typeof core_accounts_users;
  "core/auth/apiKeys": typeof core_auth_apiKeys;
  "core/auth/caller": typeof core_auth_caller;
  "core/auth/deviceCodes": typeof core_auth_deviceCodes;
  "core/auth/deviceGrants": typeof core_auth_deviceGrants;
  "core/auth/flows": typeof core_auth_flows;
  "core/auth/passes": typeof core_auth_passes;
  "core/auth/password": typeof core_auth_password;
  "core/auth/sessions": typeof core_auth_sessions;
  "core/auth/store": typeof core_auth_store;
  "core/auth/sweep": typeof core_auth_sweep;
  "core/auth/tiles": typeof core_auth_tiles;
  "core/backups": typeof core_backups;
  "core/connect/facts": typeof core_connect_facts;
  "core/connect/model": typeof core_connect_model;
  "core/connect/playback": typeof core_connect_playback;
  "core/connect/player": typeof core_connect_player;
  "core/connect/targets": typeof core_connect_targets;
  "core/devices/approvals": typeof core_devices_approvals;
  "core/devices/deviceGrants": typeof core_devices_deviceGrants;
  "core/devices/facts": typeof core_devices_facts;
  "core/devices/picker": typeof core_devices_picker;
  "core/devices/registry": typeof core_devices_registry;
  "core/devices/tiles": typeof core_devices_tiles;
  "core/devices/unlockCodes": typeof core_devices_unlockCodes;
  "core/downloadSources": typeof core_downloadSources;
  "core/downloads": typeof core_downloads;
  "core/folderClaims": typeof core_folderClaims;
  "core/folders": typeof core_folders;
  "core/guests": typeof core_guests;
  "core/guests/access": typeof core_guests_access;
  "core/guests/facts": typeof core_guests_facts;
  "core/guests/links": typeof core_guests_links;
  "core/guests/model": typeof core_guests_model;
  "core/guests/standing": typeof core_guests_standing;
  "core/imports": typeof core_imports;
  "core/jobs": typeof core_jobs;
  "core/jobs/admin": typeof core_jobs_admin;
  "core/jobs/cleanup": typeof core_jobs_cleanup;
  "core/jobs/held": typeof core_jobs_held;
  "core/jobs/kinds": typeof core_jobs_kinds;
  "core/jobs/leases": typeof core_jobs_leases;
  "core/jobs/machine": typeof core_jobs_machine;
  "core/jobs/model": typeof core_jobs_model;
  "core/jobs/probe": typeof core_jobs_probe;
  "core/jobs/queue": typeof core_jobs_queue;
  "core/jobs/store": typeof core_jobs_store;
  "core/jobs/worker": typeof core_jobs_worker;
  "core/lib/counters": typeof core_lib_counters;
  "core/lib/deviceClock": typeof core_lib_deviceClock;
  "core/lib/errors": typeof core_lib_errors;
  "core/lib/inOrder": typeof core_lib_inOrder;
  "core/lib/names": typeof core_lib_names;
  "core/lib/paginate": typeof core_lib_paginate;
  "core/lib/passwords": typeof core_lib_passwords;
  "core/lib/rateLimit": typeof core_lib_rateLimit;
  "core/lib/secrets": typeof core_lib_secrets;
  "core/lib/serverFacing": typeof core_lib_serverFacing;
  "core/lib/sha256": typeof core_lib_sha256;
  "core/lib/usernames": typeof core_lib_usernames;
  "core/libraries": typeof core_libraries;
  "core/limitsProbe": typeof core_limitsProbe;
  "core/maintenance": typeof core_maintenance;
  "core/maintenanceProbe": typeof core_maintenanceProbe;
  "core/permissions/authorize": typeof core_permissions_authorize;
  "core/permissions/grants": typeof core_permissions_grants;
  "core/permissions/groups": typeof core_permissions_groups;
  "core/permissions/items": typeof core_permissions_items;
  "core/permissions/policy": typeof core_permissions_policy;
  "core/restrictions": typeof core_restrictions;
  "core/scans": typeof core_scans;
  "core/server": typeof core_server;
  "core/server/agents": typeof core_server_agents;
  "core/server/backups": typeof core_server_backups;
  "core/server/updates": typeof core_server_updates;
  "core/serverReport": typeof core_serverReport;
  "core/serverStatus": typeof core_serverStatus;
  "core/serviceProbe": typeof core_serviceProbe;
  "core/sessions": typeof core_sessions;
  "core/settings": typeof core_settings;
  "core/tickets": typeof core_tickets;
  "core/ticketsProbe": typeof core_ticketsProbe;
  "core/together": typeof core_together;
  "core/together/access": typeof core_together_access;
  "core/together/clock": typeof core_together_clock;
  "core/together/members": typeof core_together_members;
  "core/together/model": typeof core_together_model;
  "core/together/presence": typeof core_together_presence;
  "core/together/queue": typeof core_together_queue;
  "core/together/sessions": typeof core_together_sessions;
  "core/updateChecks": typeof core_updateChecks;
  "core/updateChecks/model": typeof core_updateChecks_model;
  crons: typeof crons;
  http: typeof http;
  "movies/access": typeof movies_access;
  "movies/artwork": typeof movies_artwork;
  "movies/bounds": typeof movies_bounds;
  "movies/browse": typeof movies_browse;
  "movies/budget": typeof movies_budget;
  "movies/catalog": typeof movies_catalog;
  "movies/collections": typeof movies_collections;
  "movies/credits": typeof movies_credits;
  "movies/files": typeof movies_files;
  "movies/fit": typeof movies_fit;
  "movies/history": typeof movies_history;
  "movies/historyProbe": typeof movies_historyProbe;
  "movies/imports": typeof movies_imports;
  "movies/items": typeof movies_items;
  "movies/matching": typeof movies_matching;
  "movies/membership": typeof movies_membership;
  "movies/metadata": typeof movies_metadata;
  "movies/myList": typeof movies_myList;
  "movies/newest": typeof movies_newest;
  "movies/people": typeof movies_people;
  "movies/play": typeof movies_play;
  "movies/playState": typeof movies_playState;
  "movies/playable": typeof movies_playable;
  "movies/playback": typeof movies_playback;
  "movies/present": typeof movies_present;
  "movies/probe": typeof movies_probe;
  "movies/purge": typeof movies_purge;
  "movies/reads": typeof movies_reads;
  "movies/rowsProbe": typeof movies_rowsProbe;
  "movies/scanner": typeof movies_scanner;
  "movies/tables": typeof movies_tables;
  "movies/titles": typeof movies_titles;
  "movies/totals": typeof movies_totals;
  "movies/trickplay": typeof movies_trickplay;
  "movies/trickplayState": typeof movies_trickplayState;
  "movies/validators": typeof movies_validators;
  "movies/viewing": typeof movies_viewing;
  "movies/viewings": typeof movies_viewings;
  "movies/write": typeof movies_write;
  "music/access": typeof music_access;
  "music/albums": typeof music_albums;
  "music/art": typeof music_art;
  "music/artists": typeof music_artists;
  "music/autoplay": typeof music_autoplay;
  "music/budget": typeof music_budget;
  "music/catalog": typeof music_catalog;
  "music/creditLedger": typeof music_creditLedger;
  "music/credits": typeof music_credits;
  "music/creditsProbe": typeof music_creditsProbe;
  "music/dependents": typeof music_dependents;
  "music/fit": typeof music_fit;
  "music/heat": typeof music_heat;
  "music/history": typeof music_history;
  "music/items": typeof music_items;
  "music/library": typeof music_library;
  "music/likes": typeof music_likes;
  "music/listening": typeof music_listening;
  "music/lyricLookups": typeof music_lyricLookups;
  "music/lyrics": typeof music_lyrics;
  "music/lyricsRevision": typeof music_lyricsRevision;
  "music/merged": typeof music_merged;
  "music/mixes": typeof music_mixes;
  "music/order": typeof music_order;
  "music/person": typeof music_person;
  "music/personal": typeof music_personal;
  "music/phased": typeof music_phased;
  "music/picking": typeof music_picking;
  "music/play": typeof music_play;
  "music/playback": typeof music_playback;
  "music/playlists": typeof music_playlists;
  "music/present": typeof music_present;
  "music/probe": typeof music_probe;
  "music/purge": typeof music_purge;
  "music/queue": typeof music_queue;
  "music/reads": typeof music_reads;
  "music/scanner": typeof music_scanner;
  "music/tables": typeof music_tables;
  "music/totals": typeof music_totals;
  "music/tracks": typeof music_tracks;
  "music/validators": typeof music_validators;
  "music/write": typeof music_write;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
