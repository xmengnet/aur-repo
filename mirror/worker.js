// Serve the xmengnet pacman mirror from an R2 bucket.
//
// Bucket layout (written by .github/workflows/publish.yml):
//   archlinux/x86_64/xmengnet.db
//   archlinux/x86_64/xmengnet.db.sig
//   archlinux/x86_64/xmengnet.files
//   archlinux/x86_64/xmengnet.files.sig
//   archlinux/x86_64/xmengnet-keyring.asc
//   archlinux/x86_64/<pkg>-<ver>-x86_64.pkg.tar.zst
//   archlinux/x86_64/<pkg>-<ver>-x86_64.pkg.tar.zst.sig
//
// Only versioned package files are cached at the edge: the database and its
// signature change on every publish, so they are always read from R2 (they
// are about 2 KB). Range requests bypass the cache so resumed downloads keep
// working.

const PREFIX = "/archlinux/";
const IMMUTABLE = /\.pkg\.tar\.zst(\.sig)?$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed\n", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }

    if (url.pathname === "/" || url.pathname === "/archlinux" || url.pathname === "/archlinux/") {
      return index(env, url);
    }

    if (!url.pathname.startsWith(PREFIX)) {
      return new Response("Not Found\n", { status: 404 });
    }

    const key = decodeURIComponent(url.pathname.slice(1));
    const range = request.headers.get("range");
    const cacheable = IMMUTABLE.test(key) && range === null;
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: "GET" });

    if (cacheable) {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    }

    const object = await env.BUCKET.get(key, range ? { range: request.headers } : undefined);
    if (object === null) {
      return new Response("Not Found\n", { status: 404 });
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("accept-ranges", "bytes");
    if (object.uploaded) {
      headers.set("last-modified", object.uploaded.toUTCString());
    }

    // pacman sends If-Modified-Since for the database; R2 bindings do not
    // answer conditional requests, so compare against the upload time here.
    if (!range && object.uploaded) {
      const since = Date.parse(request.headers.get("if-modified-since") ?? "");
      if (!Number.isNaN(since) && object.uploaded.getTime() <= since) {
        return new Response(null, { status: 304, headers });
      }
    }

    if (object.range) {
      const { offset, length } = resolveRange(object.range, object.size);
      headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
      headers.set("content-length", String(length));
      headers.set("cache-control", "no-store");
      return new Response(request.method === "HEAD" ? null : object.body, {
        status: 206,
        headers,
      });
    }

    headers.set("content-length", String(object.size));
    headers.set("cache-control", cacheable ? "public, max-age=31536000, immutable" : "no-store");

    const response = new Response(request.method === "HEAD" ? null : object.body, {
      status: 200,
      headers,
    });

    if (cacheable && request.method === "GET") {
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  },
};

// R2 reports a suffix range ("bytes=-500") as `suffix` instead of offset and
// length, so both shapes have to be turned into a byte window.
function resolveRange(range, size) {
  if (range.suffix !== undefined) {
    const length = Math.min(range.suffix, size);
    return { offset: size - length, length };
  }
  const offset = range.offset ?? 0;
  return { offset, length: range.length ?? size - offset };
}

async function index(env, url) {
  const listing = await env.BUCKET.list({ prefix: PREFIX.slice(1), delimiter: "/" });
  const rows = listing.delimitedPrefixes
    .map((p) => {
      const name = p.slice(PREFIX.length - 1).replace(/\/$/, "");
      return `<li><a href="/${p}">${name}</a></li>`;
    })
    .join("\n");

  const body = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>xmengnet pacman mirror</title>
<style>
  body { font: 15px/1.6 system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1rem; }
  pre { background: #f4f4f5; padding: 1rem; overflow-x: auto; }
  code { font-family: ui-monospace, monospace; }
</style>
<h1>xmengnet pacman mirror</h1>
<p>把下面这段加到 <code>/etc/pacman.conf</code>：</p>
<pre>[xmengnet]
Server = ${url.origin}/archlinux/$arch
SigLevel = PackageRequired DatabaseRequired</pre>
<p>公钥：<a href="/archlinux/x86_64/xmengnet-keyring.asc">xmengnet-keyring.asc</a></p>
<ul>
${rows}
</ul>
`;

  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
