import {
  isTicket, newTicket, openRequest, sealRequest, TicketError, ticketId, ticketRef, TICKET_PREFIX,
} from '../../src/security/tickets';

describe('export tickets', () => {
  test('a ticket is xct_ and 32 random bytes; its id is their SHA-256, its ref the id\'s first 12 hex digits', () => {
    const ticket = newTicket();
    expect(ticket).toMatch(/^xct_[A-Za-z0-9_-]{43}$/);
    expect(ticket.startsWith(TICKET_PREFIX)).toBe(true);
    expect(isTicket(ticket)).toBe(true);
    expect(newTicket()).not.toBe(ticket);
    expect(ticketId(ticket)).toHaveLength(32);
    expect(ticketRef(ticket)).toBe(ticketId(ticket).toString('hex').slice(0, 12));
    expect(ticketId(ticket).toString('base64url')).not.toBe(ticket.slice(4));
  });

  test('what isn\'t a ticket is refused', () => {
    for (const value of ['', 'xct_', 'xct_short', `Bearer ${newTicket()}`, newTicket().slice(1), `${newTicket()}x`, 'a.b.c']) {
      expect(isTicket(value)).toBe(false);
      expect(() => ticketId(value)).toThrow(TicketError);
    }
  });

  test('the export is sealed under the ticket: it opens with the ticket alone, and not once changed', () => {
    const ticket = newTicket();
    const request = { runId: 'r-1', sql: 'SELECT * FROM t WHERE a = {{a}}', parameters: { a: { type: 'text', value: 'secret-value' } } };
    const sealed = sealRequest(ticket, request);
    expect(sealed.toString('latin1')).not.toContain('secret-value');
    expect(sealed.toString('latin1')).not.toContain('SELECT');
    expect(openRequest(ticket, sealed)).toEqual(request);
    // Sealed twice, two nonces.
    expect(sealRequest(ticket, request).equals(sealed)).toBe(false);
    expect(() => openRequest(newTicket(), sealed)).toThrow(TicketError);
    const changed = Buffer.from(sealed);
    changed[changed.length - 1] = changed[changed.length - 1] === 0 ? 1 : 0;
    expect(() => openRequest(ticket, changed)).toThrow(TicketError);
    expect(() => openRequest(ticket, sealed.subarray(0, 20))).toThrow(TicketError);
  });
});
