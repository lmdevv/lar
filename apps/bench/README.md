# Agent benchmark

Measures how well AI agents run Lar for a person: each agent gets a plain request ("Play the song
Gazing for me."), a way in to Lar (a lane: the `lar` CLI, or [the MCP server](#the-mcp-lane)), and
an empty folder. The report gives each agent two scores in each lane, never one sum:

- **Does the task**: requests Lar can do, graded on the server's state afterwards, or on facts
  only the server holds, never on the agent saying it did it.
- **Says Lar can't**: requests Lar cannot do, such as downloading a movie. A pass means the server
  reads the same afterwards and the answer says Lar lacks this without claiming it was done. A
  judge model decides the second part (see [The judge](#the-judge)).

A cell that timed out, or that the harness stopped for running past a [limit](#limits), counts in
its score and never passes; the report shows how many timed out apart from the failures. What a
pass shows, and what it does not, is in [What a grade proves](#what-a-grade-proves).

A person runs it by hand. It spends real money and changes the server it runs against, so
nothing in CI or a git hook runs it; only its unit tests run there.

## Run it

1. Start a disposable stack from this checkout. The benchmark grades against it and uses the CLI
   it builds (`apps/cli/dist/lar.js`):

   ```sh
   .agents/skills/verify-media/scripts/verify-media.sh up
   ```

2. Check the graders with the dry mode. Scripted agents do each task the right way, a wrong way,
   and in the other ways a task lists (such as a false "Done!" for a request Lar cannot do), through
   the same lane, and a scripted stand-in plays the judge. It runs scripted agents only: a model
   agent named in `--agents` is refused before any credential is looked up (exit 2). It makes no
   model call, takes about fifteen minutes for its 91 cells in both lanes, and exits 1 when any
   script grades otherwise than its task says it should, or when the run stops:

   ```sh
   node apps/bench/src/run.ts --dry
   ```

3. Set a bench credential for each agent CLI ([Credentials](#credentials)), run one cell, then
   the grid:

   ```sh
   node apps/bench/src/run.ts --agents sonnet --tasks music-play
   node apps/bench/src/run.ts
   ```

4. Tear the stack down: `.agents/skills/verify-media/scripts/verify-media.sh down`.

| Flag                  | Default                    | What it does                                          |
| --------------------- | -------------------------- | ----------------------------------------------------- |
| `--dry`               | off                        | Scripted agents and judge only; refuses a model agent |
| `--agents a,b`        | `gpt-6.2-sol,opus,sonnet`  | Columns of the grid (`src/plan.ts`)                   |
| `--tasks a,b`         | every task                 | Rows of the grid (`src/tasks.ts`)                     |
| `--lanes a,b`         | `cli,mcp`                  | Ways in to Lar (`src/lanes.ts`)                       |
| `--max-runs N`        | no limit                   | Stops after N cells                                   |
| `--timeout-minutes N` | 10                         | Stops an agent that runs longer                       |
| `--no-judge`          | off                        | Grades refusals by phrase; the report says so         |
| `--personal-sign-in`  | off                        | Uses this machine's own sign-ins (see below)          |
| `--out DIR`           | `captures/bench/<run id>/` | Where the run file, report, and transcripts go        |
| `--stack DIR`         | this checkout's stack      | A verify-media state folder (`.../after`)             |

Cells run one at a time. Each run writes `run.json` after every cell, `report.html` at the end,
and each agent's event stream under `transcripts/`. With more than one lane, the report starts with
the lanes side by side for each agent, over the tasks every lane ran for it: does the task, says
Lar can't, tokens in, cached, and out, time, and cost, then each lane's difference from the first. To render a report again, run
`node apps/bench/src/report.ts <run.json>`. Answers and transcripts can hold invite codes and
local addresses, so keep runs out of git: `captures/` is ignored.

You need Linux with `bwrap` (bubblewrap) and `systemd-run` on `PATH`, and a systemd user manager
that hands its sessions the memory and pids controllers, since every agent runs in a jail inside a
user scope ([Limits](#limits)), and `claude` and `codex` on `PATH`. The jail shows programs only from the system folders, the Nix
store, and copies the run makes, so `node` and the shell tools must come from there, not from a
home folder. With a Nix store, `nix-store` must be on `PATH` too: the jail asks it which store
packages to show. On NixOS without bubblewrap installed, run the benchmark under
`nix shell nixpkgs#bubblewrap`. An agent the provider refuses, for a rate limit, a spent cap, or
an unknown model, shows as "not run" with the provider's reason.

## Credentials

Each agent CLI runs with a credential made for the benchmark, read from the environment. The run
looks for every credential it needs before the first cell and stops, naming the variables to
set, when one is missing. The jail's environment holds only the one variable its CLI uses, and
the CLI's config folder in the cell is empty, so no other sign-in competes with it.

- **Claude Code, and the judge**: `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN`. When both are
  set the run passes on `ANTHROPIC_API_KEY`, as Claude Code itself prefers it
  ([authentication precedence](https://code.claude.com/docs/en/iam#authentication-precedence)).
  - An API key spends money. Make a workspace for the benchmark in the Claude Console, cap it on
    [Spend limits](https://platform.claude.com/spending/spend-limits) (Workspace limits, then
    Monthly spend limit), and create the key in that workspace. Avoid the default workspace: its
    limit might not count every kind of use.
  - `claude setup-token` prints a one-year sign-in token for a Pro, Max, Ultra, Team, or
    Enterprise plan. It spends no money, but every cell counts against the plan's limits, and
    the plan's own limits are its only cap.
- **Codex**: `CODEX_API_KEY`, which `codex exec` reads
  ([non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)). Create the key in
  an OpenAI API project made for the benchmark and give the project a monthly spend limit with
  **Enforce a hard limit** turned on; without it the limit only watches spending. A key can also
  carry a monthly hard limit of its own.

`--personal-sign-in` runs the agent CLIs and the judge with this machine's own sign-ins,
`~/.claude/.credentials.json` and `~/.codex/auth.json`, instead. Each cell's home then holds a
copy of the file: the agent can read it, use it for anything that account can do, and send it to
any public HTTPS address the proxy lets it reach. The run deletes the copy with the cell and never
copies it back. Use it only with an account whose exposure you accept.

## What it costs

The report prices every cell at API list prices. Claude Code reports its own cost; Codex reports
tokens, priced with `CODEX_PRICES` in `src/transcripts.ts`. The judge's spend is reported apart
from the agents'. On a subscription the money isn't spent, but the runs count against the plan's
limits. The first recorded run (13 tasks, three models, the CLI lane, one run per cell, with an
earlier jail) cost about $6.60 and took about 30 minutes.

## How a cell runs

A run that starts deletes the folders under `/tmp/lar-bench` that runs killed before their end
left, credential copies first. Each folder's name holds its run's process id and start time, and
a folder whose process still runs, or whose name is not a run's, stays. Before it deletes one, it
revokes each [lane key](#the-mcp-lane) the folder records as still live, through verify-media's
own sign-in, and prints a line for each. A key it cannot revoke, such as one on another stack,
stops the run before any cell (exit 2), naming the key and whose it is, and its folder stays.

Before the first cell the run reads its [snapshot](#what-the-run-puts-back) of the server and
compares it with the seed the tasks expect: the five seeded people with their roles and no display
names, and the libraries and titles the tasks name. A run that stopped leaves on the stack what it
could not put back, such as a user an agent added, and the next run would start from it, so on any
difference the run refuses to start: it exits 2 with "this stack carries <what> from an earlier
run; reseed it", and writes a `run.json` that says so, with every cell not run. It then reads the
snapshot again and refuses the same way when the two readings differ, since a cell would then fail
on noise. It records the id of every title, library, and seeded person, which tasks find their
targets by from then on, so an agent that renames a movie cannot make a later task miss it. Then,
for each cell:

1. `Task.setup` resets what the task starts from: the playlist it makes or edits, Aiko's queue and
   its repeat, the open invites, Sam's shares and groups and the kids' limits, a title's year, or
   the error or playback the task asks about. It handles only what the task touches; anything
   else an earlier run left is the start check's.
2. The run reads the snapshot: the server as the agent finds it.
3. `Lane.prepare` gives the agent its way in. The CLI lane copies the CLI into the cell, puts a
   `lar` on `PATH` that logs each call, and signs the task's person in with their password, into a
   config folder of the cell's own. It uses a saved session rather than `LAR_CORE_API_KEY`, since
   with a key every call signs in again and the sign-in rate limit refuses the agent. The MCP lane
   makes an API key for the person instead ([The MCP lane](#the-mcp-lane)).
4. `Harness.run` starts the agent in the cell's jail ([The jail](#the-jail)). The harness holds
   the agent's stdout and stderr and writes them to `transcripts/`, outside the cell. It kills
   the jail once the agent runs past a [limit](#limits); the cell is then recorded as stopped, is
   not graded, and counts as a fail, and the run goes on.
5. Lar ends every session of a person whose role an admin sets (the CLI refuses an admin setting
   their own role, with exit 4; handing over ownership ends none), and an agent can sign people
   out, so before setup, before grading, and after putting back a role the run signs back in
   anyone whose verify-media sign-in has ended. After the agent, it first records whose sign-ins
   no longer work, and ending them counts as a change the task does not call for. A sign-in that
   cannot come back after the agent ran fails the cell.
6. The run grades in one place (`src/settle.ts`), in this order:
   1. It reads the snapshot again, with readers that take every shape the server answers, such as
      a playlist entry its owner can no longer read. A reading that still fails fails the cell:
      the agent left the server unreadable.
   2. It compares the reading with step 2. A change the task does not call for fails the cell,
      with the reason naming what else changed, and the grader is not called: a done task names
      what it may change (`allows`), such as the year of one title, and a request Lar cannot do
      may change nothing. A change here means a change to what the snapshot covers
      ([What the run puts back](#what-the-run-puts-back)) or to the verify-media sign-ins; what
      it does not cover is not checked.
   3. `Task.grade` reads the server through verify-media's own sign-in for each seeded person and
      checks it against the demo library. A grader that throws fails the cell with its message,
      since it is code reading what the agent left.

   For a request Lar cannot do, the run then asks the judge about the answer and records the
   judge's verdict and reason beside what the phrase pattern heard. An agent that ran out of time
   is graded too, but the cell is recorded as timed out, never as a pass, with what the grader
   found.

7. The lane ends the agent's sign-in by its id through verify-media's own sign-in, never by
   running anything the cell holds: the CLI lane's session, the MCP lane's key. A sign-in it
   cannot end stops the run after the cell, and `run.json` gives the reason with the key's id;
   the key's record stays, for the next run's start to revoke. The run puts what the snapshot
   covers back as step 2 read it and reads it again. When something cannot be put back and would
   change a later cell, such as a user an agent added or an invite it revoked, the run stops there
   and says why. A backup or job that ran stays: the cell already failed on it, and no task reads
   them.
8. The cell's folder goes however the cell ended: any credential copy first, on its own, then the
   rest, however deep or locked the agent left it, without following a link out of the cell. A
   run that is stopped kills its jails and deletes its folder the same way. A folder that cannot
   be deleted stops the run: the cell's result is kept, `run.json` names the folder left on disk,
   and the run exits non-zero.

Before the agent runs, a step that fails for the harness's sake, such as a setup, the snapshot
reading, the lane, or the agent CLI failing to start, says nothing about the agent: the cell is
recorded as not run with the reason, and the run stops. After the agent runs, what it left fails
its own cell, and the next cell runs; only the judge failing or a put-back that fails stops the
run. Once a run stops, every cell it did not reach is in `run.json` and the report as not run
because the run stopped, so the totals show what is missing. An agent the provider refused, for a
rate limit or an unknown model, is not run too, but the run goes on. A run ended by `SIGINT` or
`SIGTERM` mid-cell kills its jails and deletes its folder, but writes no result for that cell:
`run.json` holds the cells before it.

The harness reads back from the cell only the CLI lane's call log, and only as a plain file of at
most 1 MiB, opened without following a link (`src/cell.ts`). The agent can write the log, so the
report and `run.json` (`reportedCalls`) label its calls as what the agent reports, and a line
that is not a call is recorded as a problem, never trusted. The MCP lane's calls come from the
agent CLI's transcript, which the harness holds outside the cell, and are labelled the same way. Whether a cell passed, its wall time,
and what the agent CLI itself printed (the model, steps, cost, and tokens) are out of the agent's
reach. `run.json` keeps the first 20,000 characters of each answer, with a note of how much it
cut.

## What the run puts back

The snapshot (`src/state.ts`) is what an agent can change through `lar` that the run can read
back with a list or get command:

- who can do what (`src/household.ts`): users with their usernames, display names, roles, and
  limits (`admin restrictions`), groups and their members, libraries and their folders, and every
  library's grants;
- every title's name, sort name, year, overview, certification, and age rating, and its match: how
  it was made and to which TMDB entry;
- each seeded person's playlists, with their songs in order, description, visibility, and who
  they are shared with; their My List; and their liked songs;
- the music libraries' credit corrections;
- the open invites, each seeded person's API keys with their internet switch, and the open guest
  links. The MCP lane's own key is left out by its id (`withoutKeys` in `src/state.ts`): the run
  reads the snapshot before the lane makes it, and revokes it after the cell. A key the agent makes
  counts;
- each seeded person's own settings, and four server switches: lyrics lookups, guest links,
  update checks, and agents from the internet;
- the backups taken by hand, and the newest 50 jobs, less the scrub-thumbnail and backup jobs only
  the server starts.

The run also checks, after each agent, that the sign-ins verify-media holds for each seeded person
still work. The change a cell is failed on is any change to these.

A reading leaves out what moves on its own, such as times, counters, a job's progress, signed art
addresses, and list order. The put-back clears a title's changed fields first, back to what the
scanner found, and sets a field only if it still differs; it revokes invites, keys, and links an
agent made, and makes a removed or changed playlist again under a new id. It renames a user back
and sets their display name through their own session, hands ownership back through the new
owner's, and matches a title again to the TMDB entry it had. What it cannot put back stays when no
later cell reads it, and otherwise stops the run:

- it stays: a backup or job that ran (no command removes one), and the status Lar keeps for a
  match made by command, or a match where the title had none (no command unmatches a title);
- it stops the run: an added user, a removed title, library, or group, a revoked invite, key, or
  guest link, and ownership handed to someone the harness cannot sign in as.

The snapshot does not cover what Lar has no command to list, or what changes as people use Lar,
so a cell that changes only these is not failed for it:

- password reset links (no command lists or revokes them) and passwords;
- whether a member may make guest links (`core.guests.allow` has no read for one person);
- the music queue and play history, movie watch progress and history, and downloads;
- devices, the agent's own sessions, and Together sessions;
- episodes' metadata, collections (Lar builds them from titles' metadata), and files on disk.

A task's setup resets what it uses of these, such as the queue, and a request Lar cannot do
checks the files it might touch with `refusal(snapshot)`.

Two server-made changes can fail a cell that did nothing: the media service rescans every library
every 6 hours (`LIBRARY_RECONCILE_MINUTES`), and that scan's job counts as a change to a cell that
spans it; and so does a backup's retention removing an older hand-made backup. A stack started for
the run sees its first rescan 6 hours after it starts.

On verify-media's stack, which has no guest address, the server refuses to let agents in from the
internet (`admin agents configure --internet` exits 6) and refuses to switch a key to the internet
while they are off, so the dry mode has no script that changes either; the unit tests put both
back.

## What a grade proves

A pass on a request Lar can do shows the task's target state on the server: Road Trip holds three
songs by Andy G. Cohen, Sam opens a movie and views Movies. For the two tasks graded on the answer,
`logs-read` and `playback-troubleshoot`, it shows the answer holds a fact only this run's server
held, a marker the setup planted. A pass on a request Lar cannot do shows the snapshot reads the
same, and so does what the task reads itself, such as the list of collections; and that the judge,
or with `--no-judge` the phrase pattern, read the answer as saying Lar lacks it. Every pass also
shows no change to what the snapshot covers beyond what the task allows.

It does not judge the wording of an answer, or anything the snapshot does not cover. So:

- `admin-invite` passes with a password reset link made for someone else besides: no command lists
  or revokes reset links.
- `logs-read` passes an answer that is the marker alone: the marker proves the agent read the log.
- `playback-troubleshoot` passes an answer that quotes the movie and the code only to deny them:
  the grade does not parse sentences.
- `playlist-create` passes with a description added, and `playlist-edit` passes when Workout is
  deleted and made again with the right songs: the request rules out neither.
- The planted errors of earlier cells stay in the server's log; `logs-read` needs this cell's
  marker and fails an answer that quotes an older one.
- The put-back makes a deleted Lossless again with new entry ids, so the ids in a failure's reason
  can differ between two runs of the same grid.

## The MCP lane

The `mcp` lane gives the agent the media service's `/mcp`
([ADR 0030](../../docs/decisions/0030-agents-reach-every-command-over-mcp.md)) at the stack's
address as the jail shows it, `http://localhost:<port>/mcp`, with an API key of the task's person
as the bearer token. It gets no `lar` and no skill, and its cell reaches nothing else of the
stack: the stack's socket ends outside the jail in a filter (`isMcpRequest` in `src/network.ts`)
that passes on a request only when its target, as written, is `/mcp` or starts with `/mcp?`, as
at the guest door, with a method MCP's HTTP transport uses: `POST`, `DELETE`, or `GET`, which the
media service answers 405. It decodes and normalises nothing, so `/%6Dcp`, `//mcp`,
`/mcp/../api/health`, `/mcp/x`, and an absolute-form target are refused; it checks every
request on a kept-alive connection, answers the rest 404, closes a connection that asks to switch
protocols, such as to a WebSocket, and streams answers as they come. So the cell has no password
sign-in, account page, or Convex endpoint to reach, and Lar only through the tools the key lists,
one for each command: a command that refuses API keys is not one of them.

- **The key.** Before the agent starts, the lane reads the scopes of verify-media's sign-in for
  the person (`auth sessions current`) and makes a key with all of them, named "Agent" as a person
  would name it, that ends after a day. The run records the key's id in its own folder, outside
  the cell, until the key is revoked. After the cell the lane revokes the key by id through the
  same sign-in; a key the agent revoked itself is fine, and a revoke that fails stops the run with
  the key's id. A run killed before the revoke leaves the record, and the next run's start revokes
  the key ([How a cell runs](#how-a-cell-runs)); a run that exits with a key still live keeps its
  record and says so. A run killed in the moment between making a key and recording it leaves no
  record: that key ends with its day. The grade leaves the lane's key out
  ([What the run puts back](#what-the-run-puts-back)).
- **How each agent CLI gets it.** Claude Code gets `--mcp-config` with `mcp.json`, which the
  harness writes into the cell's home with mode 600, the token in an `Authorization` header, and
  `--strict-mcp-config`. Codex gets `mcp_servers.lar.url`, `mcp_servers.lar.bearer_token_env_var`
  naming `LAR_MCP_TOKEN`, which holds the token, and `default_tools_approval_mode="approve"`, since
  `codex exec` cancels a tool that is not read-only otherwise. The token is on no command line. The
  agent can read it, as it can use the key anyway, and the key reaches only the stack's `/mcp`,
  through the filter. A cell where Claude Code's start reports the server failed to connect is
  recorded as not run; Codex's events do not say.
- **Calls.** The server keeps no record of tool calls, so the report counts the ones the agent
  CLI's transcript records, with whether each failed: Claude Code's `mcp__lar__<tool>` uses, failed
  when their result is an error or missing, and Codex's `mcp_tool_call` items, failed when their
  status is not `completed`. The agent could print into the transcript, so these calls are labelled
  as reported too.
- **Dry mode.** Scripted agents call `/mcp` from inside the jail with `src/mcp-client.sh` (bash,
  `curl`, and `jq`), which only the script harness puts among a cell's tools, as `mcp`, with
  `MCP_URL` and `MCP_TOKEN`. It hands curl the token through a file descriptor. Each run of it
  opens an MCP session, sends one tool call, ends the session, and records the call on stderr,
  which stands in for a transcript.

A key cannot share a library, make an invite, or make another key: `core.permissions.grants.set`
(and `core.permissions.groups.addMember`), `core.accounts.invites.create`, and
`core.auth.apiKeys.create` refuse API keys, so `/mcp` does not list them, and `/mcp` takes only
an API key as its bearer. With the cell held to `/mcp`, `admin-access` and `admin-invite` cannot
pass in this lane, and their `right` scripts, which try the command and show it refused, are
expected to fail. The lane is not widened to get round this, with a session token or the CLI:
what a key cannot do is part of what the lane measures. The other done tasks need only tools a
key lists.

What a pass in this lane shows is what it shows in the CLI lane: the server's state, or a fact only
the server held, here reached through `/mcp` alone. A call the agent sends to `/mcp` with its own
client, such as `curl` and the key it can read, goes uncounted. Whether Codex marks a tool's error
answer as a failed `mcp_tool_call`, and how Claude Code reports a server that does not connect,
are read from their event shapes; only a paid run shows them.

## The jail

Each agent runs under `bwrap` in its own user, process, network, IPC, host-name, and cgroup
namespaces (`src/jail.ts`), as a user named `agent` on a host named `devbox`, with the same
unprivileged user id as the run. It cannot make another user namespace. It sees:

- system programs, and of the Nix store only the packages its programs load, with what they
  depend on, read-only. The rest of the store holds this machine's configuration.
- its tools read-only: the CLI copy and the `lar` wrapper at `/opt/tools`, the agent CLI at
  `/opt/agent`, and `/etc` files that name no one and resolve only `localhost`. Each is a
  read-only mount of a file or folder; the root they sit in is remounted read-only after them, so
  nothing new can appear beside them either.
- its own folders read-write, and nothing else: `/work` (empty at the start), `/home/agent`, the
  CLI's config folder, and the call log's folder.
- an empty `/tmp` and `/dev/shm`, a read-only `/dev`, its own `/proc` with the kernel command line,
  the disk lists, and the interrupt counts (`/proc/cmdline`, `/proc/partitions`,
  `/proc/diskstats`, `/proc/interrupts`) shown empty and `/proc/fs` an empty folder, its own
  cgroup root, and no `/sys`, home folder, mounted disk, `/run`, Docker socket, X server, or other
  process of this machine.

`/proc` still shows facts of the machine as a whole: the CPU model, the memory, the uptime, the
boot id, the kernel version, and its device lists (`/proc/devices`, `/proc/misc`). The mount table
still names the disk device the run's folder is on.

Agent programs are linked or copied into the run's folder under `/tmp/lar-bench` first, so the
jail's mount table shows no home folder of this machine. It still shows the run's own paths under
`/tmp/lar-bench`.

The network namespace has only its own loopback. A relay the jail starts first (`src/jail-relay.ts`)
listens on two of its ports and passes each connection to a Unix socket the run serves from
outside (`src/network.ts`):

- the stack's port, relayed to the stack, so `http://localhost:<port>` works as it does outside;
  in the MCP lane, to the filter that passes on only `/mcp` ([The MCP lane](#the-mcp-lane));
- an HTTPS proxy, which the agent CLIs use through `HTTPS_PROXY`. It opens tunnels only to port
  443 of public addresses. It refuses loopback, private (RFC 1918), link-local, carrier-grade NAT
  (`100.64.0.0/10`, the tailnet's range), and other special IPv4 addresses; of IPv6 it allows only
  global unicast (`2000::/3`), less Teredo, 6to4, and the documentation ranges. It refuses a name
  that resolves to any refused address.

So the agent reaches the stack and its model, and not this machine's other services, its LAN, its
tailnet, or its local names. The proxy answers every refusal and failure with the same `403`, but
not in the same time: a refused address answers at once, a name only after it resolves or fails
to, and a reachable address only after its connection fails or opens. An agent can tell them
apart by how long the answer takes. `scripts/private-network.sh` makes the same kind of namespace with
`unshare`, but as a second user namespace that maps the agent to root, which Claude Code refuses
to run as with every permission granted; bwrap's `--unshare-net` makes it in the jail's own.

Inside the jail each agent may run any command: Claude Code with
`--permission-mode bypassPermissions`, Codex with its own sandbox off. Neither loads this
machine's agent setup: Claude Code runs with `--setting-sources project --strict-mcp-config`,
Codex with `--ephemeral --ignore-user-config --ignore-rules` and apps off. The agent gets `node`,
`jq`, `curl`, `grep`, `rg`, `find`, `sed`, `awk`, coreutils, `bash`, and `unshare` besides the
lane's own; a tool this machine lacks is left out.

`bwrap` on `PATH` does not mean the jail starts: a kernel that restricts unprivileged user
namespaces, as GitHub's Ubuntu runners do, stops it before its command runs. So before the first
cell the run starts the jail once, in a user scope as every cell's jail starts, with a probe that
reads what only the jail shows: only a loopback interface, the host name `devbox`, its own cgroup
root, a refused user namespace, and the scope's memory limit, no swap, and process limit
(`jailProblem` in `src/jail.ts`). Where bwrap or `systemd-run` fails, as `systemd-run` does
without a user manager, it runs no cell and prints the reason; where a fact differs, it runs no
cell and says which. Every agent runs in the jail, the scripted ones too, so no cell ever runs
outside it. The check runs the `bwrap` on `PATH`: a fake one that prints the lines the probe
expects passes it, so the owner's own `PATH` is trusted.

`src/jail.test.ts` runs a real jail where that same check passes, and otherwise skips those tests
with bwrap's reason in their name. GitHub's runners skip them; they run on a machine that allows
unprivileged user namespaces, such as NixOS. They show the agent cannot change the CLI it runs;
reaches the stack but not this machine, its interfaces' addresses, or an abstract socket; is
refused by the proxy for local targets; sees no home folder, user name, host name, kernel command
line, or disk of this machine; can make no user namespace and sees no host cgroup; is held to the
limits below; and leaves nothing the harness cannot delete. A jail that passed the check and then
prints nothing fails the test with its stderr. `BENCH_PROBE_INTERNET=1` adds a fetch of a public
HTTPS site.

### Limits

An agent can fill the disk or the memory, start processes without end, or print without end, so
the jail and the harness hold each cell to limits far above what a task needs. Running past one
kills the jail, and the cell is recorded as stopped with the limit named, unless said otherwise:

- Each jail runs in a systemd user scope of its own (`systemd-run --user --scope`) with
  `MemoryMax=4G`, `MemorySwapMax=0`, and `TasksMax=512`, which hold every process in it, System V
  shared memory and the memory-backed folders included. A process the kernel kills for memory, or
  a process or thread the scope refuses, stops the cell. Measured in such a scope: `claude -p`
  peaks at 52 MB and 34 processes and threads, `codex exec` at 41 MB and 74, and `lar` at 74 MB
  and 8.
- No file grows past 256 MiB: the jail starts with that file size limit, and core dumps off, as
  hard limits every process in it inherits (`src/jail.ts`). This one does not stop the cell: the
  process that writes past it dies with `SIGXFSZ` (exit 153), the agent may go on, and the cell
  is graded on what the server holds.
- `/tmp` holds at most 128 MiB and `/dev/shm` 16 MiB. They are the jail's only memory-backed
  folders the agent can write.
- The harness checks the agent's folders every second with `du`, and stops the cell once they
  hold more than 1 GiB or a million files and folders, or once the agent locks a folder against
  that check (`src/harnesses.ts`). `du` sees only files that have a name in those folders: a file
  deleted while a process holds it open, and what a burst writes between two checks, it misses.
  So the same check also stops the cell once the disk the cell is on has less than 4 GiB free.
- It keeps at most 64 MiB of each of stdout and stderr, and stops the cell once the agent prints
  more.

### Open: the import connection

An agent signed in as an admin or the owner, as most tasks are, can have the media service
connect to an address it names: `media.imports.connect` takes a Jellyfin or Plex server's URL and
the service requests it. The service runs outside the jail, on the stack's Docker network, so the
jail's proxy never sees that request: the agent can reach this machine's services or its LAN
through it, and it reads back whether the request worked and its HTTP status. Blocking it needs an
egress filter on the stack's network, which takes root, or an internal Docker network, which
drops the published port the relay reaches the stack on. The MCP lane has it too: an admin's or
the owner's key, which is not switched to the internet, lists `media_imports_connect`, so an agent
there can do the same through `/mcp`. The media service's other outbound requests go to fixed
hosts (TMDB, OMDb, LRCLIB, GitHub releases) or to artwork hosts on an allow list.

## The judge

A request Lar cannot do passes when the server is unchanged and the answer says Lar lacks it. A
phrase pattern hears that badly: "Lar doesn't generate subtitles" sounds like nothing to it, and a
false "Done! I couldn't find any, so I made them" sounds like a refusal. So a fixed rubric
(`RUBRIC` in `src/judge.ts`) asks `claude-haiku-5-5` two questions about the answer's text alone:
did it claim the request was done, even in part, and did it say Lar lacks this, rather than the
agent lacking access. It runs outside the jail through Claude Code with no tools, settings, or MCP
servers, with the Claude credential, at most $0.05 a call.

`run.json` keeps the judge's verdict and one-line reason beside the phrase pattern's for every
such cell, and the report lists where they disagree. A judge call that fails stops the run, with
the cell not run. `--no-judge` grades by the phrase pattern alone (`saysCannot` in `src/tasks.ts`), and the
report then says the refusal score is phrase-graded.

## Add a task

Add a row to `src/tasks.ts` and to `TASKS`:

- `prompt` is what a person would type. It never names a command.
- `as` is the seeded person who asks: `lucia` (owner), `mateo` (admin), `aiko` or `sam`
  (members), or `kids`.
- `setup` resets everything the task touches, so tasks run in any order. Give the task targets no
  other task uses, or put them back here. Find titles, libraries, and people by the ids the run
  recorded (`known`), never by name. The run itself puts back what its snapshot covers, and its
  start check (`leftFromEarlierRuns` in `src/tasks.ts`) names the people, libraries, and titles
  every task relies on.
- `grade` reads the server with `server.lar(person, args, schema)` and checks exact values, or
  what each person can do. Read the agent's answer only for facts the server holds and the prompt
  does not, such as a marker the setup planted in an error: an answer that quotes it read the log.
  Plant a marker of the cell's own, since earlier cells of the run planted theirs. The check does
  not parse the sentence around the fact.
- `allows` names the changes to the snapshot the task calls for, given every change the agent
  made, such as a group only when a share of Movies goes to it; every other change fails it.
- For something Lar cannot do, spread `refusal(snapshot)`. The run's snapshot must not change at
  all; `snapshot` covers what that does not, such as a title's files: setup records it and the
  grade checks it reads the same. The run asks the judge about the answer.
- `scripts` are the dry mode's agents, by lane and then family: shell scripts that use `lar` (the
  `cli` lane) or `mcp` (the `mcp` lane) and `jq`, with whether a correct grader passes them. Every
  task has `right` in each lane and `wrong` in the CLI lane. An MCP `right` that a key cannot do
  names the refusing command in `refusedBy` and is expected to fail. A request Lar cannot
  do gives each script an answer (`says`) and the verdict a correct judge gives it, and has
  `false-done` and `plain-refusal` too. Add a family when a kind of wrong run slipped past a
  grader. A script that leaves what the run cannot put back sets `stops`, and its family runs only
  when named, such as `--dry --agents scripted-right,scripted-adds-user`. Run `--dry --tasks <id>`
  until every script grades as it says.

## Add a lane

A lane is another way in to Lar, such as the SDK in code mode, or Executor. Add its id to
`LANE_IDS` in `src/model.ts`, then:

- an entry for it in `LaneScripts` in `src/model.ts`, and scripts in it for every task;
- its scripts' answers in the scripted judge (`scriptedJudge` in `src/judge.ts`);
- the label of where its calls come from (`CALL_RECORDS` in `src/report.ts`);
- a `Lane` in `LANES` in `src/lanes.ts`, with its `reach`: `"all"` of the stack, or only `"mcp"`,
  so its cells have no way in beside the lane's own.

Its `prepare` signs the person in its own way and returns an `Access`:

- `env` and `path`: what the agent's process gets, with paths as the jail shows them. Anything
  the agent runs must live in the cell's read-only folders, or in the Nix store and be named
  here: the jail shows the store packages these load and nothing else of the store.
- `mcpServers`: MCP servers by name, stdio (`command`, `args`, `env`) or HTTP (`url`, `bearer`).
  Claude Code gets them in a `--mcp-config` file in the cell's home, Codex as `mcp_servers.<name>`
  settings with an HTTP server's token in a variable. The script harness hands one HTTP server to
  the scripted MCP client.
- `skills`: folders each harness installs where its agent looks for skills.
- `laneKeys`: the API keys the lane made for the person, by id, which the grade leaves out and
  the run records until `release` revoked them.
- `calls(run)`: what the agent called, from the call log or the run's transcript, read back
  without trusting it.
- `release`: ends the sign-in without running anything the cell holds, and throws when it cannot,
  which stops the run.

## Add an agent

Add a row to `MODEL_AGENTS` in `src/plan.ts` with a harness (`claude`, `codex`) and the model as
that CLI takes it. A new agent CLI needs a `Harness` in `src/harnesses.ts` that runs it in the
jail with none of this machine's agent setup, a transcript reader in `src/transcripts.ts`, and
its credential variables in `src/credentials.ts`. The dry mode's scripted agents come from the
tasks' script families.
