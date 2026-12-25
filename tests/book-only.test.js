const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

test("the book and authenticated editor are the only pages served", async (t) => {
  const storageDir = await mkdtemp(join(tmpdir(), "crazyland-book-test-"));
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATA_DIR: join(storageDir, "data"),
    UPLOADS_DIR: join(storageDir, "uploads"),
    SESSIONS_DIR: join(storageDir, "sessions"),
    DISCORD_CLIENT_ID: "test-client",
    DISCORD_CLIENT_SECRET: "test-secret",
    DISCORD_REDIRECT_URI: "https://example.test/auth/discord/callback",
    SESSION_SECRET: "local-test-session-secret",
    ADMIN_DISCORD_ID: "test-admin"
  });

  const app = require("../server.js");
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(storageDir, { recursive: true, force: true });
  });

  const origin = "http://127.0.0.1:" + server.address().port;
  const httpFetch = globalThis.fetch;
  const request = (path, options = {}) => httpFetch(origin + path, { redirect: "manual", ...options });

  await t.test("the reader loads its assets and still exposes the health check", async () => {
    const reader = await request("/");
    assert.equal(reader.status, 200);
    assert.match(reader.headers.get("content-security-policy"), /img-src [^;]*blob:/);
    assert.match(reader.headers.get("content-security-policy"), /script-src 'self' 'unsafe-inline'(?:;|$)/);
    const markup = await reader.text();
    assert.match(markup, /<title>Crazyland · Book preview<\/title>/);
    assert.doesNotMatch(markup, /mobile-page|mobileLayout/);
    assert.match(markup, /@media \(orientation: landscape\) and \(pointer: coarse\) and \(max-height: 540px\)/);
    assert.match(markup, /\.rotate-hint \{ display: grid;/);
    assert.match(markup, /book\.addEventListener\('pointerup'/);
    assert.doesNotMatch(markup, /data-mobile-turn|class="mobile-reader"|class="mobile-bookmarks"/);

    const assets = [
      "arrow1.png", "arrow2.png", "arrow3.png", "BATMOS.TTF", "book-data.js", "cover.png",
      "marker.png", "page-content.css", "page-turn-sounds.wav", "paper-original.png",
      "paper-torn.png", "stitches.png"
    ];
    for (const asset of assets) {
      const response = await request("/book-assets/" + asset, { method: "HEAD" });
      assert.equal(response.status, 200, asset);
      assert.ok(Number(response.headers.get("content-length")) > 0, asset);
    }
    const font = await request("/book-assets/BATMOS.TTF", { method: "HEAD" });
    assert.match(font.headers.get("content-type"), /^font\/ttf(?:;|$)/);
    const stylesheet = await request("/book-assets/page-content.css");
    assert.match(await stylesheet.text(), /url\("\/book-assets\/BATMOS\.TTF"\)/);
    const health = await request("/health");
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
  });

  await t.test("legacy pages, APIs, and direct file paths return 404", async () => {
    const unrelated = [
      "/admin/posts", "/admin/comics", "/admin/commissions", "/admin/commission",
      "/commission/demo", "/api/posts", "/api/comics", "/api/admin/posts", "/api/commissions/demo",
      "/index.html", "/server.js", "/data/posts.json", "/book/admin.html", "/book/admin.js",
      "/book-assets/admin.html", "/book-assets/%2e%2e/admin.html"
    ];

    for (const path of unrelated) {
      const response = await request(path, { method: "HEAD" });
      assert.equal(response.status, 404, path);
    }
  });

  await t.test("the editor and its script require the Discord admin account", async (t) => {
    const editorPaths = ["/admin", "/admin/book-editor.js"];
    for (const path of editorPaths) {
      const response = await request(path);
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), "/login?returnTo=/admin");
      assert.equal(response.headers.get("cache-control"), "no-store");
    }

    let userId = "test-visitor";
    t.mock.method(globalThis, "fetch", async (url) => {
      if (url === "https://discord.com/api/oauth2/token") {
        return new Response(JSON.stringify({ access_token: "mock-discord-token" }));
      }
      assert.equal(url, "https://discord.com/api/users/@me");
      return new Response(JSON.stringify({ id: userId, username: "test" }));
    });

    async function signInAs(id) {
      userId = id;
      const login = await request("/login?returnTo=/admin");
      assert.equal(login.status, 302);
      assert.equal(login.headers.get("cache-control"), "no-store");
      assert.match(login.headers.get("set-cookie"), /; HttpOnly/i);
      assert.match(login.headers.get("set-cookie"), /; SameSite=Lax/i);
      const discord = new URL(login.headers.get("location"));
      assert.equal(discord.origin, "https://discord.com");
      const state = discord.searchParams.get("state");
      const cookie = login.headers.get("set-cookie").split(";")[0];
      const callback = await request("/auth/discord/callback?code=mock&state=" + state, {
        headers: { cookie }
      });
      assert.equal(callback.status, 302);
      assert.equal(callback.headers.get("location"), "/admin");
      assert.equal(callback.headers.get("cache-control"), "no-store");
      const authenticatedCookie = callback.headers.get("set-cookie").split(";")[0];
      assert.notEqual(authenticatedCookie, cookie);
      return authenticatedCookie;
    }

    const visitor = await signInAs("test-visitor");
    const admin = await signInAs("test-admin");
    for (const path of editorPaths) {
      const denied = await request(path, { headers: { cookie: visitor } });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get("cache-control"), "no-store");

      const allowed = await request(path, { headers: { cookie: admin } });
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get("cache-control"), "no-store");
      assert.match(allowed.headers.get("content-security-policy"), /script-src 'self'(?:;|$)/);
      assert.match(allowed.headers.get("content-security-policy"), /frame-ancestors 'none'(?:;|$)/);
      if (path === "/admin") assert.equal(allowed.headers.get("referrer-policy"), "same-origin");
      const body = await allowed.text();
      if (path === "/admin") {
        assert.match(body, /id="spread-next"/);
        assert.match(body, /id="add-image">Add image<\/button>\s*<button[^>]+id="add-text">Add text<\/button>/);
        assert.match(body, /id="book-text-size"[^>]+value="40"/);
        assert.doesNotMatch(body, /Bookmark position|Text horizontal position|Text vertical position/);
      } else {
        assert.match(body, /function selectSpread\(/);
      }
    }
    const oldAdmin = await request("/admin/posts", { headers: { cookie: admin } });
    assert.equal(oldAdmin.status, 404);

    await t.test("a saved book and its assets are shared with signed-out visitors", async () => {
      const fixture = { window: {}, crypto: { randomUUID } };
      runInNewContext(await readFile(join(__dirname, "../book/assets/book-data.js"), "utf8"), fixture);
      const book = fixture.window.BookData.newBook();
      const page = book.sheets[0].front;
      page.text.value = "Shared book text";
      page.strokes.push({ points: [[0.2, 0.3]], width: 8, color: "#222222" });
      page.bookmarks.push({ id: "shared-tab", label: "Shared bookmark", edge: "right", position: 0.4 });
      const imageId = randomUUID();
      const png = await readFile(join(__dirname, "../book/assets/arrow1.png"));
      page.layers = [
        { id: "ink", type: "ink", name: "Ink", visible: true },
        { id: "text", type: "text", name: "Text", visible: true },
        { id: imageId, type: "image", name: "Shared image", visible: true,
          x: 0.4, y: 0.6, width: 0.6, aspect: 1, scale: 1.2 }
      ];
      const publicImage = "/api/book/images/" + imageId;
      const adminImage = "/api/admin/book/images/" + imageId;
      const revision = randomUUID();
      const put = (body, cookie = admin, requestOrigin = origin) => request("/api/admin/book", {
        method: "PUT",
        headers: { cookie, origin: requestOrigin, "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });

      assert.deepEqual(await (await request("/api/book")).json(), { revision: null, book: null });
      assert.equal((await request("/api/admin/book")).status, 401);
      assert.equal((await request(adminImage)).status, 401);
      assert.equal((await put({ revision: null, updateId: revision, book }, "")).status, 401);
      assert.equal((await put({ revision: null, updateId: revision, book }, visitor)).status, 403);
      assert.equal((await put({ revision: null, updateId: revision, book }, admin, "https://example.test")).status, 403);
      assert.equal((await put({ revision: null, updateId: revision, book })).status, 400);

      const uploadHeaders = { origin, "Content-Type": "image/png" };
      const upload = (body, cookie = admin) => request(adminImage, {
        method: "PUT", headers: { ...uploadHeaders, cookie }, body
      });
      assert.equal((await upload(png, "")).status, 401);
      assert.equal((await upload("not an image")).status, 400);
      assert.equal((await upload(png)).status, 204);
      assert.equal((await request(publicImage)).status, 404);

      const saved = await put({ revision: null, updateId: revision, book });
      assert.equal(saved.status, 200);
      assert.deepEqual(await saved.json(), { revision });
      assert.equal((await put({ revision: null, updateId: revision, book })).status, 200);
      assert.equal((await put({ revision: null, updateId: randomUUID(), book })).status, 409);

      const visitorBook = await request("/api/book");
      assert.equal(visitorBook.headers.get("cache-control"), "no-store");
      const visitorPage = (await visitorBook.json()).book.sheets[0].front;
      assert.deepEqual(visitorPage, JSON.parse(JSON.stringify(page)));
      const visitorImage = await request(publicImage);
      assert.equal(visitorImage.headers.get("content-type"), "image/png");
      assert.deepEqual(Buffer.from(await visitorImage.arrayBuffer()), png);

      page.layers[1].visible = false;
      page.layers[2].visible = false;
      const [first, second] = await Promise.all([
        put({ revision, updateId: randomUUID(), book }),
        put({ revision, updateId: randomUUID(), book })
      ]);
      assert.deepEqual([first.status, second.status].sort(), [200, 409]);
      const hidden = (await (await request("/api/book")).json()).book.sheets[0].front;
      assert.equal(hidden.text.value, "");
      assert.deepEqual(hidden.layers.map(({ id }) => id), ["ink"]);
      assert.equal((await request(publicImage)).status, 404);
      assert.equal((await request(adminImage, { headers: { cookie: admin } })).status, 200);

      const authoritative = await request("/api/admin/book", { headers: { cookie: admin } });
      assert.equal((await authoritative.json()).book.sheets[0].front.text.value, "Shared book text");
      delete require.cache[require.resolve("../server.js")];
      const freshApp = require("../server.js");
      const restarted = await new Promise((resolve) => {
        const listener = freshApp.listen(0, "127.0.0.1", () => resolve(listener));
      });
      try {
        const restartedOrigin = "http://127.0.0.1:" + restarted.address().port;
        const persisted = await httpFetch(restartedOrigin + "/api/book");
        assert.deepEqual((await persisted.json()).book.sheets[0].front, hidden);
        const persistedImage = await httpFetch(restartedOrigin + adminImage, { headers: { cookie: admin } });
        assert.deepEqual(Buffer.from(await persistedImage.arrayBuffer()), png);
      } finally {
        await new Promise((resolve) => restarted.close(resolve));
      }
    });

    const signedInAt = Date.now();
    const expiringSession = await signInAs("test-admin");
    const headers = { cookie: expiringSession };
    const hour = 60 * 60 * 1000;
    let now = signedInAt + 12 * hour;
    const clock = t.mock.method(Date, "now", () => now);
    try {
      assert.equal((await request("/admin", { headers })).status, 200);
      now = signedInAt + 25 * hour;
      const expired = await request("/admin", { headers });
      assert.equal(expired.status, 302);
      assert.equal(expired.headers.get("location"), "/login?returnTo=/admin");
    } finally {
      clock.mock.restore();
    }

    const crossSiteLogout = await request("/logout", {
      method: "POST", headers: { cookie: admin, origin: "https://example.test" }
    });
    assert.equal(crossSiteLogout.status, 403);
    assert.equal(crossSiteLogout.headers.get("cache-control"), "no-store");

    const logout = await request("/logout", { method: "POST", headers: { cookie: admin, origin } });
    assert.equal(logout.status, 302);
    assert.equal(logout.headers.get("location"), "/");
    const signedOut = await request("/admin", { headers: { cookie: admin } });
    assert.equal(signedOut.status, 302);
  });

  await t.test("Discord state expires and login failures use a generic message", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      throw new Error("internal test marker");
    });

    const beginLogin = async () => {
      const response = await request("/login?returnTo=/admin");
      assert.equal(response.status, 302);
      return {
        headers: { cookie: response.headers.get("set-cookie").split(";")[0] },
        state: new URL(response.headers.get("location")).searchParams.get("state")
      };
    };
    const expired = await beginLogin();
    const later = Date.now() + 11 * 60 * 1000;
    const clock = t.mock.method(Date, "now", () => later);
    try {
      const response = await request("/auth/discord/callback?code=mock&state=" + expired.state, {
        headers: expired.headers
      });
      assert.equal(response.status, 400);
      assert.equal(calls, 0);
    } finally {
      clock.mock.restore();
    }

    const fresh = await beginLogin();
    const response = await request("/auth/discord/callback?code=mock&state=" + fresh.state, {
      headers: fresh.headers
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.doesNotMatch(await response.text(), /internal test marker/);
    const replay = await request("/auth/discord/callback?code=mock&state=" + fresh.state, {
      headers: fresh.headers
    });
    assert.equal(replay.status, 400);
    assert.equal(calls, 1);
  });
});
