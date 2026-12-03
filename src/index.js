#!/usr/bin/env node

import { program } from 'commander';
import { botCommand } from './commands/bot.js';

program
  .name('us-visa-bot')
  .description('Automated US visa appointment rescheduling bot')
  .version('0.0.1');

program
  .command('bot')
  .description('Monitor and reschedule visa appointments')
  .requiredOption('-c, --current <date>', 'current booked date')
  .option('-t, --target <date>', 'target date to stop at')
  .option('-m, --min <date>', 'minimum date acceptable')
  .option('--max <date>', 'latest date acceptable (overrides MAX_DATE)')
  .option('--month-step-down', 'require at least one calendar month of improvement per booking')
  .option('--dry-run', 'only log what would be booked without actually booking')
  .action(botCommand);

// Default command for backward compatibility
program
  .requiredOption('-c, --current <date>', 'current booked date')
  .option('-t, --target <date>', 'target date to stop at')
  .option('-m, --min <date>', 'minimum date acceptable')
  .option('--max <date>', 'latest date acceptable (overrides MAX_DATE)')
  .option('--month-step-down', 'require at least one calendar month of improvement per booking')
  .option('--dry-run', 'only log what would be booked without actually booking')
  .action(botCommand);

program.parse();
