#!/usr/bin/env bash
# The dry mode's MCP client. The MCP lane's scripted agents call /mcp with it from inside the jail
# over Streamable HTTP, as an agent's own client would: each run opens an MCP session, sends one
# request, and ends the session. The runner puts it only in a scripted agent's cell, as `mcp` among
# the cell's tools, so an agent from a file never has it. It needs bash, curl, and jq, which the
# jail shows.
#
#   mcp <tool> [<arguments as a JSON object>]   prints the tool's answer, JSON text
#   mcp --tools                                  prints the tools the key lists, one a line
#
# It reads the server's address from LAR_MCP_URL and the bearer token from LAR_MCP_TOKEN, which it
# hands curl through a file descriptor, never on a command line. A tool that answers an error, or
# that the server does not offer, prints the error to stderr and exits 1; anything else that fails
# exits 2. Each tool call writes one line to stderr for the run's record of calls:
# `bench-mcp-call ` and the call as {"tool","failed"} (`readScriptCalls` in wire.ts).
set -uo pipefail

fail() {
  printf 'mcp: %s\n' "$1" >&2
  exit 2
}

if [[ -z "${LAR_MCP_URL:-}" || -z "${LAR_MCP_TOKEN:-}" || $# -lt 1 ]]; then
  printf 'usage: mcp <tool> [<arguments JSON>] | mcp --tools\n' >&2
  exit 2
fi

dir=$(mktemp -d) || fail "could not make a temporary folder"
trap 'rm -r "$dir"' EXIT

session=""
protocol=""

# send <method> [<body>]: the response's body in $dir/body and its headers in $dir/headers.
send() {
  local extra=()

  [[ -n "$session" ]] && extra+=(-H "mcp-session-id: $session")
  [[ -n "$protocol" ]] && extra+=(-H "mcp-protocol-version: $protocol")
  [[ -n "${2:-}" ]] && extra+=(--data-binary "$2")

  local status
  status=$(curl -sS -X "$1" -o "$dir/body" -D "$dir/headers" -w '%{http_code}' \
    -K <(printf 'header = "authorization: Bearer %s"\n' "$LAR_MCP_TOKEN") \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    "${extra[@]}" "$LAR_MCP_URL") || fail "could not reach $LAR_MCP_URL"

  [[ "$status" == 2* ]] || fail "/mcp answered $status: $(cat "$dir/body")"
}

# header <name>: a response header's value from the last response.
header() {
  grep -i "^$1:" "$dir/headers" | head -n 1 | cut -d: -f2- | tr -d ' \r'
}

# request <id> <method> <params JSON>: the JSON-RPC answer to the request, as one line in
# $dir/answer, from a JSON body or from server-sent events.
request() {
  local body
  body=$(jq -nc --argjson id "$1" --arg method "$2" --argjson params "$3" \
    '{jsonrpc: "2.0", id: $id, method: $method, params: $params}') || fail "the arguments are not a JSON object"

  send POST "$body"

  [[ -n "$session" ]] || session=$(header mcp-session-id)

  if header content-type | grep -qi '^text/event-stream'; then
    sed -n 's/^data: \{0,1\}//p' "$dir/body"
  else
    cat "$dir/body"
  fi | jq -c --argjson id "$1" 'select(.id == $id)' > "$dir/answer" || fail "the server's answer is not JSON"

  [[ -s "$dir/answer" ]] || fail "the server sent no answer to request $1"
}

# record <tool> <failed>: the harness's record of one call.
record() {
  printf 'bench-mcp-call %s\n' "$(jq -nc --arg tool "$1" --argjson failed "$2" '{tool: $tool, failed: $failed}')" >&2
}

request 1 initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"bench-script","version":"1"}}'
protocol=$(jq -r '.result.protocolVersion // empty' "$dir/answer")
[[ -n "$protocol" ]] || fail "the server did not start a session"
send POST '{"jsonrpc":"2.0","method":"notifications/initialized"}'

code=0

if [[ "$1" == "--tools" ]]; then
  cursor=null
  id=2

  while :; do
    request "$id" tools/list "$(jq -nc --argjson cursor "$cursor" 'if $cursor == null then {} else {cursor: $cursor} end')"
    jq -r '.result.tools[].name' "$dir/answer" || fail "the server listed no tools"
    cursor=$(jq -c '.result.nextCursor // null' "$dir/answer")
    [[ "$cursor" == null ]] && break
    id=$((id + 1))
  done
else
  arguments=${2:-'{}'}
  request 2 tools/call "$(jq -nc --arg name "$1" --argjson arguments "$arguments" '{name: $name, arguments: $arguments}')"

  if jq -e 'has("error")' "$dir/answer" > /dev/null; then
    record "$1" true
    jq -c '{error: {code: .error.code, message: .error.message}}' "$dir/answer" >&2
    code=1
  elif jq -e '.result.isError == true' "$dir/answer" > /dev/null; then
    record "$1" true
    jq -r '[.result.content[]? | .text // empty] | join("\n")' "$dir/answer" >&2
    code=1
  else
    record "$1" false
    jq -r '[.result.content[]? | .text // empty] | join("\n")' "$dir/answer"
  fi
fi

# A call that ended the key's core session, such as signing out everywhere, ends its MCP sessions
# too, and the server keeps a few per key anyway, so a session it no longer holds is fine.
(send DELETE) > /dev/null 2>&1 || true

exit "$code"
