/**
 * Response headers set on every route (next.config.ts).
 *
 * Referrer-Policy is no-referrer because a share link carries its secret in the path and must not
 * leak to another site. The content security policy allows only our own origin plus the two font
 * hosts the root layout links; inline script and style stay allowed for now because Next's server
 * rendering emits both. A nonce-based policy is a milestone 2 item ahead of the penetration test.
 * There is no form-action directive on purpose: sign-in posts a server action that redirects to
 * CLEAR, ID.me or Medicare.gov, and browsers apply form-action to that redirect.
 */
export function contentSecurityPolicy(dev: boolean): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    `connect-src 'self'${dev ? " ws:" : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function securityHeaders(dev = process.env.NODE_ENV !== "production"): { key: string; value: string }[] {
  return [
    { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "no-referrer" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
    { key: "Content-Security-Policy", value: contentSecurityPolicy(dev) },
  ];
}
