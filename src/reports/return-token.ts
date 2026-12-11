// A return token is the key to one report: the owner's lost report or the holder's found report.
// Whoever has the link has the report, so the token is long, random and made in one place only.
// See docs/adr/0004-a-return-link-is-the-key.md.
import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** 24 bytes from the secure generator: 192 random bits, so guessing a token is pointless. */
const RETURN_TOKEN_BYTES = 24;

/** The only shape a token can have: 32 base64url characters (24 bytes, no padding). */
export const RETURN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

/** The one way to make a return token. Every place that creates a report calls it. */
export function newReturnToken(): string {
  return randomBytes(RETURN_TOKEN_BYTES).toString('base64url');
}

/** Whether a value could be a token at all. Decided without asking the database. */
export function isReturnTokenShape(value: unknown): value is string {
  return typeof value === 'string' && RETURN_TOKEN_PATTERN.test(value);
}

/**
 * The one answer for a link that opens nothing: an unknown token, a malformed one, or a token of
 * the other kind of report. Always this status and this body, so the answer says nothing about
 * whether a link was ever real.
 */
export const LINK_NOT_FOUND = { error: 'not_found' } as const;

export function sendLinkNotFound(reply: FastifyReply) {
  return reply.code(404).header('cache-control', 'no-store').send(LINK_NOT_FOUND);
}

/**
 * The first step of every by-token route, before the body is read and before the database is
 * asked: answers must not be cached, and a token of the wrong shape is refused here.
 */
export async function guardByTokenRoute(req: FastifyRequest, reply: FastifyReply) {
  reply.header('cache-control', 'no-store');
  const { token } = req.params as { token?: unknown };
  if (!isReturnTokenShape(token)) return sendLinkNotFound(reply);
}

// Matches the path of every by-token route, with or without a token after it.
const BY_TOKEN_PATH = /^\/(?:lost|found)-reports\/by-token(?:[/?#]|$)/;

/** Whether a request path is (or tries to be) one of the by-token routes. */
export function isByTokenPath(url: string) {
  return BY_TOKEN_PATH.test(url);
}

// Anything of a token's shape, wherever it sits: a mistyped route, or the web page's own path sent
// to the API by mistake. No id in this app is 32 characters long, so nothing else is cut.
const TOKEN_SHAPED = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g;

/** The path with any return token replaced, for logs and for answers that echo the path. */
export function redactReturnToken(url: string) {
  return url
    .replace(/(\/(?:lost|found)-reports\/by-token\/)[^/?#]+/, '$1[redacted]')
    .replace(TOKEN_SHAPED, '[redacted]');
}
