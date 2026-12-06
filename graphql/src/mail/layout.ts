/**
 * The pieces of rox's mail layout (backend/templates/emails/base.html.twig and _partials/), as
 * functions returning HTML: inline styles and tables, as mail programs need them.
 * Every argument is plain text and gets escaped, except the ones named `html`.
 */

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const FONT = "font-family:Helvetica, Arial, sans-serif;";

export interface Link {
  label: string;
  url: string;
}

export function page(args: {
  locale: string;
  preheader: string;
  content: string;
  footer: { free: string; settings: Link; home: string; extra?: string };
}): string {
  const { footer } = args;
  const muted = `margin:0;${FONT}font-size:13px;line-height:20px;color:#64748b;text-align:center;`;
  return `<!doctype html>
<html lang="${escapeHtml(args.locale)}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>BeWelcome</title></head>
<body style="margin:0;padding:0;background:#fffaf4;-webkit-text-size-adjust:100%;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(args.preheader)}</span>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:#fffaf4;"><tr><td align="center" style="padding:28px 12px;text-align:center;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;margin:0 auto;border-collapse:separate;">
<tr><td bgcolor="#f37000" style="padding:18px 28px;background:#f37000;border-radius:20px 20px 0 0;text-align:left;"><a href="${escapeHtml(footer.home)}" style="${FONT}font-size:24px;line-height:35px;font-weight:bold;color:#ffffff;text-decoration:none;">BeWelcome</a></td></tr>
<tr><td bgcolor="#ffffff" style="padding:30px 32px 26px;background:#ffffff;border:1px solid #f1e8de;border-top:0;border-radius:0 0 20px 20px;text-align:left;">
${args.content}
</td></tr>
<tr><td align="center" style="padding:22px 28px 0;text-align:center;">
${footer.extra ?? ""}
<p style="${muted}margin-bottom:6px;">${escapeHtml(footer.free)}</p>
<p style="${muted}">&copy; ${new Date().getFullYear()} <a href="${escapeHtml(footer.home)}" style="color:#64748b;text-decoration:underline;">BeWelcome</a> &nbsp;&middot;&nbsp; <a href="${escapeHtml(footer.settings.url)}" style="color:#64748b;text-decoration:underline;">${escapeHtml(footer.settings.label)}</a></p>
</td></tr>
</table>
</td></tr></table>
</body>
</html>`;
}

export const eyebrow = (text: string) =>
  `<p style="margin:0 0 6px;${FONT}font-size:12px;line-height:16px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:#c2410c;">${escapeHtml(text)}</p>`;

export const title = (text: string) =>
  `<h1 style="margin:0 0 16px;${FONT}font-size:26px;line-height:32px;font-weight:bold;color:#0f172a;">${escapeHtml(text)}</h1>`;

export const heading = (text: string) =>
  `<p style="margin:0 0 12px;${FONT}font-size:15px;line-height:20px;font-weight:bold;color:#0f172a;">${escapeHtml(text)}</p>`;

