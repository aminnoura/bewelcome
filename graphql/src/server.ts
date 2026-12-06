import { createServer } from "node:http";
import { config } from "./config.ts";
import { prisma } from "./db.ts";
import { createApp } from "./app.ts";
import { avatarImage, verifyAvatarRequest } from "./member/avatar.ts";
import { galleryImage, verifyGalleryRequest } from "./member/gallery.ts";
import { agoraNotificationsOff, verifyAgoraOffRequest } from "./member/agora.ts";
import { translator } from "./mail/translate.ts";
import { escapeHtml } from "./mail/layout.ts";
import { startScheduler, stopScheduler } from "./jobs/scheduler.ts";
import { serveWeb } from "./web.ts";

const yoga = createApp(prisma);

const server = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  if (req.url?.startsWith("/avatars/")) {
    void serveAvatar(new URL(req.url, "http://local"), res);
    return;
  }
  if (req.url?.startsWith("/gallery/")) {
    void serveGallery(new URL(req.url, "http://local"), res);
    return;
  }
  if (req.url?.startsWith("/agora/notifications/off/") && req.method === "GET") {
    void agoraOff(new URL(req.url, "http://local"), res);
    return;
  }
  if (config.webDir && (req.method === "GET" || req.method === "HEAD") && !req.url?.startsWith("/graphql")) {
    void serveWeb(config.webDir, req, res);
    return;
  }
  void yoga(req, res, { clientAddress: req.socket.remoteAddress ?? "unknown" });
});

/** A profile picture behind a signed link (Member.avatarUrl); 404 when there is none. */
async function serveAvatar(url: URL, res: import("node:http").ServerResponse): Promise<void> {
  try {
    const ok = verifyAvatarRequest(url);
    const image = ok ? await avatarImage(ok.memberId, ok.size) : null;
    if (!ok) return void res.writeHead(403, { "content-type": "text/plain" }).end("forbidden");
    if (!image) return void res.writeHead(404, { "content-type": "text/plain" }).end("no picture");
    res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "private, max-age=86400", "access-control-allow-origin": "*" }).end(image);
  } catch (err) {
    console.error("[avatar]", err);
    res.writeHead(500).end();
  }
}

/** A gallery picture behind a signed link (GalleryItems.url); 404 when it's gone or its owner left. */
async function serveGallery(url: URL, res: import("node:http").ServerResponse): Promise<void> {
  try {
    const ok = verifyGalleryRequest(url);
    if (!ok) return void res.writeHead(403, { "content-type": "text/plain" }).end("forbidden");
    const image = await galleryImage(prisma, ok.id, ok.size);
    if (!image) return void res.writeHead(404, { "content-type": "text/plain" }).end("no picture");
    res
      .writeHead(200, {
        "content-type": image.mime.startsWith("image/") ? image.mime : "application/octet-stream",
        "cache-control": "private, max-age=86400",
        "x-content-type-options": "nosniff",
        "access-control-allow-origin": "*",
      })
      .end(image.bytes);
  } catch (err) {
    console.error("[gallery]", err);
    res.writeHead(500).end();
  }
}

/** The link in a new member's first agora mail: stops the BeWelcome forum's mails (rox's agora_notifications_off). */
async function agoraOff(url: URL, res: import("node:http").ServerResponse): Promise<void> {
  try {
    const memberId = verifyAgoraOffRequest(url);
    if (memberId == null) return void res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    await agoraNotificationsOff(prisma, memberId);
    const member = await prisma.member.findUnique({ where: { id: memberId }, select: { Locale: true } });
    const t = await translator(prisma, member?.Locale || "en", ["forum.agora.notifications.off"]);
    const text = t(
      "forum.agora.notifications.off",
      {},
      "You won't get mails about the BeWelcome forum any more. You can switch them on again in your forum subscriptions.",
    );
    res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>BeWelcome</title>` +
          `<p style="font-family:Helvetica,Arial,sans-serif;max-width:32em;margin:3em auto;padding:0 1em;line-height:1.5">${escapeHtml(text)}</p>`,
      );
  } catch (err) {
    console.error("[agora]", err);
    res.writeHead(500).end();
  }
}

server.listen(config.port, () => {
  console.log(`BeWelcome GraphQL on http://localhost:${config.port}/graphql`);
  if (config.runJobs) startScheduler(prisma);
});

const shutdown = () => {
  stopScheduler();
  server.close(() => void prisma.$disconnect().then(() => process.exit(0)));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
