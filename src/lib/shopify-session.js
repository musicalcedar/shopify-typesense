import { createHmac, timingSafeEqual } from 'node:crypto';

// Margen para diferencias de reloj entre Shopify y el servidor.
const CLOCK_SKEW_SECONDS = 5;

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * Valida el ID token (session token) que App Bridge adjunta a cada petición
 * de una app embebida. Es un JWT HS256 firmado con el client secret de la app.
 * Devuelve el payload si es válido, o null.
 * https://shopify.dev/docs/apps/build/authentication-authorization/session-tokens
 */
export function verifySessionToken(token, { clientId, clientSecret, shop }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;

  const expected = createHmac('sha256', clientSecret).update(`${header}.${payload}`).digest();
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let claims;
  try {
    if (decodePart(header).alg !== 'HS256') return null;
    claims = decodePart(payload);
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < now) return null;
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_SECONDS > now) return null;
  if (claims.aud !== clientId) return null;

  let destHost, issHost;
  try {
    destHost = new URL(claims.dest).hostname;
    issHost = new URL(claims.iss).hostname;
  } catch {
    return null;
  }
  if (destHost !== issHost) return null;
  // Solo la tienda propia: la app no debe responder a otra tienda que la instale.
  if (shop && destHost !== shop) return null;

  return claims;
}
