// Pluggable notifications. Default provider "log" writes to stdout so everything works without credentials.
// Configure with NOTIFIER=log|resend|webhook (+ RESEND_API_KEY / NOTIFY_FROM_EMAIL or NOTIFY_WEBHOOK_URL).

export interface Message {
  to: string;
  subject: string;
  text: string;
  /** Optional channel hint: email or sms */
  channel?: "email" | "sms";
}

export interface SendResult {
  provider: string;
  delivered: boolean;
  error?: string;
}

export interface Notifier {
  name: string;
  send(msg: Message): Promise<SendResult>;
}

export const logNotifier: Notifier = {
  name: "log",
  async send(msg) {
    if (process.env.NODE_ENV !== "test") {
      console.log(`[notify:${msg.channel ?? "email"}] to=${maskRecipient(msg.to)} subject="${msg.subject}" chars=${msg.text.length}`);
    }
    return { provider: "log", delivered: true };
  }
};

function maskRecipient(to: string) {
  if (to.includes("@")) {
    const [u, d] = to.split("@");
    return `${u.slice(0, 2)}***@${d}`;
  }
  return to.length > 4 ? `***${to.slice(-4)}` : "***";
}

export function resendNotifier(apiKey: string, from: string): Notifier {
  return {
    name: "resend",
    async send(msg) {
      try {
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from, to: [msg.to], subject: msg.subject, text: msg.text })
        });
        return { provider: "resend", delivered: r.ok, error: r.ok ? undefined : `HTTP ${r.status}` };
      } catch (e) {
        return { provider: "resend", delivered: false, error: (e as Error).message };
      }
    }
  };
}

export function webhookNotifier(url: string): Notifier {
  return {
    name: "webhook",
    async send(msg) {
      try {
        const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(msg) });
        return { provider: "webhook", delivered: r.ok, error: r.ok ? undefined : `HTTP ${r.status}` };
      } catch (e) {
        return { provider: "webhook", delivered: false, error: (e as Error).message };
      }
    }
  };
}

let override: Notifier | null = null;
/** Tests can swap the notifier */
export function setNotifier(n: Notifier | null) {
  override = n;
}

export function getNotifier(): Notifier {
  if (override) return override;
  const kind = process.env.NOTIFIER ?? "log";
  if (kind === "resend" && process.env.RESEND_API_KEY && process.env.NOTIFY_FROM_EMAIL) {
    return resendNotifier(process.env.RESEND_API_KEY, process.env.NOTIFY_FROM_EMAIL);
  }
  if (kind === "webhook" && process.env.NOTIFY_WEBHOOK_URL) return webhookNotifier(process.env.NOTIFY_WEBHOOK_URL);
  return logNotifier;
}
