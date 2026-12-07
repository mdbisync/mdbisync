// One part of a test file. A file whose tests take long one after another
// runs as several parts in processes of their own, which the runner starts
// side by side: part i of n registers the tests whose place in the file,
// counted over every `it` and `test` call in the order the file makes them,
// leaves i when divided by n. Every test of the file belongs to exactly one
// part, and a part leaves the others unregistered rather than skipped, so
// the parts together report each test once. Subtests, made with `t.test` or
// with `test` while a test runs, run with the test that makes them.
//
// Suites (`describe`) and their hooks are registered in every part, as the
// whole file registers them: a suite whose tests all belong to other parts is
// empty in this one, and still runs its `before` and `after`. A part cannot
// tell setup that only its tests need from a suite body's own cleanup, which
// must run wherever the body ran.
//
// `node:test` takes a test's location from the code that calls `it` or
// `test`, which in a part is the wrapper below: reports of a part give this
// file as the location of its tests. A failure's stack still names the line
// of the test file.
//
// `tools/test-run.ts` writes a small entry file per part that calls
// `selectPart` and then imports the test file.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire, syncBuiltinESMExports } from 'node:module';

type Register = ((...args: unknown[]) => unknown) & Record<string, unknown>;

/** The variants a test function carries that register a test too. */
const VARIANTS = ['skip', 'todo', 'only'];

/** Makes `it` and `test` of `node:test` register only part `index` (from 0) of `count`, for modules imported after this call. */
export function selectPart(index: number, count: number): void {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 0 || index >= count) throw new Error(`No part ${index} of ${count}`);
  const nodeTest = createRequire(import.meta.url)('node:test') as Record<string, Register>;
  let place = 0;
  /** Set while a test this part chose runs. */
  const running = new AsyncLocalStorage<boolean>();
  const wrap = (register: Register): Register => {
    const chosen = ((...args: unknown[]) => {
      // A test made while another test runs is that test's subtest: it runs in the part that runs its parent.
      if (running.getStore() === true) return register(...args);
      if (place++ % count !== index) return Promise.resolve();
      const at = args.findLastIndex((arg) => typeof arg === 'function');
      if (at >= 0) {
        const body = args[at] as (...rest: unknown[]) => unknown;
        const inside = function (this: unknown, ...rest: unknown[]) {
          return running.run(true, () => body.apply(this, rest));
        };
        // `node:test` passes a `done` callback to a function that declares one: the wrapper declares what the test does.
        Object.defineProperty(inside, 'length', { value: body.length });
        args[at] = inside;
      }
      return register(...args);
    }) as Register;
    for (const variant of VARIANTS) if (typeof register[variant] === 'function') chosen[variant] = wrap(register[variant] as Register);
    return chosen;
  };
  for (const name of ['it', 'test']) nodeTest[name] = wrap(nodeTest[name] as Register);
  // Named imports of `node:test` in modules loaded from now on see the wrapped functions.
  syncBuiltinESMExports();
}
