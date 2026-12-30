import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const PACKAGE_DIR = `${ROOT}packages/messaging`;

/** The output of a command run in `cwd`; throws when it fails. */
export function output(command: string, args: readonly string[], cwd: string = ROOT): string {
  return execFileSync(command, [...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

/** Prints what was found and ends with 1, or says that all is well. */
export function report(check: string, problems: readonly string[]): void {
  if (problems.length === 0) {
    console.log(`${check}: ok`);
    return;
  }
  for (const problem of problems) {
    console.error(`${check}: ${problem}`);
  }
  process.exitCode = 1;
}
