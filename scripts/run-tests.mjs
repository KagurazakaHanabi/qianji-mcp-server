// In-process test runner.
//
// Why not `node --test`: some restricted Windows sandboxes deny child_process.spawn
// (EPERM), and Node's built-in runner spawns one child per test file. Importing
// the compiled test files in-process keeps the standard node:test reporter and
// exit-code semantics without spawning anything.
import { readdirSync } from "node:fs";
import { join } from "node:path";

const dir = new URL("../.build/test/", import.meta.url);

let files;
try {
  files = readdirSync(dir)
    .filter((f) => f.endsWith(".test.js"))
    .sort();
} catch (err) {
  console.error(`run-tests: cannot read ${dir.pathname}: ${err.message}`);
  console.error("run-tests: build the tests first with `tsc -p tsconfig.test.json`.");
  process.exit(1);
}

if (files.length === 0) {
  console.error(`run-tests: no *.test.js found in ${dir.pathname}`);
  process.exit(1);
}

for (const file of files) {
  await import(new URL(file, dir).href);
}
