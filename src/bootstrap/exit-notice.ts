// Says so when the process ends without having been asked to. An end with exit code 0 leaves nothing
// else in the log: no signal arrived and no error was thrown, there was only nothing left to wait for.

export interface ExitNotice {
  /** The end that follows was asked for (a signal, a fatal error that was already said). */
  expected(): void;
}

export function noticeUnexpectedEnd(
  proc: { once(event: 'exit', listener: (code: number) => void): unknown },
  say: (line: string) => void,
): ExitNotice {
  let expected = false;
  proc.once('exit', (code) => {
    if (expected) return;
    try {
      say(`ending without having been asked to stop (exit code ${code})`);
    } catch {
      // The end is not held up by a line that cannot be written.
    }
  });
  return { expected: () => { expected = true; } };
}