/** Who the mail is about: an initial tile, the name and a line under it. */
export function person(name: string, meta: string): string {
  const initial = escapeHtml((name[0] ?? "?").toUpperCase());
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px;"><tr>
<!--notext--><td width="64" valign="middle" style="width:64px;padding-right:12px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="52" height="52" align="center" valign="middle" style="width:52px;height:52px;border-radius:26px;background:#fde6d2;${FONT}font-size:22px;font-weight:bold;color:#c2410c;text-align:center;">${initial}</td></tr></table></td><!--/notext-->
<td valign="middle" style="${FONT}vertical-align:middle;"><div style="font-size:18px;line-height:22px;font-weight:bold;color:#0f172a;">${escapeHtml(name)}</div>${
    meta ? `<div style="font-size:14px;line-height:20px;color:#64748b;">${escapeHtml(meta)}</div>` : ""
  }</td></tr></table>`;
}

/** A message as a chat bubble; `html` is the stored (escaped) message HTML. */
export const bubble = (html: string, time?: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 20px;"><tr><td style="padding:14px 18px 10px;background:#f1f5f9;border-radius:18px 18px 18px 6px;${FONT}font-size:16px;line-height:24px;color:#0f172a;">${html}${
    time ? `<div style="margin-top:4px;font-size:12px;line-height:16px;color:#94a3b8;text-align:right;">${escapeHtml(time)}</div>` : ""
  }</td></tr></table>`;

/** A text in a grey box (a reason to join a group, a forum post); `html` is already safe. */
export const box = (html: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 20px;"><tr><td style="padding:16px 20px;background:#f1f5f9;border-radius:16px;${FONT}font-size:16px;line-height:24px;color:#0f172a;">${html}</td></tr></table>`;

export const notice = (text: string, tone: "info" | "warn" = "info") => {
  const t = tone === "warn" ? { bg: "#fef3c7", fg: "#92400e", icon: "!" } : { bg: "#eef2f7", fg: "#334155", icon: "&#9432;" };
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 18px;"><tr><td width="28" valign="top" style="width:28px;padding:12px 0 12px 14px;background:${t.bg};border-radius:12px 0 0 12px;${FONT}font-size:15px;line-height:20px;font-weight:bold;color:${t.fg};">${t.icon}</td><td style="padding:12px 14px 12px 6px;background:${t.bg};border-radius:0 12px 12px 0;${FONT}font-size:14px;line-height:20px;color:${t.fg};">${escapeHtml(text)}</td></tr></table>`;
};

export const muted = (text: string) =>
  `<p style="margin:0 0 6px;${FONT}font-size:14px;line-height:20px;color:#64748b;">${escapeHtml(text)}</p>`;

export const paragraph = (text: string) =>
  `<p style="margin:0 0 16px;${FONT}font-size:16px;line-height:24px;color:#0f172a;">${escapeHtml(text)}</p>`;

function button(link: Link, primary: boolean): string {
  return `<td style="padding:0 8px 8px 0;"><table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;"><tr><td align="center" bgcolor="${primary ? "#f37000" : "#ffffff"}" style="border-radius:999px;${primary ? "" : "border:1px solid #e2e8f0;"}text-align:center;"><a href="${escapeHtml(link.url)}" style="display:block;padding:13px 26px;${FONT}font-size:16px;line-height:20px;font-weight:bold;color:${primary ? "#ffffff" : "#0f172a"};text-decoration:none;border-radius:999px;">${escapeHtml(link.label)}</a></td></tr></table></td>`;
}

export const buttons = (primary: Link, secondary?: Link | null) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>${button(primary, true)}${secondary ? button(secondary, false) : ""}</tr></table>`;

/** A centred line of the footer (rox's footer_extra blocks), html as given. */
export const footerLine = (html: string) =>
  `<p style="margin:0 0 10px;${FONT}font-size:13px;line-height:20px;color:#64748b;text-align:center;">${html}</p>`;

export const footerLink = (link: Link) =>
  `<a href="${escapeHtml(link.url)}" style="color:#64748b;font-weight:normal;text-decoration:underline;">${escapeHtml(link.label)}</a>`;

export const smallLinks = (links: Link[]) =>
  `<p style="margin:8px 0 0;${FONT}font-size:13px;line-height:20px;color:#64748b;">${links
    .map((l) => `<a href="${escapeHtml(l.url)}" style="color:#64748b;text-decoration:underline;">${escapeHtml(l.label)}</a>`)
    .join(" &nbsp;&middot;&nbsp; ")}</p>`;

export interface StayCard {
  kind: string;
  status: string;
  tone: "pending" | "maybe" | "success" | "danger";
  arrival: { label: string; day: string; date: string; year: string };
  departure: { label: string; day: string; date: string; year: string } | null;
  nights: string | null;
  facts: string[];
}

/** The stay a hosting request is about: kind and status, arrival, nights, departure, facts. */
export function stay(card: StayCard): string {
  const pills = {
    pending: { bg: "#fef3c7", fg: "#b45309", icon: "&#9203; " },
    maybe: { bg: "#fef3c7", fg: "#b45309", icon: "? " },
    success: { bg: "#dcfce7", fg: "#15803d", icon: "&#10003; " },
    danger: { bg: "#fee2e2", fg: "#b91c1c", icon: "&#10005; " },
  };
  const pill = pills[card.tone];
  const struck = card.tone === "danger" ? "text-decoration:line-through;color:#94a3b8;" : "";
  const day = (d: StayCard["arrival"], align: "left" | "right") =>
    `<td width="40%" valign="middle" align="${align}" style="width:40%;${FONT}text-align:${align};vertical-align:middle;"><div style="font-size:12px;line-height:16px;font-weight:bold;color:#64748b;">${escapeHtml(d.label)} &middot; ${escapeHtml(d.day)}</div><div style="font-size:20px;line-height:26px;font-weight:bold;color:#0f172a;${struck}">${escapeHtml(d.date)} <span style="font-weight:normal;color:#94a3b8;">${escapeHtml(d.year)}</span></div></td>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 20px;border-collapse:separate;"><tr><td style="padding:16px 18px 12px;background:#ffffff;border:1px solid #f3e8dc;border-radius:16px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
<td style="${FONT}font-size:15px;line-height:20px;font-weight:bold;color:#0f172a;"><span style="color:#ea7a2e;">&#9679;</span>&nbsp; ${escapeHtml(card.kind)}</td>
<td align="right" style="text-align:right;"><span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${pill.bg};color:${pill.fg};${FONT}font-size:13px;line-height:18px;font-weight:bold;white-space:nowrap;">${pill.icon}${escapeHtml(card.status)}</span></td></tr></table>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:12px;border-bottom:1px solid #f1f5f9;"><tr>
${day(card.arrival, "left")}
<td width="20%" align="center" valign="middle" style="width:20%;padding:0 6px 12px;text-align:center;">${
    card.nights
      ? `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:#f1f5f9;color:#334155;${FONT}font-size:13px;line-height:18px;font-weight:bold;white-space:nowrap;">${escapeHtml(card.nights)}</span>`
      : ""
  }</td>
${card.departure ? day(card.departure, "right") : `<td width="40%"></td>`}</tr></table>
<p style="margin:10px 0 0;${FONT}font-size:14px;line-height:20px;color:#475569;">${card.facts.map(escapeHtml).join(" &nbsp;·&nbsp; ")}</p>
</td></tr></table>`;
}

/** The plain-text part of a mail, from its HTML. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|title|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<span style="display:none[^>]*>[\s\S]*?<\/span>/i, "")
    .replace(/<!--notext-->[\s\S]*?<!--\/notext-->/g, "")
    .replace(/<div/gi, "\n<div")
    .replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, url: string, label: string) => `${label} (${url})`)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h1|div|tr|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&middot;/g, "·")
    .replace(/&copy;/g, "©")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A code to type in (the registration key). */
export const code = (text: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;"><tr><td style="padding:12px 18px;background:#f1f5f9;border-radius:12px;font-family:Menlo, Consolas, monospace;font-size:20px;line-height:26px;letter-spacing:2px;color:#0f172a;">${escapeHtml(text)}</td></tr></table>`;
