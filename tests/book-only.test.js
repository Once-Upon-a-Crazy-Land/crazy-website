const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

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
    assert.match(await reader.text(), /<title>Crazyland · Book preview<\/title>/);

    const assets = [
      "arrow1.png", "arrow2.png", "arrow3.png", "book-data.js", "cover.png",
      "marker.png", "page-content.css", "page-turn-sounds.wav", "paper-original.png",
      "paper-torn.png", "stitches.png"
    ];
    for (const asset of assets) {
      const response = await request("/book-assets/" + asset, { method: "HEAD" });
      assert.equal(response.status, 200, asset);
      assert.ok(Number(response.headers.get("content-length")) > 0, asset);
    }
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
      const discord = new URL(login.headers.get("location"));
      assert.equal(discord.origin, "https://discord.com");
      const state = discord.searchParams.get("state");
      const cookie = login.headers.get("set-cookie").split(";")[0];
      const callback = await request("/auth/discord/callback?code=mock&state=" + state, {
        headers: { cookie }
      });
      assert.equal(callback.status, 302);
      assert.equal(callback.headers.get("location"), "/admin");
      return callback.headers.get("set-cookie").split(";")[0];
    }

    const visitor = await signInAs("test-visitor");
    const admin = await signInAs("test-admin");
    for (const path of editorPaths) {
      const denied = await request(path, { headers: { cookie: visitor } });
      assert.equal(denied.status, 403);

      const allowed = await request(path, { headers: { cookie: admin } });
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get("cache-control"), "no-store");
      assert.match(await allowed.text(), path === "/admin" ? /id="spread-next"/ : /function selectSpread\(/);
    }
    const oldAdmin = await request("/admin/posts", { headers: { cookie: admin } });
    assert.equal(oldAdmin.status, 404);

    const logout = await request("/logout", { method: "POST", headers: { cookie: admin, origin } });
    assert.equal(logout.status, 302);
    assert.equal(logout.headers.get("location"), "/");
    const signedOut = await request("/admin", { headers: { cookie: admin } });
    assert.equal(signedOut.status, 302);
  });
});
