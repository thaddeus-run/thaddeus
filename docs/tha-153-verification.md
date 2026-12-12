# THA-153 autosave and checkpoint verification

On 2026-12-12 I ran the public workspace SDK against a local trusted service
with FileBackend. I used the compiled CLI for MCP calls. The service ran in its
own process on loopback. The two agents had separate signing keys.

## What survived a restart

- I opened a workspace on main version 3 with `thaddeus mcp`. Sending batch 2
  before batch 1 returned HTTP 409 `batch_sequence`, expected 1, received 2.
- I staged `draft` and then `edited` for one file. The timer saved one batch at
  journal entry 1. The second agent read `edited`. Its own save, based on
  sequence 0, got HTTP 409 `stale_write` and stayed `unsaved`.
- I staged `checkpoint content` and asked for checkpoint `keep`. The service
  fixture killed its process with SIGKILL after creating the journal entry and
  before sending the reply. The client reported a closed socket and stayed
  `unsaved` at acknowledged sequence 1.
- After restarting the service and reopening the same local store, the timer
  reached `checkpointed` at sequence 2. MCP listed one checkpoint,
  `2653e0f3f238`, on the original base. Its journal id matched the client's
  acknowledgment, `e3c8ee4b3314`.
- I saved `after checkpoint` at entry 3, then proposed and landed `keep` through
  MCP. Main advanced to version 4. The second agent opened a fresh workspace and
  read `checkpoint content`. The original still held `after checkpoint`.

I also interrupted the local write that records the service's acknowledgment. I
injected an error just before the store replaced the record, then repeated the
test with an error just after replacement. On reopen, the first client still had
one pending edit and the second had none. Both finished with one journal entry
and one checkpoint.

When a second writer saved between the batch and the checkpoint request, the
service returned HTTP 409 `stale_write` and created no checkpoint. Retrying
after restart returned the same refusal.

In another workspace I reopened with no pending work. The editor picked up the
peer's position without resetting its own batch counter. I then dropped the
reply to a refused checkpoint name. On restart the timer saved the later edit at
entry 4 and still reported `name_taken`. I repeated that test with an explicit
checkpoint before the timer fired. The call returned the new name,
`after reopen`, at entry 4.

`moon run workspace:test` also killed an agent before its timer fired. Its
replacement recovered the unsent draft and continued the same client sequence. A
failed journal create after content storage left sequence 0 and no changed
paths. Retrying committed once. Two service instances racing the same batch got
one original answer and one replay. A damaged local draft failed to open. These
checks cover process failure. They do not measure survival of power loss or a
storage device failure.

## Cost of eight edits to one file

```sh
CI= moon run bench:workspaces -- --files 100 --size 2048 --repeats 30 --cold-repeats 3
```

The
[recorded run](../bench/results/kvm-epyc-rome-4vcpu/tha-153-autosave-2026-12-12-filebackend.json)
used the [4-vCPU KVM guest](../bench/machines/kvm-epyc-rome-4vcpu.json), Linux
x86-64 and Bun 1.3.14. The service was warm. Each row covers 30 bursts. Each
burst replaced a 2,048-byte file eight times. The timed interval includes
staging and waiting for the last acknowledgment. I flushed immediately to
exclude the timer delay. The two runs used separate paths and workspaces.

| Delivery            |    Median |       p95 | Service writes | Service bytes | Local writes | Local bytes |
| ------------------- | --------: | --------: | -------------: | ------------: | -----------: | ----------: |
| Eight direct writes | 52.265 ms | 63.010 ms |             32 |      35,120.3 |            0 |         0.0 |
| One autosave batch  | 12.942 ms | 15.396 ms |              4 |       4,452.3 |           10 |    28,362.8 |

Write counts and bytes are means per burst at the backend API. Dividing by the
final file size gives service write amplification of 17.15 times for direct
writes and 2.17 times for autosave. Including the local retry store brings
autosave to 16.02 times. The client rewrites its pending record on each edit,
when it freezes a batch and when it records the acknowledgment. Large pending
queues cost more. The service also recorded eight replay nonces for direct
writes and one for autosave. The byte counts exclude nonce storage, filesystem
overhead and physical device writes. This run measures one local workload and
sets no performance guarantee.
