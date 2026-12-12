#!/usr/bin/env bash
# The agent walk-through for build order 025a: two agents, each its own
# process with its own home directory and its own credential file, make
# whole changes on a trusted service through `thaddeus mcp`, and meet the
# four things the issue names: another agent, a credential that expires in
# the middle of a change, a stale base, and a retry after a lost answer. The
# service is also killed and started again partway. Prints every answer, so
# a run can be read and recorded.
#
#   bash packages/mcp/test/walkthrough.sh [host]
#
# `host` is the IPv4 address the service listens on and the agents call:
# 127.0.0.1 unless given. Pass a network interface's address to keep the
# calls off loopback. MCP sets the server command each agent runs, `thaddeus
# mcp --credential` by default; the credential file is appended. Agent two's
# session lasts TTL_MS (20000) so it expires mid-change; the run waits for it.
#
# It stops only the processes it started and removes only the directory it
# made, also when it is interrupted or a step fails.
set -u
set -o pipefail
ROOT="$(git rev-parse --show-toplevel)"
# Bun by its path: the agents run from their own directories, outside the
# repository, where a version manager's shim finds no pinned version.
BUN=${BUN:-$(cd "$ROOT" && bun -e 'console.log(process.execPath)' | tail -1)}
HOST=${1:-127.0.0.1}
MCP=${MCP:-thaddeus mcp --credential}
TTL_MS=${TTL_MS:-20000}
SVCF="$ROOT/packages/workspace/test/fixtures/service-process.ts"
FIX="$ROOT/packages/mcp/test/fixtures"
WORK=$(mktemp -d)
cleanup() {
  for p in service proxy; do
    if [ -f "$WORK/$p.pid" ]; then kill -KILL "$(cat "$WORK/$p.pid")" 2>/dev/null; fi
  done
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir -p "$WORK/service" "$WORK/one" "$WORK/two"
free_port() { "$BUN" -e 'const s = Bun.serve({ port: 0, fetch: () => new Response("") }); console.log(s.port); await s.stop(true)' | tail -1; }
PORT=$(free_port); PROXY_PORT=$(free_port)
step() { echo; echo "## $*"; }

start_service() {
  "$BUN" "$SVCF" serve "$WORK/service" "$PORT" "$HOST" >>"$WORK/service.log" 2>&1 &
  echo $! >"$WORK/service.pid"
  for _ in $(seq 100); do
    grep -q listening "$WORK/service.log" 2>/dev/null && curl -s -o /dev/null "http://$HOST:$PORT/" && return 0
    sleep 0.1
  done
  echo "service did not start"; cat "$WORK/service.log"; return 1
}
kill_service() {
  kill -KILL "$(cat "$WORK/service.pid")" 2>/dev/null
  wait "$(cat "$WORK/service.pid")" 2>/dev/null
  rm -f "$WORK/service.pid"; : >"$WORK/service.log"
}
# One agent session: its own home, its own MCP server, the steps on stdin.
# A refusal the service answers is printed, not a failure; the driver or its
# MCP server ending badly stops the run.
agent() { # name steps-json
  printf '%s' "$2" | (cd "$WORK/$1" && HOME="$WORK/$1" "$BUN" "$FIX/drive.ts" $MCP "$WORK/$1/agent.json") 2>&1 |
    grep -v '"type":"message"' | cut -c1-1200 ||
    { echo "agent $1: its MCP session failed"; exit 1; }
}

step "setup: a repository moved into the service, served on $HOST"
SERVICE=$("$BUN" "$SVCF" setup "$WORK/service" | tail -1) || exit 1
echo "service $SERVICE"
start_service || exit 1
# Agent one reaches the service through a proxy that loses the answer to
# its first write and its first landing.
DROP=write:1,land:1 "$BUN" "$FIX/lossy-proxy.ts" "$HOST" "$PROXY_PORT" "http://$HOST:$PORT" >"$WORK/proxy.log" 2>&1 &
echo $! >"$WORK/proxy.pid"
sleep 1

step "the member's machine writes one credential file for each agent"
mint() { "$BUN" "$FIX/mint.ts" "$@" | tail -1; }
echo "agent one $(mint issue "$WORK/service/member.key" "http://$HOST:$PROXY_PORT/acme" acme web "$SERVICE" "$WORK/one/agent.json" read,edit,integrate 3600000)"
echo "agent two $(mint issue "$WORK/service/member.key" "http://$HOST:$PORT/acme" acme web "$SERVICE" "$WORK/two/agent.json" read,edit,integrate "$TTL_MS")"
ls -l "$WORK/one/agent.json" "$WORK/two/agent.json" | awk '{print $1, $NF}'

step "agent one: a workspace, a read, a patch and a write whose answer is lost"
agent one '[
 {"tool":"session","arguments":{"scope":"integrate"}},
 {"tool":"create","arguments":{"name":"agent one","retry":"one-ws"},"save":"ws"},
 {"tool":"read","arguments":{"workspace":"{{ws}}","files":["src/main.rs"]},"save":"main","path":"files.0.contentId"},
 {"tool":"patch","arguments":{"workspace":"{{ws}}","retry":"one-patch","files":[{"path":"src/main.rs","expect":"{{main}}","edits":[{"find":"run();","replace":"run(); one();"}]}]}},
 {"tool":"write","arguments":{"workspace":"{{ws}}","retry":"one-write","edits":[{"path":"src/one.rs","text":"pub fn one() {}\n","expect":null}]}},
 {"tool":"write","arguments":{"workspace":"{{ws}}","retry":"one-write","edits":[{"path":"src/one.rs","text":"pub fn one() {}\n","expect":null}]}},
 {"tool":"get","arguments":{"workspace":"{{ws}}"}},
 {"tool":"checkpoint","arguments":{"workspace":"{{ws}}","name":"one","retry":"one-cp","expect":{"seq":2}}}
]'

