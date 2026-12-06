import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

/**
 * The app's web build (WEB_DIR): files as they are, anything else gets index.html (the app
 * routes on the client). Hashed bundles under /_expo/ are cached for good.
 */
export async function serveWeb(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = decodeURIComponent(new URL(req.url ?? "/", "http://local").pathname);
  const file = normalize(join(root, path));
  const inside = file === root || file.startsWith(root.endsWith(sep) ? root : root + sep);
  try {
    const body = inside && extname(file) ? await readFile(file) : null;
    if (body) {
      const immutable = path.startsWith("/_expo/") || path.startsWith("/assets/");
      res.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      });
      return void res.end(req.method === "HEAD" ? undefined : body);
    }
  } catch {
    // not a file: the app's page below
  }
  try {
    const index = await readFile(join(root, "index.html"));
    res.writeHead(200, { "content-type": TYPES[".html"], "cache-control": "no-cache" });
    res.end(req.method === "HEAD" ? undefined : index);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" }).end("not found");
  }
}
