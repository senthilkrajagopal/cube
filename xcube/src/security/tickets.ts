import crypto from 'crypto';

/**
 * Export tickets (wechart's AC-8975): a short-lived, single-use credential
 * for one export or one procedure's rows. A service token mints one
 * (`POST …/connections/{name}/export-tickets`), naming the export whole;
 * whoever holds it may run that export once, and nothing else, by
 * presenting it (`POST /v1/semantic/export-tickets/redeem`). wechart's
 * engine pods read an export this way without holding the API's signing key.
 *
 * The ticket is 32 random bytes. xcube's store holds its SHA-256 alone, and
 * the export it names sealed (AES-256-GCM) under a key derived from the
 * ticket: the store's rows let no one redeem a ticket, or read what it runs.
 */

/** What every ticket starts with: a ticket is told from a JWT or an admin token at a glance. */
export const TICKET_PREFIX = 'xct_';

/** How long a ticket lives when its mint names no `ttlSeconds`, and the range it may name. */
export const TICKET_TTL_S = 120;
export const TICKET_TTL_RANGE_S = { min: 5, max: 900 };

/** What a ticket may run: an export's rows, or a procedure's. */
export type TicketRoute = 'export' | 'procedure';

const TICKET = /^xct_([A-Za-z0-9_-]{43})$/;
const SEAL_INFO = 'xcube export ticket v1';

export class TicketError extends Error {}

/** A new ticket: `xct_` and 32 random bytes, base64url. */
export function newTicket(): string {
  return `${TICKET_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

function secretOf(ticket: string): Buffer {
  const match = TICKET.exec(ticket);
  if (!match) {
    throw new TicketError('Not an export ticket');
  }
  const secret = Buffer.from(match[1], 'base64url');
  if (secret.length !== 32) {
    throw new TicketError('Not an export ticket');
  }
  return secret;
}

/** Whether a string has a ticket's shape (it may still be unknown, spent or expired). */
export function isTicket(value: string): boolean {
  return TICKET.test(value);
}

/** The ticket's id in the store: its SHA-256. */
export function ticketId(ticket: string): Buffer {
  return crypto.createHash('sha256').update(secretOf(ticket)).digest();
}

/** A ticket's name in logs: the first 12 hex digits of its id, which open nothing. */
export function ticketRef(ticket: string): string {
  return ticketId(ticket).toString('hex').slice(0, 12);
}

function keyOf(secret: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(0), SEAL_INFO, 32));
}

/** The export a ticket names, sealed under a key only the ticket gives: its nonce, tag and ciphertext. */
export function sealRequest(ticket: string, request: unknown): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyOf(secretOf(ticket)), iv);
  const sealed = Buffer.concat([cipher.update(JSON.stringify(request), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]);
}

/** The export a ticket names, opened with the ticket. */
export function openRequest(ticket: string, sealed: Buffer): unknown {
  if (sealed.length < 28) {
    throw new TicketError('The ticket\'s export can\'t be read');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyOf(secretOf(ticket)), sealed.subarray(0, 12));
    decipher.setAuthTag(sealed.subarray(12, 28));
    const text = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8');
    return JSON.parse(text);
  } catch {
    throw new TicketError('The ticket\'s export can\'t be read');
  }
}
