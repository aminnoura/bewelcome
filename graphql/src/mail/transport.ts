/**
 * Where mail goes: SMTP when SMTP_URL is set (locally MailPit, like rox's MAILER_DSN), otherwise
 * a log line per mail. Tests swap in a MemoryMailer.
 */
import nodemailer from "nodemailer";
import { config } from "../config.ts";

export interface Address {
  address: string;
  name: string;
}

export interface OutgoingMail {
  from: Address;
  to: Address;
  subject: string;
  html: string;
  text: string;
  /** For tests and logs: the rox template the mail corresponds to. */
  template: string;
  /** Extra headers (Message-ID, In-Reply-To, References for forum threads). */
  headers?: Record<string, string>;
}

export interface Mailer {
  send(mail: OutgoingMail): Promise<void>;
}

function withoutMessageId(headers: Record<string, string> | undefined): Record<string, string> {
  const { ["Message-ID"]: _, ...rest } = headers ?? {};
  return rest;
}

class SmtpMailer implements Mailer {
  private transport;
  constructor(url: string) {
    this.transport = nodemailer.createTransport(url);
  }
  async send(mail: OutgoingMail): Promise<void> {
    await this.transport.sendMail({
      from: mail.from,
      to: mail.to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      ...(mail.headers?.["Message-ID"] ? { messageId: mail.headers["Message-ID"] } : {}),
      headers: { "X-BeWelcome-Template": mail.template, ...withoutMessageId(mail.headers) },
    });
  }
}

class LogMailer implements Mailer {
  async send(mail: OutgoingMail): Promise<void> {
    console.info(`[mail] not sent (no SMTP_URL): ${mail.template} to ${mail.to.name}: ${mail.subject}`);
  }
}

export class MemoryMailer implements Mailer {
  sent: OutgoingMail[] = [];
  async send(mail: OutgoingMail): Promise<void> {
    this.sent.push(mail);
  }
}

let current: Mailer = config.mail.smtpUrl ? new SmtpMailer(config.mail.smtpUrl) : new LogMailer();

export function mailer(): Mailer {
  return current;
}

export function setMailer(next: Mailer): void {
  current = next;
}