step "agent two: its own workspace on the same base; its session expires in the middle of the change"
agent two '[
 {"tool":"create","arguments":{"name":"agent two","retry":"two-ws"},"save":"ws"},
 {"tool":"write","arguments":{"workspace":"{{ws}}","retry":"two-1","edits":[{"path":"src/two.rs","text":"pub fn two() {}\n"}]}},
 {"sleep":'"$((TTL_MS + 3000))"'},
 {"tool":"write","arguments":{"workspace":"{{ws}}","retry":"two-2","edits":[{"path":"docs/two.md","text":"two\n"}]}},
 {"run":"'"$BUN"' '"$FIX"'/mint.ts renew '"$WORK"'/service/member.key '"$WORK"'/two/agent.json 3600000"},
 {"tool":"write","arguments":{"workspace":"{{ws}}","retry":"two-2","edits":[{"path":"docs/two.md","text":"two\n"}]}},
 {"tool":"changes","arguments":{"workspace":"{{ws}}"}},
 {"tool":"checkpoint","arguments":{"workspace":"{{ws}}","name":"two","retry":"two-cp"}},
 {"tool":"propose","arguments":{"workspace":"{{ws}}","checkpoint":"two"}}
]'

step "agent one lands; the answer to its first landing is lost"
agent one '[
 {"tool":"list","arguments":{},"save":"ws","path":"workspaces.0.id"},
 {"tool":"propose","arguments":{"workspace":"{{ws}}","checkpoint":"one"}},
 {"tool":"land","arguments":{"workspace":"{{ws}}","checkpoint":"one"}},
 {"tool":"land","arguments":{"workspace":"{{ws}}","checkpoint":"one"}}
]'

step "the service is killed and started again on the same directory"
kill_service; start_service || exit 1; echo "restarted"

step "agent two: its base is stale; it opens a workspace on the new head, redoes the change and lands it"
agent two '[
 {"tool":"list","arguments":{},"save":"old","path":"workspaces.0.id"},
 {"tool":"land","arguments":{"workspace":"{{old}}","checkpoint":"two"}},
 {"tool":"create","arguments":{"name":"agent two again","retry":"two-ws-2"},"save":"ws"},
 {"tool":"write","arguments":{"workspace":"{{ws}}","retry":"two-redo","edits":[{"path":"src/two.rs","text":"pub fn two() {}\n","expect":null},{"path":"docs/two.md","text":"two\n","expect":null}]}},
 {"tool":"checkpoint","arguments":{"workspace":"{{ws}}","name":"two","retry":"two-cp-2"}},
 {"tool":"propose","arguments":{"workspace":"{{ws}}","checkpoint":"two"}},
 {"tool":"land","arguments":{"workspace":"{{ws}}","checkpoint":"two"}}
]'

step "a fresh workspace on main holds both agents' changes"
agent one '[
 {"tool":"create","arguments":{"name":"check","retry":"check-ws"},"save":"ws"},
 {"tool":"read","arguments":{"workspace":"{{ws}}","files":["src/main.rs","src/one.rs","src/two.rs","docs/two.md"]}}
]'

step "what the proxy lost"
grep -v '"type"' "$WORK/proxy.log"
