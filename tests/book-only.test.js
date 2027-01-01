const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");

test("Windows launcher serves an isolated editable preview", {
  skip: process.platform !== "win32", timeout: 20000
}, async t => {
  const child = spawn("cmd.exe", ["/d", "/c", 'call "Start Preview.bat" --test'], {
    cwd: join(__dirname, ".."), windowsVerbatimArguments: true, windowsHide: true
  });
  t.after(() => child.stdin.end("stop\n"));
  const output = createInterface({ input: child.stdout });
  const [line] = await once(output, "line");
  assert.match(line, /^Admin: http:\/\/127\.0\.0\.1:\d+\/admin$/);
  const { origin } = new URL(line.slice(7));
  const request = (path, options) => fetch(origin + path, options);
  assert.match(await (await request("/admin")).text(), /id="scroll-page"/);
  assert.match(await (await request("/admin/book-editor.js")).text(), /Local preview/);
  assert.equal((await request("/")).status, 200);
  assert.equal((await request("/server.js")).status, 404);
  const initial = await (await request("/api/admin/book")).json();
  assert.equal(initial.book, null);
  const update = {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision: initial.revision, updateId: randomUUID(), book: { scrollable: true } })
  };
  assert.equal((await request("/api/admin/book", update)).status, 200);
  assert.equal((await request("/api/admin/book", update)).status, 409);
  assert.equal((await (await request("/api/book")).json()).book.scrollable, true);
});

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
    const css = await stylesheet.text();
    assert.match(css, /url\("\/book-assets\/BATMOS\.TTF"\)/);
    const imageStyle = css.match(/\.paper-image > img\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.doesNotMatch(imageStyle, /opacity/);
    assert.match(imageStyle, /filter: url\(#paper-grain\)/);
    const script = await (await request("/book-assets/book-data.js")).text();
    assert.match(script, /<feComposite in="grain" in2="SourceGraphic" operator="atop"/);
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
        const layerTools = body.match(/class="controls layer-tools">([\s\S]*?)<\/div>/)[1];
        assert.doesNotMatch(body, /bookmark-picker|Choose a bookmark/);
        const icons = layerTools.matchAll(/id="(add-\w+)" title="([^"]+)" aria-label="\2">\s*<svg aria-hidden="true"/g);
        assert.deepEqual(Array.from(icons, match => match.slice(1)), [
          ["add-image", "Add image"], ["add-text", "Add text"], ["add-layer", "Add ink layer"]
        ]);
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
      page.scrollable = true;
      page.height = 2340;
      book.endpapers.first.front.scrollable = true;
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
      const published = (await visitorBook.json()).book;
      const visitorPage = published.sheets[0].front;
      assert.equal(visitorPage.scrollable, true);
      assert.equal(visitorPage.height, 2340);
      assert.equal(published.endpapers.first.front.scrollable, true);
      assert.equal(published.sheets[0].back.scrollable, undefined);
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

test("turning pages retain the parchment filter, scrollbar space and fractional reading position", async () => {
  const html = await readFile(join(__dirname, "../book/book-turn.html"), "utf8");
  assert.doesNotMatch(html, /\.turn-crop[^{}]*\{[^}]*filter:\s*none/);
  assert.match(html, /\.page-scroll\s*\{[^}]*scrollbar-gutter:\s*stable/);
  const reader = { scrollPositions: new WeakMap() };
  for (const name of ["rememberScroll", "freezeScroll", "restoreScroll"]) {
    const start = html.indexOf("    function " + name + "(");
    runInNewContext(html.slice(start, html.indexOf("\n    }", start) + 6), reader);
  }
  const face = {};
  const viewport = { scrollTop: 750.75, getBoundingClientRect: () => ({ height: 500.5 }) };
  reader.rememberScroll(face, viewport);
  const copy = { style: {}, firstElementChild: { style: {} } };
  reader.freezeScroll(face, copy);
  assert.equal(copy.style.overflow, "hidden");
  assert.equal(copy.firstElementChild.style.top, "-150%");
  reader.freezeScroll({}, copy);
  assert.equal(copy.firstElementChild.style.top, "0%");
  const landing = { scrollTop: 0, getBoundingClientRect: () => ({ height: 400 }) };
  reader.restoreScroll(face, landing);
  assert.equal(landing.scrollTop, 600);
  assert.equal(viewport.scrollTop, 750.75);
});

test("rapid turns overlap and reverse the newest leaf without skipping the first", async () => {
  const html = await readFile(join(__dirname, "../book/book-turn.html"), "utf8");
  const frames = [];
  const reader = {
    faces: Array(6), position: -1, activeTurn: null,
    BookData: { rightFaceIndex: index => 2 * Math.floor((index + 1) / 2) },
    document: {}, status: {}, reducedMotion: { matches: false },
    turnDuration: 920, bookmarkTurnDuration: 560, sheet: {},
    playTurnSound() {}, showBook() {},
    liftSheet({ direction }, from, startTime) {
      const target = reader.turnIndices(direction, from).target;
      const leaf = { direction, target, startTime, landingReady: true,
        element: { remove() { leaf.removed = true; } } };
      leaves.push(leaf);
      return leaf;
    },
    drawSheet(leaf, progress) { leaf.progress = progress; },
    prepareTurnSounds() {}, measureSpread() {}, updateTurnButtons() {},
    finishTurn(turn) { reader.position = turn.destination; reader.activeTurn = null; },
    requestAnimationFrame(callback) { frames.push(callback); }
  };
  const functions = ["rightFaceIndex", "turnIndices", "canTurn", "startTurn"].map(name => {
    const start = html.indexOf("    function " + name + "(");
    return html.slice(start, html.indexOf("\n    }", start) + 6);
  });
  const leaves = [];
  const tick = time => frames.shift()(time);
  runInNewContext(functions.join("\n"), reader);
  reader.startTurn(1);
  tick(0);
  tick(200);
  const initial = leaves[0].progress;
  reader.startTurn(1);
  tick(230);
  tick(400);
  assert.equal(leaves.length, 2);
  assert.equal(reader.position, -1);
  assert.ok(leaves[0].progress > initial && leaves[0].progress < 1);
  const second = leaves[1].progress;
  assert.ok(second > 0);
  reader.startTurn(-1);
  tick(450);
  assert.ok(leaves[1].progress < second && leaves[1].progress > 0);
  tick(600);
  assert.equal(leaves[1].removed, true);
  assert.equal(leaves[0].removed, undefined);
  tick(920);
  assert.equal(reader.position, 2);
  assert.equal(reader.activeTurn, null);

  reader.startTurn(1);
  tick(1000);
  reader.startTurn(1);
  tick(1100);
  reader.startTurn(1);
  tick(1920);
  assert.equal(reader.position, 3);
  assert.ok(leaves[3].progress < 1);
  tick(2020);
  assert.equal(reader.position, 5);
  assert.equal(reader.activeTurn, null);
});

test("slow mouse strokes are thinner while pen pressure and erasers retain their behavior", async () => {
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  const editor = { clamp: (n, low, high) => Math.min(high, Math.max(low, n)) };
  for (const name of ["surfacePoint", "mousePressure", "collectInk"]) {
    const start = source.indexOf("function " + name + "(");
    assert.ok(start >= 0, name);
    runInNewContext(source.slice(start, source.indexOf("\n}", start) + 2), editor);
  }
  const surface = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 500, height: 500 }) };
  const sample = (clientX, timeStamp) => ({ clientX, clientY: 10, timeStamp, pressure: 0.72 });
  function draw(pointerType, erase = false) {
    const drawing = { stroke: { points: [], erase } };
    editor.collectInk(drawing, surface, { pointerType, ...sample(0, 0) });
    editor.collectInk(drawing, surface, { pointerType, getCoalescedEvents: () => [
      sample(4, 40), sample(80, 80), sample(81, 80), sample(84, 150)
    ] });
    return drawing.stroke.points;
  }
  const ink = draw("mouse");
  const changing = { stroke: { points: [] } };
  for (const point of [sample(0, 0), sample(1, 16), sample(11, 32)]) {
    editor.collectInk(changing, surface, { pointerType: "mouse", ...point });
  }
  const [start, slow, fast] = changing.stroke.points;
  assert.ok(slow[2] - start[2] >= 0.15, "one pixel of motion visibly thickens the line");
  assert.ok(fast[2] - slow[2] >= 0.15, "thicken within one frame as the mouse speeds up");
  assert.equal(ink[0][2], 0.05);
  assert.ok(ink[1][2] > ink[0][2] && ink[2][2] > ink[1][2] && ink[4][2] < ink[2][2]);
  assert.ok(ink.every(([, , p]) => p >= 0 && p <= 1));
  assert.ok(draw("pen").every(point => point[2] === 0.72));
  assert.ok(draw("mouse", true).every(point => point.length === 2));
  assert.ok(draw("touch").every(point => point.length === 2));
});

