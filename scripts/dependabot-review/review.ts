/**
What the `review` job of `.github/workflows/dependabot-pr.yml` runs:
`node scripts/dependabot-review/review.ts`, with Node's own type stripping
and this folder's install. The review and its tests are in `review-core.ts`;
this file only hands it the SDK and the process.
*/
import process from 'node:process';

import { loadQuery, main, print } from './review-core.ts';

process.exitCode = await main(await loadQuery(), process.env, print);
