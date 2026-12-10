#!/usr/bin/env bash
# The remote workspace walk-through: one service process, a member's machine
# and two agents, each its own process with its own key and directory,
# meeting over HTTP. Prints every answer, so a run can be read and recorded.
#
#   bash packages/workspace/test/walkthrough.sh [host]
#
# `host` is the address the service listens on and the agents call: 127.0.0.1
# unless given. Pass a network interface's address to keep the calls off
# loopback. It stops only the service it started and removes only the
# directory it made. test/real-path.test.ts asserts the same steps.
set -u
cd "$(git rev-parse --show-toplevel)/packages/workspace"
HOST=${1:-127.0.0.1}
F=test/fixtures
WORK=$(mktemp -d)
SVC=$WORK/service; ONE=$WORK/agent-one; TWO=$WORK/agent-two
mkdir -p "$SVC" "$ONE" "$TWO"
PORT=$(bun -e 'const s = Bun.serve({ port: 0, fetch: () => new Response("") }); console.log(s.port); await s.stop(true)')
URL="http://$HOST:$PORT/acme"
echo "WORK=$WORK URL=$URL"

start() { # env...
  env "$@" nohup bun $F/service-process.ts serve "$SVC" "$PORT" "$HOST" >>"$WORK/server.log" 2>&1 &
  echo $! > "$WORK/server.pid"
  for _ in $(seq 100); do
    grep -q listening "$WORK/server.log" 2>/dev/null && curl -s -o /dev/null "http://$HOST:$PORT/" && return 0
    sleep 0.1
  done
  echo "service did not start"; cat "$WORK/server.log"; return 1
}
killsvc() { kill -KILL "$(cat "$WORK/server.pid")" 2>/dev/null; wait "$(cat "$WORK/server.pid")" 2>/dev/null; : > "$WORK/server.log"; }
act() { # home token steps-json
  printf '{"url":"%s","tenant":"acme","repo":"web","token":"%s","steps":%s}' "$URL" "$2" "$3" | bun $F/agent-process.ts run "$1"
}
step() { echo; echo "## $*"; }

step "setup: migrate a repository into the service's directory"
SERVICE=$(bun $F/service-process.ts setup "$SVC"); echo "service $SERVICE"
start
step "two agents, each with its own key"
D1=$(bun $F/agent-process.ts did "$ONE"); D2=$(bun $F/agent-process.ts did "$TWO")
echo "agent one $D1"; echo "agent two $D2"
step "the member's machine opens a session for each"
T1=$(bun $F/member-process.ts session "$SVC/member.key" "$URL" "$SERVICE" "$D1")
T2=$(bun $F/member-process.ts session "$SVC/member.key" "$URL" "$SERVICE" "$D2")
echo "token one ${T1:0:24}… (${#T1} chars)"; echo "token two ${T2:0:24}… (${#T2} chars)"

step "agent one: session, create, write, patch, read, changes"
OUT=$(act "$ONE" "$T1" '[{"call":"session","scope":"edit"},{"call":"create","name":"agent one","retry":"ws-one"}]'); echo "$OUT"
WS1=$(echo "$OUT" | tail -1 | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).value.id)')
act "$ONE" "$T1" "[{\"call\":\"write\",\"workspace\":\"$WS1\",\"retry\":\"one-1\",\"edits\":[{\"path\":\"src/one.rs\",\"text\":\"fn one() {}\\n\"}]},{\"call\":\"patch\",\"workspace\":\"$WS1\",\"path\":\"src/main.rs\",\"find\":\"run();\",\"replace\":\"run(); one();\"},{\"call\":\"read\",\"workspace\":\"$WS1\",\"path\":\"src/main.rs\"},{\"call\":\"changes\",\"workspace\":\"$WS1\"},{\"call\":\"query\",\"workspace\":\"$WS1\",\"text\":\"one()\"}]"

step "agent two: its own workspace; it cannot reach agent one's"
OUT=$(act "$TWO" "$T2" '[{"call":"create","name":"agent two"}]'); echo "$OUT"
WS2=$(echo "$OUT" | tail -1 | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).value.id)')
act "$TWO" "$T2" "[{\"call\":\"read\",\"workspace\":\"$WS2\",\"path\":\"src/main.rs\"},{\"call\":\"read\",\"workspace\":\"$WS2\",\"path\":\"src/one.rs\"},{\"call\":\"get\",\"workspace\":\"$WS1\"},{\"call\":\"read\",\"workspace\":\"$WS1\",\"path\":\"src/one.rs\"},{\"call\":\"write\",\"workspace\":\"$WS1\",\"edits\":[{\"path\":\"src/one.rs\",\"text\":\"two was here\\n\"}]},{\"call\":\"list\"}]"

