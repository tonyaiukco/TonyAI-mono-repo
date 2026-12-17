// Disposable fixture only. Use a single read-only psql transaction, without loading Prisma credentials.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { checkAll } from '../../packages/db/scripts/runtime-role.mjs';
import { checkRoles } from '../scripts/migration-role-check.mjs';

const [, , host, id] = process.argv;
if (!/^unix:\/\//.test(host) || !/^[a-f0-9]{64}$/.test(id)) throw Error('Local fixture required');
const child = spawn('docker', ['--host', host, 'exec', '-i', id, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'dest'], {stdio:['pipe','pipe','inherit']});
const rows = createInterface({input:child.stdout})[Symbol.asyncIterator]();
let queue = Promise.resolve();
const tx = {
  $executeRawUnsafe: async sql => { child.stdin.write(sql+';\n'); },
  $queryRawUnsafe(sql) {
    queue = queue.then(async () => {
      child.stdin.write('SELECT coalesce(jsonb_agg(t),\'[]\'::jsonb) FROM ('+sql.trim().replace(/;$/,'')+') t;\n');
      return JSON.parse((await rows.next()).value);
    });
    return queue;
  },
};
child.stdin.write('BEGIN;\n');
try {
  const report = await checkRoles({ $transaction: (fn) => fn(tx) }, checkAll, 'owner-check');
  if (report.library_skipped || report.status !== 'PRIVILEGES_CHECKED') throw Error('Incomplete owner proof');
} finally {
  child.stdin.end('ROLLBACK;\n');
}