test("images, text and ink share the paper and arrow fades in their original order", async () => {
  const fixture = { window: {}, document: { createElement: () => ({ style: {}, append(...nodes) { this.nodes = nodes; } }) } };
  runInNewContext(await readFile(join(__dirname, "../book/assets/book-data.js"), "utf8"), fixture);
  for (const [sheet, side, expected] of [
    [{ design: "torn", paperFlipped: true }, "front", "scale(-1, -1)"],
    [{ design: "original" }, "back", "scale(1, 1)"],
    [{ design: "torn", endpaper: "first" }, "front", "scale(1, 1)"],
    [{ design: "original", endpaper: "last" }, "front", "scale(-1, 1)"]
  ]) {
    const mask = { style: {}, replaceChildren(child) { this.artwork = child; } };
    const layers = ["image", "text", "ink"];
    fixture.window.BookData.renderArtwork(mask, layers, { sheet, side });
    assert.deepEqual(mask.artwork.nodes, layers);
    assert.ok(mask.style.mask.includes("paper-" + sheet.design + ".png"));
    assert.equal(mask.style.transform, expected);
    assert.equal(mask.artwork.style.transform, expected);
    if (sheet.endpaper) assert.equal(mask.artwork.style.maskImage, undefined);
    else assert.match(mask.artwork.style.maskImage, /radial-gradient.*transparent.*black/);
  }
});

