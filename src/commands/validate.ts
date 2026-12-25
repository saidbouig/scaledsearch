import chalk from 'chalk';
import { isInitialized, loadConfig, getMigrationsDir } from '../config/config';
import { loadMigrations } from '../migration/parser';
import { MigrationHistory } from '../migration/history';
import { createEngine } from '../engine/factory';
import { isAuthError, authErrorMessage } from '../util/errors';
import { validateMigrations } from '../migration/validator';

export async function validateCommand(): Promise<void> {
  const cwd = process.cwd();

  if (!isInitialized(cwd)) {
    console.log(chalk.red('Not initialized.') + ` Run ${chalk.cyan('scaledsearch migrate init')} first.`);
    process.exit(1);
  }

  const config = loadConfig(cwd);
  const migrationsDir = getMigrationsDir(cwd);
  const migrations = loadMigrations(migrationsDir);

  if (migrations.length === 0) {
    console.log(chalk.yellow('No migration files found.'));
    return;
  }

  // Try to get applied history for checksum validation
  let applied: any[] = [];
  try {
    const engine = await createEngine(config);
    await engine.connect();
    const history = new MigrationHistory(engine, config.history.index);
    applied = await history.getApplied();
  } catch (err: any) {
    if (isAuthError(err)) {
      console.error(chalk.red(authErrorMessage(err, config.connection.host)));
      process.exit(1);
    }
    // Offline — validate filesystem only
  }

  const result = validateMigrations(migrations, applied);

  if (result.errors.length > 0) {
    console.log(chalk.red.bold('Validation FAILED:\n'));
    result.errors.forEach(e => console.log(`  ${chalk.red('✗')} ${e}`));
  }

  if (result.warnings.length > 0) {
    console.log(chalk.yellow.bold('\nWarnings:\n'));
    result.warnings.forEach(w => console.log(`  ${chalk.yellow('⚠')} ${w}`));
  }

  if (result.valid) {
    console.log(chalk.green(`✓ All ${migrations.length} migration(s) valid.`));
  } else {
    process.exit(1);
  }
}
