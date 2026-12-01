/**
 * What the `classify` job of `.github/workflows/dependabot-pr.yml` runs:
 * `node scripts/dependabot-classify.ts`, with Node's own type stripping and
 * nothing installed. The rules and their tests are in
 * `dependabot-classify-core.ts`; this file only hands them the process.
 */
import { main, processIo } from './dependabot-classify-core.ts';

await main(processIo);
