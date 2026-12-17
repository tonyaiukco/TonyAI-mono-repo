// One private frame per process. The key and payload arrive through stdin only.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

try {
  const frame = readFileSync(0);
  const key = frame.subarray(0, 32);
  const aad = frame.subarray(32, 64);
  const input = frame.subarray(64);
  if (process.argv[2] === 'seal') {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    process.stdout.write(Buffer.concat([nonce, cipher.update(input), cipher.final(), cipher.getAuthTag()]));
  } else if (process.argv[2] === 'open') {
    const cipher = createDecipheriv('aes-256-gcm', key, input.subarray(0, 12));
    cipher.setAAD(aad);
    cipher.setAuthTag(input.subarray(-16));
    process.stdout.write(Buffer.concat([cipher.update(input.subarray(12, -16)), cipher.final()]));
  } else {
    process.exitCode = 1;
  }
} catch {
  process.exitCode = 1;
}
