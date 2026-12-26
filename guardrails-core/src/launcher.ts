/**
The runnable spelling of this CLI, for every line an agent is told to type.

The package's bin is `guardrails-core`; there is no `guardrails` bin, and
`npx guardrails` fetches an unrelated package (#319, #468). `--no-install`
because a wrong name then fails instead of downloading, and because a plain
`npx` can stop at an install prompt, which Codex answers through a tool that
raises no PreToolUse event.
*/
export const LAUNCHER = 'npx --no-install guardrails-core';
