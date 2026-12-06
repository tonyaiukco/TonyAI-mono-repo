import { Prisma } from '@tonyai/db';

/** A trigger's SQLSTATE and message, from either framing Prisma 6 gives a RAISE. */
export function triggerRaise(e: unknown, codes: readonly string[]): { sqlstate: string; message: string } | null {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2010') {
    const meta = e.meta as { code?: unknown; message?: unknown } | undefined;
    if (typeof meta?.code === 'string' && codes.includes(meta.code) && typeof meta.message === 'string') {
      return { sqlstate: meta.code, message: meta.message };
    }
    return null;
  }
  if (e instanceof Prisma.PrismaClientUnknownRequestError) {
    // Anchored on the engine's own framing, so text elsewhere in the message
    // cannot be read as a code.
    const match = /PostgresError \{ code: "([A-Z0-9]{5})", message: "([^"]*)"/.exec(e.message);
    if (match && codes.includes(match[1]!)) return { sqlstate: match[1]!, message: match[2]! };
  }
  return null;
}
