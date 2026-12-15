// Wrap the compiled client bundle in an IIFE.
//
// tsc emits client.ts as a flat classic script: every top-level const/function
// lands in the executing realm's global lexical scope. The page boot executes
// the bundle once (queue facade collects the registration), so a later sync
// re-execution in the same main realm dies with "Identifier '...' has already
// been declared" before any code runs — the bundle then "loads without
// registering" and the .epub preview disappears until the next page reload.
// Scoping the whole bundle in a function makes re-execution safe.
import { readFileSync, writeFileSync } from 'node:fs';

const path = 'dist/client.js';
let src = readFileSync(path, 'utf8');
const mapLine = src.match(/\/\/# sourceMappingURL=.*$/m);
if (mapLine) src = src.replace(mapLine[0], '').trimEnd() + '\n';
if (src.startsWith('(function () {')) {
  console.error('wrap-client: already wrapped, skipping');
} else {
  const wrapped = '(function () {\n' + src + '})();\n' + (mapLine ? mapLine[0] + '\n' : '');
  writeFileSync(path, wrapped);
  // stderr, not stdout: `npm pack --json` runs this build via prepare and
  // parses its own stdout as JSON - chatter here corrupts that parse.
  console.error('wrap-client: wrapped dist/client.js in IIFE');
}