test("dragging the editor bottom edge resizes one side and saves only on release", async () => {
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  const handlers = {}, controls = {};
  const stage = {
    dataset: {}, editArea: {}, style: { setProperty() {} }, append() {},
    getBoundingClientRect: () => ({ width: 325 }),
    addEventListener(name, fn) { handlers[name] = fn; },
    setPointerCapture(id) { this.captured = id; }
  };
  const handle = { focus() {}, setAttribute() {}, addEventListener(name, fn) { controls[name] = fn; } };
  const view = { stage, outline: { style: {} }, marks: { addEventListener() {} } };
  const content = { scrollable: true, height: 1800 };
  let saves = 0;
  const fixture = {
    document: { createElement: () => handle }, BookData: { pageHeight: side => side.height },
    contentFor: () => content, renderArtwork() {}, renderMarks() {}, save() { saves++; },
    bindLasso() {}, gesture: null, bookmarkStroke: null, lassoGesture: null,
    activatePage: () => true, clearLasso() {}, flushArtwork() {},
    clamp: (n, min, max) => Math.min(max, Math.max(min, n))
  };
  runInNewContext(source.slice(source.indexOf("function displayHeight("), source.indexOf("function selectSpread(")), fixture);
  fixture.bindPageStage(view);
  fixture.displayHeight(view, 1800);
  const event = { pointerId: 7, button: 0, clientY: 400, pageY: 800, preventDefault() {}, stopPropagation() {} };
  controls.pointerdown(event);
  assert.equal(stage.captured, 7);
  handlers.pointermove({ pointerId: 8, clientY: 500, pageY: 800 });
  assert.equal(view.height, 1800);
  handlers.pointermove({ pointerId: 7, clientY: 500, pageY: 800 });
  assert.equal(view.height, 2000);
  assert.equal(content.height, 1800);
  handlers.pointerup(event);
  assert.equal(content.height, 2000);
  controls.pointerdown(event);
  handlers.pointermove({ pointerId: 7, clientY: -500, pageY: 800 });
  assert.equal(view.height, 900);
  handlers.pointercancel(event);
  assert.equal(view.height, 2000);
  assert.equal(saves, 1);
});

