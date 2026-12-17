// @ts-check
// Hands the visible conversation of a Claude Code session over to agy.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_CHARS = 400_000;

/** @param {string} sessionId @returns {string|null} */
export function findTranscript(sessionId) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(sessionId)) return null;
  const root = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "projects");
  for (const dir of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const file = path.join(root, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/** Only what the user and Claude said; no tool output, thinking or system text. @param {string} jsonl */
export function transcriptToMarkdown(jsonl) {
  const parts = [];
  for (const line of jsonl.split("\n")) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!["user", "assistant"].includes(e?.type) || e.isMeta || e.isSidechain) continue;
    const c = e.message?.content;
    const text = (typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "")
      .replace(/<(system-reminder|command-[a-z]+|local-command-[a-z]+)>[\s\S]*?<\/\1>/g, "")
      .trim();
    if (text) parts.push(`## ${e.type === "user" ? "User" : "Claude"}\n\n${text}`);
  }
  const all = parts.join("\n\n");
  // The end of a conversation matters most.
  return all.length > MAX_CHARS ? `[earlier messages left out]\n\n${all.slice(-MAX_CHARS)}` : all;
}
