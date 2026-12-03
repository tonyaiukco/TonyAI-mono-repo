import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AuditModule } from '../audit/audit.module';
import { AuditService } from '../audit/audit.service';
import { UUID_SHAPE } from '../common/parse-uuid-param.pipe';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { reconcileHandovers } from './reconcile-handovers';

@Module({ imports: [PrismaModule, AuditModule] })
class ReconciliationModule {}

async function main(args: string[]) {
  const [organisationId, mode] = args;
  if (!organisationId || !UUID_SHAPE.test(organisationId) || args.length > 2 || (mode && mode !== '--apply')) {
    throw new Error('Invalid arguments');
  }
  const context = await NestFactory.createApplicationContext(ReconciliationModule, { logger: false, abortOnError: false });
  try {
    const db = context.get(PrismaService);
    const [role] = await db.$queryRaw<{ runtime: boolean }[]>`SELECT session_user = 'tonyai_runtime' AND current_user = session_user AS runtime`;
    if (!role?.runtime) throw new Error('Runtime connection required');
    const report = await db.$transaction(tx => reconcileHandovers(tx, context.get(AuditService), organisationId, mode === '--apply'),
      { timeout: 120000 });
    process.stdout.write(JSON.stringify(report) + '\n');
    if (report.ambiguous.length) process.exitCode = 2;
  } finally {
    await context.close();
  }
}

if (require.main === module) void main(process.argv.slice(2)).catch(() => {
  process.stderr.write('Reconciliation failed. Supply the organisation UUID, optionally followed by --apply, using the runtime database connection.\n');
  process.exitCode = 1;
});
