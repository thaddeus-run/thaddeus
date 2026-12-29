// Runs inside Bubblewrap before any workspace bytes arrive.
import { dlopen, ptr } from 'bun:ffi';
import {
  mkdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

import type { WorkerInput } from './start';

// Linux keyrings and some socket families reach outside network and PID
// namespaces. Apply the filter to all Bun threads and inherit it across exec.
function restrictKernel() {
  const { symbols } = dlopen('libseccomp.so.2', {
    seccomp_init: { args: ['u32'], returns: 'ptr' },
    seccomp_attr_set: { args: ['ptr', 'int', 'u32'], returns: 'int' },
    seccomp_syscall_resolve_name: { args: ['cstring'], returns: 'int' },
    seccomp_rule_add_array: {
      args: ['ptr', 'u32', 'int', 'u32', 'ptr'],
      returns: 'int',
    },
    seccomp_load: { args: ['ptr'], returns: 'int' },
  });
  const allow = 0x7fff0000;
  const deny = 0x00050001; // SCMP_ACT_ERRNO(EPERM)
  const filter = symbols.seccomp_init(allow);
  const syncThreads = 4; // SCMP_FLTATR_CTL_TSYNC
  if (filter === null || symbols.seccomp_attr_set(filter, syncThreads, 1) !== 0)
    return false;
  // struct scmp_arg_cmp for socket argument 0 > AF_INET. Unix sockets and
  // IPv4 loopback stay private to this namespace. VSOCK cannot reach the host.
  const nonLocal = new Uint32Array([0, 6, 2, 0, 0, 0]);
  for (const name of [
    'keyctl',
    'add_key',
    'request_key',
    'io_uring_setup',
    'ptrace',
    'process_vm_readv',
    'process_vm_writev',
    'pidfd_getfd',
    'perf_event_open',
    'bpf',
    'userfaultfd',
    'setns',
    'unshare',
    'mount',
    'socket',
    'socketpair',
  ]) {
    const number = symbols.seccomp_syscall_resolve_name(
      ptr(Buffer.from(name + '\0'))
    );
    const family =
      name === 'socket' || name === 'socketpair' ? ptr(nonLocal) : null;
    if (
      number < 0 ||
      symbols.seccomp_rule_add_array(
        filter,
        deny,
        number,
        family === null ? 0 : 1,
        family
      ) !== 0
    ) {
      return false;
    }
  }
  return symbols.seccomp_load(filter) === 0;
}

const host = process.argv.slice(2);
const status = readFileSync('/proc/self/status', 'utf8');
if (
  host.length !== 7 ||
  host.some((ns) => readlinkSync('/proc/self/ns/' + ns.split(':')[0]) === ns) ||
  process.getuid?.() !== 65534 ||
  process.getgid?.() !== 65534 ||
  !/^CapEff:\s+0+$/m.test(status) ||
  !/^NoNewPrivs:\s+1$/m.test(status) ||
  !restrictKernel() ||
  !('execve' in process) ||
  typeof process.execve !== 'function'
) {
  process.exit(1);
}
writeSync(1, Uint8Array.of(1));

for await (const line of console) {
  const input: WorkerInput = JSON.parse(line);
  if ('path' in input) {
    mkdirSync(dirname(input.path), { recursive: true });
    writeFileSync(input.path, Buffer.from(input.base64, 'base64'), {
      flag: input.offset === 0 ? 'wx' : 'a',
    });
    continue;
  }
  if (input.credentials !== undefined) {
    // A command can encode a credential or split it across writes. Send
    // stdout to the same /dev/null as stderr before starting tenant code.
    const { symbols } = dlopen('libc.so.6', {
      dup2: { args: ['int', 'int'], returns: 'int' },
    });
    if (symbols.dup2(2, 1) !== 1) process.exit(1);
    for (const [name, value] of Object.entries(input.credentials.secrets)) {
      input.inputs['THAD_SECRET_' + name] = value;
    }
  }
  const argv = ['/bin/bun', ...input.args];
  const env = {
    PATH: '/bin',
    HOME: '/tmp',
    XDG_CACHE_HOME: '/tmp/cache',
    THAD_EXECUTION_ID: input.id,
    ...input.inputs,
  };
  // The bootstrap may have been descheduled after the launcher sent the grant.
  if (
    input.credentials !== undefined &&
    Date.now() >= input.credentials.expiresAt
  )
    process.exit(input.scheduled === true ? 125 : 1);
  if (input.scheduled === true) {
    // Bubblewrap reports SIGKILL and exit(137) alike. Observe the command
    // here before that translation, keeping its output private.
    const command = Bun.spawn(argv, {
      env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const code = await command.exited;
    process.exit(command.signalCode !== null ? 125 : code === 0 ? 0 : 1);
  }
  process.execve('/bin/bun', argv, env);
}
process.exit(1);