test("scrolling belongs only to the selected side and preserves sheet coordinates", async () => {
  const element = () => ({
    style: {}, append(child) { this.child = child; }, replaceChildren(child) { this.child = child; },
    setAttribute() {}, querySelectorAll() { return []; }
  });
  const fixture = { window: {}, crypto: { randomUUID }, document: { createElement: element } };
  runInNewContext(await readFile(join(__dirname, "../book/assets/book-data.js"), "utf8"), fixture);
  const api = fixture.window.BookData;
  const sheet = api.newSheet("Test");
  sheet.front.scrollable = true;
  assert.equal(api.pageHeight(sheet.front), 1800);
  sheet.front.height = 2340;
  assert.equal(api.pageHeight(sheet.back), 900);
  const mask = element();
  for (const side of ["front", "back"]) {
    api.renderArtwork(mask, [], { sheet, side, content: sheet[side] });
    assert.equal(mask.child.child?.className, side === "front" ? "page-scroll" : undefined);
    if (side === "front") assert.equal(mask.child.child.child.style.height, "260%");
  }
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  fixture.BookData = api;
  fixture.clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  for (const name of ["editRect", "surfacePoint"]) {
    const start = source.indexOf("function " + name + "(");
    runInNewContext(source.slice(start, source.indexOf("\n}", start) + 2), fixture);
  }
  const stage = { editArea: { limit: 2, getBoundingClientRect: () => ({ top: -450, left: 0, width: 650, height: 900 }) } };
  const rect = fixture.editRect(stage);
  assert.equal(fixture.surfacePoint(rect, { clientX: 325, clientY: 675 })[1], 1.25);
  assert.equal(fixture.surfacePoint({ ...rect, limit: undefined }, { clientX: 325, clientY: 675 })[1], 1);
});

test("ink softens toward cutouts and the page boundary", async () => {
  const source = await readFile(join(__dirname, "../book/assets/book-data.js"), "utf8");
  const start = source.indexOf("function fadePaperEdges(");
  const fade = runInNewContext("(" + source.slice(start, source.indexOf("\n  }", start) + 4) + ")");
  const pixels = new Uint8ClampedArray(21 * 21 * 4).fill(255);
  const alpha = x => 4 * (10 * 21 + x) + 3;
  pixels[alpha(10)] = 0;
  fade(pixels, 21, 21, 4);
  assert.deepEqual([0, 2, 5, 8, 10, 12, 15, 18, 20].map(x => pixels[alpha(x)]),
    [0, 128, 255, 128, 0, 128, 255, 128, 0]);
});

test("facing pages display only visible artwork crossing the spine in either direction", async () => {
  const fixture = { window: {} };
  runInNewContext(await readFile(join(__dirname, "../book/assets/book-data.js"), "utf8"), fixture);
  const { facingLayers } = fixture.window.BookData;
  const image = { type: "image", visible: true, x: 0.9, width: 0.3, scale: 1 };
  const content = {
    text: { value: "Title", x: 0.6 },
    layers: [image, { type: "text", visible: true }, { ...image, visible: false },
      { type: "ink", visible: true }, { ...image, x: 0.4 }]
  };
  const right = facingLayers(content, -1);
  assert.equal(right.length, 2);
  assert.ok(Math.abs(right[0].item.x + 0.1) < 1e-8);
  assert.equal(right[1].item.x, -0.4);
  assert.equal(image.x, 0.9);
  image.x = 0.1;
  content.text.x = -0.2;
  const left = facingLayers(content, 1);
  assert.equal(left.length, 2);
  assert.equal(left[0].item.x, 1.1);
  assert.equal(left[1].item.x, 0.8);
});

