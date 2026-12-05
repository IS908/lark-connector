# Per-chat files: design and plan

**Goal:** with an agent that can deny reads, a chat's turn can read its own attachments, work directory and per-turn directory, and nothing that belongs to another chat.

**Why:** the read protection added with scheduled jobs covers the connector's own state (credentials, sessions, logs, memory, jobs). It does not cover what other chats put on disk: every chat's attachments sit in one flat `inbox/`, and the per-turn directories and the other chats' work directories are readable too. Before the bot is opened to more than one person, one chat must not be able to read another chat's files.

## Measured (claude 2.1.330, macOS, 2026-12-05)

- Sandbox `filesystem.denyRead` on a directory plus `filesystem.allowRead` on a subdirectory: shell commands read the subdirectory and are refused everywhere else under the directory, including through a helper script.
- Sandbox read rules do not apply to the file tools. The file tools are held by the working directories: at the writable tier and at the read-only tier a read, grep or glob outside the working directory and the added directories is refused in non-interactive mode.
- A permission deny rule on a directory cannot be lifted for a subdirectory, so such a rule is only usable for paths that have no exception inside them.
- Denying the CLI's own transcript store to shell commands does not break resuming a session.

## Approaches

1. **Deny the shared areas, re-allow the chat's own directories** (chosen). Needs attachments stored per chat so the chat's own part is one directory. Exact, no race.
2. List the other chats' directories at the start of each turn and deny each. Rejected: a chat that appears while a turn is running is not on the list.
3. Copy the attachments into the chat's work directory and deny `inbox/` outright. Rejected: solves only attachments; work directories and per-turn directories still need (1).

## Design

- **Layout.** Attachments are stored in `inbox/<chat directory name>/`. The chat directory name is the same sanitised name the work directory uses. Files left in the flat `inbox/` from before are no longer handed to any chat and age out through the sweep, which now also covers the per-chat directories. Empty chat directories are kept (removing one could race a download).
- **Boundary.** `src/domain/chat-files.ts` holds the pure path logic:
  - `chatDirName(chatId: string): string` (moved from the turn runner).
  - `readBoundary(input: { protectedPaths: string[]; chatAreas: string[]; own: string[] }): { denied: string[]; allowed: string[] }`. `denied` is the protected paths plus every chat area, except an area that one of `own` equals or contains (the owner pointed that chat at the whole area). `allowed` is every `own` directory that lies strictly inside a denied path and does not itself contain a denied path.
  - `isOutOfBounds(target: string, boundary): 'protected' | 'other-chat' | null` for a resolved path, given which denied entries are protected.
- **Chat areas** are `inbox/`, `turns/` and the work directory root. The work directory root is left out when it contains the connector's data directory or the user's home directory: denying it would stop the agent from reading its own tools. `doctor` warns about that configuration.
- **Port.** `AgentTurnRequest.allowedReadPaths: string[]`: directories inside `deniedReadPaths` that stay readable.
- **claude adapter.** Sandbox `denyRead` gets the denied paths plus the CLI's own transcript store; `allowRead` gets the allowed paths. Permission deny rules are written only for denied paths with no allowed path inside them. Other adapters ignore the new field; they cannot deny reads at all.
- **Turn runner.** Every request carries the boundary computed from the turn's own directories: working directory, scratch directory, extra writable and extra readable directories.
- **Inbound turn.** The chat's own inbox directory is passed as a readable directory on every turn where it exists, not only when the current message has attachments, so a file sent earlier stays readable.
- **send_message.** A `local_path` outside the boundary is refused for every agent: the connector reads that file itself, so the agent's own limits do not apply there.
- **Scheduled jobs and memory runs** keep their own work directories. A job run can also read the work directory of the chat it belongs to (changed after review: without it, a task that uses the chat's files fails).

## Changed after review

- `send_message` decides by file identity (device and inode of the file and of each directory above it) instead of path text, refuses hard links, and uploads a copy made right after the check from a directory only the connector uses.
- The claude adapter also keeps shell commands out of the CLI's whole config directory, its global file and other sessions' temporary directories, and moves the run's own temporary files into its scratch directory.
- An agent that loads the user's own configuration is reported as not read-protected.

## Not in scope

- Agents that cannot deny reads stay as they are and stay reported as such.
- The full-access tier stays reported as unprotected.
- Transcript stores of the other agent CLIs.

## Review focus

- A chat whose configured work directory is the work directory root, or contains it.
- A work directory root that contains the home directory.
- An attachment sent in an earlier message, read in a later turn.
- A symlink in the chat's work directory that points into another chat's directory, used with `send_message`.
- Files left in the flat `inbox/` by the previous layout.

## Tasks

1. `src/domain/chat-files.ts` with tests (`test/chat-files.test.ts`): names, boundary cases above, `isOutOfBounds`.
2. Port field and claude adapter (`test/adapter-claude.test.ts`): `allowRead`, deny rules only without exceptions, transcript store denied.
3. Turn runner and inbound turn (`test/agent-turn-runner.test.ts`, `test/inbound-turn.test.ts`): requests carry the boundary; the chat inbox directory is readable when it exists.
4. Downloader and sweep (`test/lark/…`): files land in the per-chat directory; the sweep removes old files at both levels.
5. `send_message` (`test/…send-message…`): another chat's file is refused, the chat's own attachment and work files are sent, a symlink into another chat is refused.
6. Doctor warning, startup wording, docs (`docs/agents.md`, `docs/architecture.md`, `README.md`, `docs/verification.md`), real-CLI run through the adapter recorded in the verification record.
