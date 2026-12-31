// AES-256-GCM encryption for secrets stored in the database (2FA secrets, webhook signing secrets).
// Key: SECRETS_KEY if set, otherwise derived from JWT_SECRET. Values sealed before SECRETS_KEY was
// added stay readable (the JWT_SECRET-derived key is tried second).
import crypto from "node:crypto";
import { env } from "./env";

const derive = (material: string) => crypto.createHash("sha256").update(`stocksathi-secretbox:${material}`).digest();
const key = () => derive(process.env.SECRETS_KEY || env.jwtSecret);
const readKeys = () => (process.env.SECRETS_KEY ? [derive(process.env.SECRETS_KEY), derive(env.jwtSecret)] : [derive(env.jwtSecret)]);

export function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1.${iv.toString("base64url")}.${c.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
}

export function open(sealed: string): string {
  const [v, iv, tag, data] = sealed.split(".");
  if (v !== "v1") throw new Error("Unknown secret format");
  let lastError: unknown;
  for (const k of readKeys()) {
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64url"));
      d.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