test("ink crossing the binding preserves pressure and joins both page canvases", async () => {
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  const left = {}, right = {};
  const strokes = [];
  const drawing = { strokes: [], stroke: { width: 8, points: [[0.8, 0.3, 0.2]] } };
  const fixture = {
    views: [left, right], pairedStrokes: new WeakMap(),
    collectInk: d => d.stroke.points.push([1.2, 0.4, 0.7]),
    addStroke: (list, stroke) => list.push(stroke), scheduleDraw() {},
    inkLayer: () => ({}), contentFor: () => ({}), BookData: { layerStrokes: () => strokes }
  };
  for (const name of ["otherView", "extendSpreadStroke"]) {
    const start = source.indexOf("function " + name + "(");
    runInNewContext(source.slice(start, source.indexOf("\n}", start) + 2), fixture);
  }
  left.position = "left";
  fixture.extendSpreadStroke(left, drawing, {});
  assert.equal(strokes.length, 1);
  assert.equal(strokes[0].points.length, 2);
  assert.ok(strokes[0].points[0][0] < 0 && strokes[0].points[1][0] > 0);
  assert.equal(strokes[0].points[1][2], 0.7);
  assert.equal(fixture.pairedStrokes.get(strokes[0]).stroke, drawing.stroke);
});

test("the spine bends both sides equally and pen input compensates for that bend", async () => {
  const fixture = { window: {}, clamp: (n, low, high) => Math.min(high, Math.max(low, n)) };
  runInNewContext(await readFile(join(__dirname, "../book/assets/book-data.js"), "utf8"), fixture);
  fixture.BookData = fixture.window.BookData;
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  const start = source.indexOf("function surfacePoint(");
  runInNewContext(source.slice(start, source.indexOf("\n}", start) + 2), fixture);
  const { spineDepth } = fixture.BookData;
  assert.ok(spineDepth(0) > spineDepth(0.1) && spineDepth(0.1) > 0);
  assert.equal(spineDepth(0.3), 0);
  const rect = { left: 0, top: 0, width: 650, height: 900 };
  for (const [side, clientX] of [["left", 585], ["right", 65]]) {
    const point = fixture.surfacePoint(rect, { clientX, clientY: 450 + 900 * spineDepth(0.1) }, side);
    assert.equal(point[1], 0.5);
  }
});

test("bookmark preview keeps its layout throughout an active drawing stroke", async () => {
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  const start = source.indexOf("function renderBookmarkDrawing(");
  const layout = { length: 1.25, scale: 1 };
  const editor = {
    bookmark: () => ({ edge: "side" }),
    activeView: { position: "right" },
    bookmarkStroke: null, bookmarkCanvas: {},
    bookmarkPreview: { dataset: {}, style: { setProperty() {} } },
    byId: () => ({ dataset: {} }),
    previewStrokes: strokes => strokes,
    BookData: {
      bookmarkSymbolLayout: () => layout,
      bookmarkColor: () => "blue",
      drawBookmarkSymbol: (canvas, symbol, size) => { canvas.width = 200 * size.length; }
    }
  };
  runInNewContext(source.slice(start, source.indexOf("\n}", start) + 2), editor);
  for (const stroke of [null, { pointer: 1, stroke: { points: [] }, layout }, null]) {
    editor.bookmarkStroke = stroke;
    editor.renderBookmarkDrawing();
    assert.equal(editor.bookmarkCanvas.width, 250);
  }
});

test("bookmark ink uses the cropped marker mask at every length without changing strokes", async () => {
  const source = await readFile(join(__dirname, "../book/assets/book-data.js"), "utf8");
  const calls = [];
  const fixture = { marker: { mask: {} }, drawInk(canvas, strokes) { canvas.rendered = strokes; } };
  const start = source.indexOf("function drawBookmarkSymbol(");
  runInNewContext(source.slice(start, source.indexOf("\n  }", start) + 4), fixture);
  const ink = {
    save() {}, restore() {},
    drawImage(...args) { calls.push([this.globalCompositeOperation, ...args]); }
  };
  const bookmark = { symbol: [{ points: [[0, 0], [1, 1]] }] };
  for (const length of [0.6, 1, 1.6]) {
    const canvas = { style: {}, getContext: () => ink };
    fixture.drawBookmarkSymbol(canvas, bookmark, { length, scale: 1 });
    assert.deepEqual(calls.pop(), ["destination-in", fixture.marker.mask, 0, 0, 200 * length, 92]);
    assert.equal(canvas.rendered[0].width, 5);
    assert.equal(canvas.rendered[0].color, "#274082");
    const symbol = [
      { color: "#f45f77", width: 12, points: [[0.5, 0.5, 0.33]] },
      { erase: true, width: 24, points: [[0.4, 0.5]] }
    ];
    fixture.drawBookmarkSymbol(canvas, { symbol }, { length, scale: 1 });
    assert.equal(canvas.rendered[0].color, "#274082");
    assert.notEqual(canvas.style.filter, "none");
    assert.equal(canvas.rendered[0].width, 12);
    assert.equal(canvas.rendered[0].points[0][2], 0.33);
    assert.equal(canvas.rendered[1].width, 24);
    assert.equal(canvas.rendered[1].erase, true);
  }
  assert.deepEqual(bookmark.symbol[0].points, [[0, 0], [1, 1]]);
});

