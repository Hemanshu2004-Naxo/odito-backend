import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The local PHP that tests use to run the WordPress plugin's own code: .tools/php at the root of the project, or the
 * program named by ODITO_TEST_PHP. Without it those tests cannot run, and that must be seen: a skipped security test
 * looks like a passed one in a long report.
 */
const DEFAULT_PHP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../.tools/php', process.platform === 'win32' ? 'php.exe' : 'php');
export const PHP = process.env.ODITO_TEST_PHP || DEFAULT_PHP;
export const hasPhp = fs.existsSync(PHP);
export const PHP_SKIP_MESSAGE = 'SKIPPED: PHP not found — security tests did not run';

/** The `skip` option for tests that need PHP: false when it is there, else the reason. Prints the warning once per test file. */
export function skipWithoutPhp(file) {
  if (hasPhp) return false;
  console.warn(`\n${'!'.repeat(78)}\n${PHP_SKIP_MESSAGE}\n  file: ${path.basename(file)}\n  looked for: ${PHP}\n  Install PHP there, or set ODITO_TEST_PHP to a PHP program.\n${'!'.repeat(78)}\n`);
  return PHP_SKIP_MESSAGE;
}
