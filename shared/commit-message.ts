/**
 * Pure commit-message text helpers shared by the main process and the
 * renderer. Never executes Git: the formatter only builds the command string.
 */

/** POSIX single-quote one argument. */
function quotePosix(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Render a copy-pasteable `git commit` command with POSIX-safe quoting. */
export function formatGitCommitCommand(subject: string, body?: string): string {
  const cleanSubject = subject.trim() || "chore: update";
  let command = `git commit -m ${quotePosix(cleanSubject)}`;
  if (body?.trim()) command += ` -m ${quotePosix(body.trim())}`;
  return command;
}
