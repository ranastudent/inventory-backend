import { prisma } from "../lib/prisma";
import { sendSms } from "../lib/sms";
import { addDays } from "../lib/time";

export function dueReminderText(lang: string, customer: string, shop: string, due: string, phone?: string | null) {
  if (lang === "en") return `Dear ${customer}, your due at ${shop} is Tk ${due}. Please pay at your convenience.${phone ? ` ${phone}` : ""} - ${shop}`;
  return `প্রিয় ${customer}, ${shop}-এ আপনার বাকি ৳${due}। সুবিধামতো সময়ে পরিশোধ করুন।${phone ? ` ${phone}` : ""} - ${shop}`;
}

/** Sends one reminder to a customer with due and records lastReminderAt. */
export async function remindCustomer(businessId: string, customerId: string) {
  const c = await prisma.customer.findFirstOrThrow({ where: { id: customerId, businessId }, include: { business: true } });
  const log = await sendSms({
    businessId,
    to: c.phone ?? "",
    customerId: c.id,
    kind: "DUE_REMINDER",
    message: dueReminderText(c.business.language, c.name, c.business.name, c.balanceDue.toString(), c.business.phone)
  });
  if (log.delivered) await prisma.customer.update({ where: { id: c.id }, data: { lastReminderAt: new Date() } });
  return log;
}

/** Automatic due reminders: every customer with due and a phone, at most once per business.dueReminderDays. */
export async function runDueReminders(now = new Date()) {
  const businesses = await prisma.business.findMany({ where: { dueReminderDays: { gt: 0 }, isDemo: false }, select: { id: true, dueReminderDays: true } });
  const results = [];
  for (const b of businesses) {
    const cutoff = addDays(now, -b.dueReminderDays);
    const customers = await prisma.customer.findMany({
      where: { businessId: b.id, balanceDue: { gt: 0 }, phone: { not: null }, OR: [{ lastReminderAt: null }, { lastReminderAt: { lt: cutoff } }] },
      select: { id: true },
      take: 500
    });
    let sent = 0;
    let failed = 0;
    for (const c of customers) {
      const log = await remindCustomer(b.id, c.id);
      if (log.delivered) sent++;
      else failed++;
    }
    if (customers.length) results.push({ businessId: b.id, sent, failed });
  }
  return { job: "due-reminders", businesses: results.length, results };
}
