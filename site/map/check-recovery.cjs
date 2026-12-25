// Run against a keyless build. Intercept every request, including SDK and routes.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { join, resolve } = require("node:path");
const { readFileSync, mkdirSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");

const build = resolve(process.argv[2]);
const catalog = JSON.parse(readFileSync(join(build, "warehouses.json")));
const url = "http://localhost/site/map/";

function stubSdk() {
  window.maps = 0;
  window.pins = [];
  window.ymaps = {
    ready: (callback) => callback(),
    Map: class {
      constructor() { window.maps++; }
      margin = { setDefaultMargin() {} };
      events = { add() {} };
      geoObjects = { add() {}, remove() {} };
      getCenter() { return [56, 49]; }
      getZoom() { return 4; }
      setCenter() {}
      setBounds() {}
    },
    templateLayoutFactory: { createClass() {} },
    Clusterer: class {
      removeAll() { window.pins = []; }
      add(items) { window.pins.push(...items); }
    },
    Placemark: class {
      constructor(_, data) { this.id = data.warehouseId; }
      events = { add: (_, callback) => { this.click = callback; } };
      options = { set() {} };
    },
  };
}

async function shot(page, name) {
  if (process.env.SHOTS) {
    mkdirSync(process.env.SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.SHOTS, name + ".png") });
  }
}

async function noSelection(page) {
  assert.ok(await page.isHidden("#warehouse-card"));
  assert.ok(await page.isDisabled("#copy-address"));
  assert.equal(await page.getAttribute("#route", "href"), null);
}

async function ready(page) {
  await page.waitForSelector("#region:enabled");
  assert.equal(await page.locator("#region option").count(), 15);
}

async function verifyDelays(open) {
  for (const [ms, cancel] of [[400, ""], [2000, ""], [400, "Escape"], [400, "clear"], [400, "map"]]) {
    const page = await open({ catalog: [ms] });
    await page.fill("#search", "Москва");
    await page.fill("#search", "Химки");
    assert.ok(await page.isHidden("#search-results"));
    assert.equal(await page.textContent("#announcement"), "");
    assert.match(await page.textContent("#catalog-message"), /Загружаем/);
    await noSelection(page);
    if (ms === 2000) await shot(page, "loading");
    if (cancel === "Escape") await page.keyboard.press("Escape");
    if (cancel === "clear") await page.fill("#search", "");
    if (cancel === "map") await page.touchscreen.tap(130, 400);
    await ready(page);
    assert.equal(await page.isHidden("#search-results"), Boolean(cancel));
    if (!cancel) {
      assert.equal(await page.inputValue("#search"), "Химки");
      assert.equal(await page.locator("#search-results button").first().getAttribute("data-id"), "167");
    }
    await page.fill("#search", "ыыыыы");
    assert.ok(await page.isVisible(".search-empty"));
    await page.close();
    console.log("Delayed catalog", ms, cancel || "latest", "OK");
  }
}

async function verifyRetries(open) {
  const failures = [503, "reset", "invalid", "empty", "late"];
  const plan = { catalog: [...failures, 100], map: "stub" };
  const page = await open(plan);
  await page.fill("#search", "Москва");
  for (const [i, reason] of failures.entries()) {
    await page.waitForSelector("#retry-catalog", { timeout: 13000 });
    assert.equal(plan.requests, i + 1);
    assert.equal(await page.inputValue("#search"), "Москва");
    assert.ok(await page.isHidden("#search-results") && await page.isHidden("#map-status"));
    await noSelection(page);
    if (i === 0) await shot(page, "catalog-error");
    if (i === 1) await page.tap("#retry-catalog");
    else await page.locator("#retry-catalog").evaluate((b) => { b.click(); b.click(); });
    console.log("Retry", reason, "OK");
  }
  await ready(page);
  await page.waitForSelector("#zoom-in:enabled");
  await page.waitForFunction(() => window.lateCompleted);
  assert.equal(plan.requests, failures.length + 1);
  assert.deepEqual(await page.evaluate(() => [window.maps, window.geo, window.pins.length]), [1, 0, 472]);
  assert.equal(await page.textContent("#announcement"), "Найдено складов: 262");
  await noSelection(page);
  await shot(page, "recovered");
  assert.equal(await page.evaluate(() => document.activeElement.id), "search");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.getAttribute("#search", "aria-activedescendant"), "warehouse-option-1");
  for (const group of [[317, 319], [421, 422]]) {
    await page.fill("#search", "м");
    await page.evaluate((id) => {
      document.querySelector("#search-results").scrollTop = 5000;
      window.pins.find((pin) => pin.id === id).click({ stopPropagation() {} });
    }, group[0]);
    await page.waitForTimeout(80);
    assert.deepEqual(await page.locator("#search-results button").evaluateAll((bs) => bs.map((b) => +b.dataset.id)), group);
    assert.equal(await page.getAttribute("#search", "aria-activedescendant"), null);
    await page.tap('[data-id="' + group[1] + '"]');
    assert.equal(await page.getAttribute("#warehouse-card", "data-id"), String(group[1]));
  }
  await page.close();
  const idle = await open({ catalog: [503, "reset", 50], map: "stub" });
  for (let i = 0; i < 2; i++) await idle.tap("#retry-catalog");
  await idle.waitForSelector("#zoom-in:enabled");
  assert.deepEqual(await idle.evaluate(() => [window.maps, window.geo, window.pins.length]), [1, 1, 472]);
  await idle.close();
  console.log("Late response, map, GPS, listeners and marker groups OK");
}