test("bookmark and page pens match at identical mouse speeds and brush settings", async () => {
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  const editor = { byId: () => ({ value: "8" }) };
  for (const name of ["newInkStroke", "bookmarkBrushScale", "mousePressure"]) {
    const start = source.indexOf("function " + name + "(");
    runInNewContext(source.slice(start, source.indexOf("\n}", start) + 2), editor);
  }
  const pageWidth = 325;
  const widths = (scale, display) => {
    const drawing = { stroke: editor.newInkStroke(false, scale) };
    return [0, 1, 21, 22].map((clientX, i) => {
      const pressure = editor.mousePressure(drawing, { clientX, clientY: 0, timeStamp: i * 16 });
      return (drawing.stroke.width * display * (0.35 + 1.3 * pressure)).toFixed(4);
    });
  };
  const page = widths(1, pageWidth / 650);
  for (const [edge, width, height, fit] of [
    ["left", 280, 128.8, 1], ["right", 360, 165.6, 1],
    ["top", 108.56, 236, 0.6], ["bottom", 92, 200, 1]
  ]) {
    const scale = editor.bookmarkBrushScale(pageWidth, { width, height }, edge, fit);
    assert.deepEqual(widths(scale, Math.min(width, height) / 92 * fit), page);
  }
});

test("the icon-only brush button cycles through all three sizes without a menu", async () => {
  const html = await readFile(join(__dirname, "../book/admin.html"), "utf8");
  assert.match(html, /id="ink-width" value="8"[^>]*><\/button>/);
  assert.doesNotMatch(html, /ink-sizes/);
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  const button = {
    value: "8",
    addEventListener(event, callback) { this[event] = callback; },
    setAttribute(name, value) { this[name] = value; }
  };
  runInNewContext(source.slice(source.indexOf("const brushSizes"), source.indexOf("const pendingDraws")), { widthButton: button });
  for (const [width, name] of [["16", "Large"], ["4", "Small"], ["8", "Medium"]]) {
    button.click();
    assert.equal(button.value, width);
    assert.equal(button["aria-label"], "Brush width, " + name);
  }
  assert.match(html, /id="bookmark-lasso"[^>]*aria-label="Bookmark lasso"/);
});

test("clearing a bookmark drawing is reversible and preserves the bookmark", async () => {
  const source = await readFile(join(__dirname, "../book/admin.js"), "utf8");
  const symbol = [{ points: [[0.1, 0.2]] }, { points: [[0.5, 0.5]] }];
  const mark = { label: "Index", color: "pink", length: 120, symbol };
  const button = { addEventListener(event, callback) { this[event] = callback; } };
  const editor = {
    bookmark: () => mark, byId: () => button, gesture: null, bookmarkStroke: null, lassoGesture: null,
    drawingSurface: "page", beforeClear: new WeakMap(), redoClear: new WeakMap(), redoStrokes: new WeakMap(),
    activeView: {}, inkLayer() {}, clearLasso() {}, renderBookmarkDrawing() {}, renderMarks() {}, save() {}
  };
  runInNewContext(source.slice(source.indexOf("function replaceBookmarkDrawing"), source.indexOf("bookmarkLasso.addEventListener")), editor);
  button.click();
  assert.equal(mark.symbol.length, 0);
  editor.changeDrawing(false);
  assert.equal(mark.symbol, symbol);
  editor.changeDrawing(true);
  assert.equal(mark.symbol.length, 0);
  assert.deepEqual([mark.label, mark.color, mark.length], ["Index", "pink", 120]);
});
