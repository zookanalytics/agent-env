import { formatError, createError, createExecutor } from '@zookanalytics/shared';
import { Command } from 'commander';
import { resolve } from 'node:path';

import { adoptMirror, createDefaultMirrorDeps } from '../lib/repo-mirror.js';
import { deriveRepoSlug } from '../lib/workspace.js';

const mirrorAddCommand = new Command('add')
  .description(
    'Adopt an existing local clone as the repo mirror, so create can skip the initial download'
  )
  .argument('<path>', 'Path to an existing (non-shallow) local clone')
  .option('--url <url>', "Repository URL (defaults to the clone's origin remote)")
  .option('--force', 'Replace an existing mirror for this repo')
  .action(async (path: string, options: { url?: string; force?: boolean }) => {
    const deps = createDefaultMirrorDeps(createExecutor());
    const result = await adoptMirror(resolve(path), deps, {
      url: options.url,
      force: options.force,
      deriveSlug: deriveRepoSlug,
    });

    if (!result.ok) {
      const { code, message, suggestion } = result.error;
      console.error(formatError(createError(code, message, suggestion)));
      process.exitCode = 1;
      return;
    }

    console.log(`\x1b[32m✓\x1b[0m Mirror for '${result.slug}' created at ${result.path}`);
    console.log(`  Origin: ${result.url}`);
    console.log('  The next create will fetch only what changed since this clone.');
  });

export const mirrorCommand = new Command('mirror')
  .description('Manage per-repo git mirrors used to speed up create')
  .addCommand(mirrorAddCommand);
