// In-process locks for the authority. They order work inside one process
// only; across processes the backend's atomic creates and conditional writes
// decide (THA-68).

interface Waiter {
  readonly write: boolean;
  readonly start: () => void;
}

interface ReadWriteState {
  readers: number;
  writer: boolean;
  readonly queue: Waiter[];
}

/**
 * A readers-writer lock per name, plus a plain mutex per name.
 *
 * The readers-writer lock prefers writers: once a writer waits, readers that
 * arrive after it wait behind it, so a steady stream of readers cannot starve
 * it. Waiters start in arrival order otherwise.
 */
export class Locks {
  readonly #rw = new Map<string, ReadWriteState>();
  readonly #mutexes = new Map<string, Promise<unknown>>();

  /** Runs `work` with `name` held exclusively. */
  exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
    return this.#hold(name, true, work);
  }

  /** Runs `work` with `name` held shared with other shared holders. */
  shared<T>(name: string, work: () => Promise<T>): Promise<T> {
    return this.#hold(name, false, work);
  }

  /** Runs `work` after every earlier `mutex` call for `name` has settled. */
  mutex<T>(name: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#mutexes.get(name) ?? Promise.resolve();
    const result = previous.then(work, work);
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    this.#mutexes.set(name, settled);
    void settled.then(() => {
      if (this.#mutexes.get(name) === settled) this.#mutexes.delete(name);
    });
    return result;
  }

  async #hold<T>(
    name: string,
    write: boolean,
    work: () => Promise<T>
  ): Promise<T> {
    await this.#acquire(name, write);
    try {
      return await work();
    } finally {
      this.#release(name, write);
    }
  }

  #acquire(name: string, write: boolean): Promise<void> {
    let state = this.#rw.get(name);
    if (state === undefined) {
      state = { readers: 0, writer: false, queue: [] };
      this.#rw.set(name, state);
    }
    const free =
      !state.writer &&
      state.queue.length === 0 &&
      (!write || state.readers === 0);
    if (free) {
      if (write) state.writer = true;
      else state.readers += 1;
      return Promise.resolve();
    }
    const waiting = state;
    return new Promise((start) => {
      waiting.queue.push({ write, start });
    });
  }

  #release(name: string, write: boolean): void {
    const state = this.#rw.get(name);
    if (state === undefined) return;
    if (write) state.writer = false;
    else state.readers -= 1;
    while (state.queue.length > 0) {
      const next = state.queue[0];
      if (next === undefined) break;
      if (next.write) {
        if (state.readers === 0 && !state.writer) {
          state.queue.shift();
          state.writer = true;
          next.start();
        }
        break;
      }
      if (state.writer) break;
      state.queue.shift();
      state.readers += 1;
      next.start();
    }
    if (!state.writer && state.readers === 0 && state.queue.length === 0) {
      this.#rw.delete(name);
    }
  }
}