async function verifyFallbacks(open) {
  for (const module of ["app.js", "search.js"]) {
    const plan = { module, short: true };
    const page = await open(plan);
    await page.waitForSelector("#reload");
    assert.match(await page.textContent("#catalog-message"), /Не удалось запустить поиск/);
    assert.equal(plan.requests, 0);
    await shot(page, module + "-error");
    plan.module = null;
    await Promise.all([page.waitForNavigation(), page.tap("#reload")]);
    await ready(page);
    await page.close();
    console.log("Reload after", module, "OK");
  }
  for (const map of ["no-key", "config", "sdk", "timeout"]) {
    const page = await open({ map, short: true });
    await ready(page);
    await page.waitForFunction(() => document.getElementById("map-status").textContent.includes("Найдите склад"),
      null, { timeout: 18000 });
    assert.ok(await page.isHidden("#retry-catalog"));
    assert.doesNotMatch(await page.textContent("#map-status"), /API|ключ|SDK|dummy/i);
    await page.fill("#search", "м");
    assert.ok(await page.evaluate(() => {
      const status = document.querySelector("#map-status").getBoundingClientRect();
      const tools = document.querySelector(".map-tools").getBoundingClientRect();
      return status.bottom <= tools.top;
    }), "Map warning over controls");
    await page.fill("#search", "Нежинская");
    await page.keyboard.press("Enter");
    for (const selector of ["#warehouse-name", "#copy-address", "#route"]) {
      assert.ok(await page.locator(selector).evaluate((el) => {
        const r = el.getBoundingClientRect();
        return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
      }), selector + " obscured");
    }
    await page.tap("#copy-address");
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), catalog[0].address);
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.tap("#route")]);
    await popup.waitForURL("https://yandex.ru/maps/**");
    assert.equal(new URL(popup.url()).searchParams.get("rtext"), "~" + catalog[0].position.join());
    await popup.close();
    if (map === "timeout") await shot(page, "short-card");
    await page.close();
    console.log(map, "568×320 card, copy and route OK");
  }
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const errors = [];
  async function open(plan) {
    plan.requests = 0;
    const page = await browser.newPage({
      viewport: plan.short ? { width: 568, height: 320 } : { width: 390, height: 844 },
      hasTouch: true, isMobile: true, permissions: ["clipboard-read", "clipboard-write"],
    });
    page.setDefaultTimeout(5000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
      window.geo = 0;
      navigator.geolocation.getCurrentPosition = () => { window.geo++; };
      // Emulate a body reader that ignores AbortSignal and returns stale data.
      const json = Response.prototype.json;
      Response.prototype.json = async function () {
        const value = await json.call(this);
        if (this.headers.has("x-late")) {
          await new Promise((resolve) => setTimeout(resolve, 10800));
          window.lateCompleted = true;
        }
        return value;
      };
    });
    await page.context().route("**/*", async (route) => {
      const dest = route.request().url();
      if (dest.startsWith("https://yandex.ru/maps/")) return route.fulfill({ body: "Offline" });
      if (dest.startsWith("https://api-maps.yandex.ru/")) {
        if (plan.map === "sdk") return route.abort();
        if (plan.map === "timeout") return;
        assert.equal(plan.map, "stub");
        return route.fulfill({ contentType: "text/javascript", body: "(" + stubSdk + ")()" });
      }
      if (!dest.startsWith(url)) return route.abort();
      const name = dest.slice(url.length) || "index.html";
      if (name === plan.module) return route.abort();
      if (name === "warehouses.json") {
        const action = plan.catalog?.[plan.requests];
        plan.requests++;
        if (action === 503) return route.fulfill({ status: 503 });
        if (action === "reset") return route.abort("connectionreset");
        if (action === "invalid") return route.fulfill({ body: "{" });
        if (action === "empty") return route.fulfill({ json: [] });
        if (action === "late") return route.fulfill({ headers: { "x-late": "1" }, json: [catalog[0]] });
        if (action) await delay(action);
      }
      if (name === "config.json" && plan.map && plan.map !== "no-key") {
        if (plan.map === "config") return route.fulfill({ status: 503 });
        return route.fulfill({ json: { yandexMapsKey: "dummy" } });
      }
      return route.fulfill({ path: join(build, name) });
    });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    return page;
  }
  try {
    await verifyDelays(open);
    await verifyRetries(open);
    await verifyFallbacks(open);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
