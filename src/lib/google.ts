import { OAuth2Client } from "google-auth-library";

/** The public Web client ID of the Google Cloud project, or "" when Sign in with Google is off. */
export function googleClientId(): string {
  return (process.env.GOOGLE_CLIENT_ID ?? "").trim();
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
}

let client: OAuth2Client | null = null;

/**
 * Verifies a Google Identity Services ID token (signature, expiry, issuer and audience).
 * Throws when the token is not valid for our client ID.
 */
export async function verifyGoogleCredential(credential: string, audience: string): Promise<GoogleIdentity> {
  client ??= new OAuth2Client();
  const ticket = await client.verifyIdToken({ idToken: credential, audience });
  const p = ticket.getPayload();
  if (!p?.sub || !p.email) throw new Error("Google token has no account id or email");
  return { sub: p.sub, email: p.email.trim().toLowerCase(), emailVerified: p.email_verified === true, name: (p.name ?? "").trim() };
}