step "agent two with agent one's token: the credential does nothing without its key"
act "$TWO" "$T1" "[{\"call\":\"get\",\"workspace\":\"$WS1\"}]"

step "agent one shares its workspace with agent two over src/**"
act "$ONE" "$T1" "[{\"call\":\"share\",\"workspace\":\"$WS1\",\"expectedVersion\":0,\"members\":[{\"did\":\"$D2\",\"scopes\":[\"read\",\"edit\"],\"paths\":[\"src/**\"]}]}]"
step "agent two: reads the shared file, writes it with a stale expectation, then on top of what is there; README is outside its paths"
OUT=$(act "$TWO" "$T2" "[{\"call\":\"read\",\"workspace\":\"$WS1\",\"path\":\"src/main.rs\"}]"); echo "$OUT"
NOW=$(echo "$OUT" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).value.contentId)')
OLD=$(act "$TWO" "$T2" "[{\"call\":\"read\",\"workspace\":\"$WS2\",\"path\":\"src/main.rs\"}]" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).value.contentId)')
act "$TWO" "$T2" "[{\"call\":\"write\",\"workspace\":\"$WS1\",\"edits\":[{\"path\":\"src/main.rs\",\"text\":\"fn main() { two(); }\\n\",\"expect\":\"$OLD\"}]},{\"call\":\"write\",\"workspace\":\"$WS1\",\"edits\":[{\"path\":\"src/main.rs\",\"text\":\"blind\\n\"}]},{\"call\":\"patch\",\"workspace\":\"$WS1\",\"path\":\"src/main.rs\",\"expect\":\"$NOW\",\"find\":\"one();\",\"replace\":\"one(); two();\"},{\"call\":\"read\",\"workspace\":\"$WS1\",\"path\":\"docs/guide.md\"}]"

step "the service is killed (SIGKILL); an agent gets no answer"
killsvc
act "$ONE" "$T1" "[{\"call\":\"get\",\"workspace\":\"$WS1\"}]"
step "the service starts again on the same directory; state is there, and the first write sent again is not made twice"
start
act "$ONE" "$T1" "[{\"call\":\"get\",\"workspace\":\"$WS1\"},{\"call\":\"read\",\"workspace\":\"$WS1\",\"path\":\"src/main.rs\"},{\"call\":\"write\",\"workspace\":\"$WS1\",\"retry\":\"one-1\",\"edits\":[{\"path\":\"src/one.rs\",\"text\":\"fn one() {}\\n\"}]}]"

step "the service dies in the middle of a write, after the journal entry and before the answer"
killsvc
start DIE_AFTER_JOURNAL=1
act "$TWO" "$T2" "[{\"call\":\"write\",\"workspace\":\"$WS2\",\"retry\":\"two-cut\",\"edits\":[{\"path\":\"notes/cut.md\",\"text\":\"written as it died\\n\"}]}]"
sleep 0.5; kill -0 "$(cat "$WORK/server.pid")" 2>/dev/null && echo "service still running" || echo "service process is gone"
: > "$WORK/server.log"
start
act "$TWO" "$T2" "[{\"call\":\"write\",\"workspace\":\"$WS2\",\"retry\":\"two-cut\",\"edits\":[{\"path\":\"notes/cut.md\",\"text\":\"written as it died\\n\"}]},{\"call\":\"get\",\"workspace\":\"$WS2\"},{\"call\":\"read\",\"workspace\":\"$WS2\",\"path\":\"notes/cut.md\"}]"

step "a session that lasts 2 seconds expires mid-task; the member opens a new one for the same key"
T3=$(bun $F/member-process.ts session "$SVC/member.key" "$URL" "$SERVICE" "$D1" 2000)
act "$ONE" "$T3" "[{\"call\":\"get\",\"workspace\":\"$WS1\"}]"
sleep 2.5
act "$ONE" "$T3" "[{\"call\":\"get\",\"workspace\":\"$WS1\"}]"
T4=$(bun $F/member-process.ts session "$SVC/member.key" "$URL" "$SERVICE" "$D1")
act "$ONE" "$T4" "[{\"call\":\"get\",\"workspace\":\"$WS1\"}]" | cut -c1-120

step "teardown"
killsvc; echo "stopped service"; ss -ltn 2>/dev/null | grep -c ":$PORT " ; rm -rf "$WORK"; echo "removed $WORK"
