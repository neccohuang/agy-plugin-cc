#!/usr/bin/env node
// @ts-check
// Single entry point of the plugin.
//   agy-companion.mjs <command> [args]            args as separate tokens
//   agy-companion.mjs <command> --args-stdin      raw slash-command text on stdin,
//                                                 split here and never by a shell
import { parseFlags, splitArgs, splitFlagsAndText } from "../src/cli/args.mjs";
import { redact } from "../src/util/redact.mjs";
import * as C from "../src/cli/commands.mjs";

const JOB_COMMANDS = new Set(["task", "rescue", "review", "adversarial-review", "research", "resume"]);

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

/** @param {string[]} argv */
async function main([command = "help", ...rest]) {
  if (command === "_worker") return (await import("../src/jobs/worker.mjs")).runWorker(rest[0]);
  const notify = rest.includes("--notify");
  const stdin = rest.includes("--args-stdin");
  rest = rest.filter((a) => a !== "--notify" && a !== "--args-stdin");
  const raw = stdin ? (await readStdin()).trim() : "";

  if (JOB_COMMANDS.has(command)) {
    const s = splitFlagsAndText(raw, C.JOB_FLAGS);
    const { flags, positional, errors } = parseFlags([...rest, ...s.flagTokens, "--", s.text], C.JOB_FLAGS);
    if (errors.length) throw new Error(errors.join("; "));
    return C.startJob(command, flags, positional.join(" ").trim(), { notify, ignored: s.ignored });
  }
  const { flags, positional, errors } = parseFlags([...rest, ...splitArgs(raw)], C.OTHER_FLAGS);
  if (errors.length) throw new Error(errors.join("; "));
  // Mistyped options must not be dropped silently.
  const unknown = positional.find((p) => p.startsWith("--"));
  if (unknown) throw new Error(`unknown option: ${unknown}`);
  switch (command) {
    case "setup": return C.setup(flags);
    case "status": return C.status(flags, positional[0]);
    case "result": return C.result(flags, positional[0]);
    case "cancel": return C.cancel(positional[0]);
    case "cleanup": return C.cleanup(flags, positional[0]);
    case "transfer": return C.transfer(flags);
    case "models": return C.models();
    case "usage": return C.usage();
    case "help": return C.HELP;
    default: throw new Error(`unknown command: ${command}\n\n${C.HELP}`);
  }
}

/** Exit only after the text has left the process: pipes drop what does not fit. @param {string} text @param {number} code */
function printAndExit(text, code) {
  if (!text) process.exit(code);
  process.stdout.on("error", () => process.exit(code));
  process.stdout.write(`${redact(text)}\n`, () => process.exit(code));
}

main(process.argv.slice(2)).then((out) => printAndExit(out ?? "", 0), (err) => printAndExit(`Error: ${err?.message ?? err}`, 1));
