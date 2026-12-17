# Changelog

## Unreleased

Fixes from a joint review by Claude, Codex and agy:

- Credential files are found in ignored folders, subfolders and projects without git; jobs do not start if the search is incomplete.
- Write jobs cannot read credentials through git history.
- Worktrees never receive or commit credential files, and resumed jobs never commit changes that were rejected before.
- Processes left running by agy are stopped, or reported if their origin is unclear.
- The job lock can no longer have two holders after a crash.
- A run that ends without answering is a failure.
- Changes to git-ignored files are reported and count for the scope.
- An abandoned queued job no longer makes every edit ask.
- Write jobs no longer pass GEMINI_API_KEY to commands.

Fixes from a second review by Codex:

- Cleaning up after a job can no longer stop a program that only shares, or later received, a process group.
- Processes that could not be stopped, or a failed check, make a write job fail instead of looking clean.
- Folders that cannot be listed are blocked, because their files could still be read by name.
- A lock is kept when its owner cannot be inspected.
- A relative GOOGLE_APPLICATION_CREDENTIALS path protects the right file.
- `--scope` is refused when git ignores too many files to verify it.

Model and effort:

- `/agy:models` lists each model once, with the efforts it supports, and lets you choose the default.
- `--model` or `--effort` given for one job replaces a conflicting default instead of making the job fail.
- `/agy:setup` warns if the default model or effort is not available.

## 0.1.0

- First version: tasks, rescue, reviews, web research, resume, transfer, background jobs, git worktrees, quota and models, optional review gate.
