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

Use a native tool allowlist and the existing manifest lock. The hook sees a
child ID but no role. Confine children during a fix loop and withhold the
structural grant. Keep the two local fixers shell-free. Delegate wider edits
to the parent. Do not configure trust, global hooks, MCP, or remote sessions.
