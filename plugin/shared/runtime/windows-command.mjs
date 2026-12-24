// Bootstrap-safe JavaScript: the gate loads this before any native TypeScript import.
// Windows cannot start a .cmd or .bat file directly, and npm installs CLIs as .cmd files.
// The gate runs outside the plugin bundle, so it cannot use the host SDK's spawnProcess;
// the quoting is the same as the host's.

const METACHARACTERS = /([()\][%!^"`<>&|;, *?])/g;
// A batch file also splits its arguments at `=` and tab.
const NEEDS_ESCAPE = /[()\][%!^"`<>&|;, *?=\t]/u;

/** Quote for the program's own argv parser, then put `^` before each cmd.exe metacharacter,
 * so cmd.exe sees no quoted region and never expands %NAME%. An argument that holds a quote
 * is escaped twice, because the batch file reads it a second time through %*.
 * @param {string} argument */
function escapeArgument(argument) {
  if (/[\r\n]/u.test(argument)) throw new Error('cmd.exe cannot pass an argument with a line break');
  if (argument !== '' && !NEEDS_ESCAPE.test(argument)) return argument;
  const quoted = `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  const once = quoted.replace(METACHARACTERS, '^$1');
  return argument.includes('"') ? once.replace(METACHARACTERS, '^$1') : once;
}

/** How to spawn `file` on `platform`. Only a .cmd or .bat file on Windows changes.
 * @param {string} platform
 * @param {string | undefined} comSpec
 * @param {string} file
 * @param {readonly string[]} args
 * @returns {{ file: string; args: string[]; windowsVerbatimArguments: boolean }} */
export function windowsInvocation(platform, comSpec, file, args) {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/iu.test(file)) return { file, args: [...args], windowsVerbatimArguments: false };
  // Escape the path too: inside plain quotes cmd.exe still expands a %NAME% in it.
  const line = [`"${file}"`.replace(METACHARACTERS, '^$1'), ...args.map(escapeArgument)].join(' ');
  return { file: comSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}
