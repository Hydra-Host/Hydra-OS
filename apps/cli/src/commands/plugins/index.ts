import { Command } from 'commander';
import { registerDoctorCommand } from './doctor.js';

export function registerPluginsCommands(program: Command): void {
  const plugins = program.command('plugins').description('Hub plugin status for the instance operator and staff');

  registerDoctorCommand(plugins);
}
