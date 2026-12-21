# Antigravity CLI support for 0.28.0

Target the native workspace format observed on agy 1.6.1. A portable plugin
would lose the root conversation identity needed for confinement. A separate
scheduled worker would duplicate the native completion notification and risk
concurrent writes. Keep the analyzer, state, retry and Git machinery shared.

The workspace launcher must survive a missing package and translate failures
to decisions. Map native arguments explicitly, validate at the boundary, and
run only the checkout's installed CLI. Bind state to the root conversation.
Only an idle, normally terminating root can request continuation. Never turn
cancellation or a provider error into another paid call.

Use a native tool allowlist and the existing manifest lock. Individual calls
carry no role. Match the parent launch's TypeName to the child ID in the
successful result for the same workspace. Use fixer-start and fixer-end,
with the child's idle Stop as the end. Reserve the wider structural grant
for a matched refactorer. Keep all three roles shell-free. Unmatched children
remain confined while the loop is active. Do not configure trust, global
hooks, MCP or remote sessions.

The optional recorder preserves the native command lifetime. Record a start,
log and atomic result locally. On the next root PreInvocation, claim completed
records once. A dead recorder without a result means the outcome is unknown.
Inject only validated status and relative paths. Never resume a session or
run a command to recover a missing result.
