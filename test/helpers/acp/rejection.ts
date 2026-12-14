/**
 * What `promise` rejected with, awaited as ordinary async code. A promise that
 * resolves fails the test.
 *
 * Use it instead of `expect(promise).rejects` (and await instead of
 * `.resolves`, or `expect(asyncFn).toThrow()`) for any promise an ACP
 * connection settles. bun:test's matchers block in a nested event loop until
 * such a promise settles. The ACP SDK delivers each incoming message in its own task, posted
 * on a MessageChannel, and a test continuing after one of those messages runs
 * inside that port's dispatch. A nested loop entered there cannot dispatch the
 * port's next message, so a promise waiting on one more ACP message never
 * settles, and every later connection in the process (they share the channel)
 * stops receiving.
 */
export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    (value) => {
      throw new Error(`expected a rejection, but the promise resolved with ${String(value)}`);
    },
    (err: unknown) => err,
  );
}
