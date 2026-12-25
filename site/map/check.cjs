const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { chromium, devices } = require("playwright");

const siteUrl = "https://barsicc.github.io/ozon/site/map/";
const stateKey = "ozon-map-tab-v2";

async function readView(page) {
  return page.evaluate((key) => JSON.parse(sessionStorage.getItem(key))?.view, stateKey);
}

async function waitForView(page, initialZoom, condition) {
  await page.waitForFunction(({ stateKey, initialZoom, condition }) => {
    const view = JSON.parse(sessionStorage.getItem(stateKey))?.view;
    return view && (condition === "greater" ? view.zoom > initialZoom : view.zoom === initialZoom);
  }, { stateKey, initialZoom, condition }, { timeout: 10000 });
  return readView(page);
}

async function pinch(page, context) {
  const box = await page.locator("#map").boundingBox();
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height * 0.4);
  const client = await context.newCDPSession(page);
  try {
    for (let distance = 25; distance <= 125; distance += 10) {
      await client.send("Input.dispatchTouchEvent", {
        type: distance === 25 ? "touchStart" : "touchMove",
        touchPoints: [{ x: x - distance, y, id: 1 }, { x: x + distance, y, id: 2 }],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await client.detach();
  }
}

async function pan(page, context, mobile) {
  const box = await page.locator("#map").boundingBox();
  const start = Math.round(box.x + box.width * (mobile ? 0.32 : 0.50));
  const finish = Math.round(box.x + box.width * 0.74);
  const y = Math.round(box.y + box.height * 0.4);
  if (!mobile) {
    await page.mouse.move(start, y);
    await page.mouse.down();
    await page.mouse.move(finish, y, { steps: 10 });
    await page.mouse.up();
    return;
  }
  const client = await context.newCDPSession(page);
  try {
    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: start, y }] });
    for (let step = 1; step <= 10; step++) {
      const x = Math.round(start + (finish - start) * step / 10);
      await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
      await new Promise((resolve) => setTimeout(resolve, 32));
    }
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await client.detach();
  }
}

async function settledView(page, get = readView) {
  let previous;
  for (let attempt = 0; attempt < 15; attempt++) {
    const view = await get(page);
    if (JSON.stringify(view) === JSON.stringify(previous)) return view;
    previous = view;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Положение карты продолжает меняться");
}

async function checkRelease() {
  const buildDir = mkdtempSync(join(tmpdir(), "ozon-map-check-"));
  let browser;
  let stage = "сборка сайта";
  try {
    execFileSync("python3", [join(__dirname, "build.py"), buildDir], { stdio: "inherit" });
    const warehouses = JSON.parse(readFileSync(join(buildDir, "warehouses.json"), "utf8"));
    assert.equal(warehouses.length, 475);
    const verified = warehouses.find((warehouse) => warehouse.position);
    assert.ok(verified);
    const longest = warehouses.reduce((a, b) => a.address.length >= b.address.length ? a : b);
    const [latitude, longitude] = verified.position;

    stage = "запуск Chrome";
    browser = await chromium.launch({ channel: "chrome" });

    const contexts = [
      ["iPhone 13 (эмуляция Chrome)", devices["iPhone 13"]],
      ["Pixel 7 (эмуляция Chrome)", devices["Pixel 7"]],
      ["Chrome на ПК", { viewport: { width: 1200, height: 850 } }],
    ];
    for (const [label, device] of contexts) {
      const mobile = Boolean(device.isMobile);
      const context = await browser.newContext({
        ...device,
        geolocation: { latitude, longitude },
        permissions: ["geolocation", "clipboard-read", "clipboard-write"],
      });
      const types = {
        "": ["index.html", "text/html"],
        "styles.css": ["styles.css", "text/css"],
        "app.js": ["app.js", "text/javascript"],
        "search.js": ["search.js", "text/javascript"],
        "config.json": ["config.json", "application/json"],
        "warehouses.json": ["warehouses.json", "application/json"],
      };
      // The exact release files use the Referer allowed by the repo's key.
      // Yandex API, modules, and tile requests go to Yandex directly.
      await context.route(new RegExp("^" + siteUrl.replaceAll(".", "\\.")), (route) => {
        const path = new URL(route.request().url()).pathname.slice(new URL(siteUrl).pathname.length);
        const file = types[path];
        return file ? route.fulfill({ path: join(buildDir, file[0]), contentType: file[1] }) : route.abort();
      });
      const page = await context.newPage();
      await page.addInitScript(() => {
        const geo = navigator.geolocation;
        const locate = geo.getCurrentPosition.bind(geo);
        window.geoRequests = 0;
        geo.getCurrentPosition = (...args) => { window.geoRequests++; return locate(...args); };
      });
      await page.addInitScript(() => {
        document.addEventListener("load", event => {
          if (event.target.tagName !== "SCRIPT" || !event.target.src.startsWith("https://api-maps.yandex.ru/")) return;
          ymaps.ready(() => {
            ymaps.Map = new Proxy(ymaps.Map, {
              construct(target, args) {
                const map = Reflect.construct(target, args);
                window.testMapView = () => ({ center: map.getCenter(), zoom: map.getZoom() });
                return map;
              },
            });
          });
        }, true);
      });
      const errors = [];
      page.on("pageerror", () => { errors.push(true); });

      stage = `${label}: загрузка API и тайла`;
      const api = page.waitForResponse((response) =>
        response.url().startsWith("https://api-maps.yandex.ru/2.1/") && response.ok(),
      { timeout: 30000 });
      const tile = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return /\.yandex\.(net|ru|com)$/.test(url.hostname)
          && /renderer-tiles|\/tiles?(?:[/?]|$)/i.test(url.hostname + url.pathname)
          && response.ok() && response.headers()["content-type"]?.startsWith("image/");
      }, { timeout: 30000 });
      await Promise.all([page.goto(siteUrl, { waitUntil: "domcontentloaded" }), api, tile]);

      await page.waitForSelector("[data-ready=true]");
      const initial = await waitForView(page, 4, "equal");
      assert.equal(await page.evaluate(() => window.geoRequests), 0);

      stage = `${label}: жест зума`;
      if (mobile) {
        await pinch(page, context);
      } else {
        await page.mouse.move(600, 370);
        await page.mouse.wheel(0, -450);
      }
      const zoomed = await waitForView(page, initial.zoom, "greater");
      assert.ok(zoomed.zoom > initial.zoom);

      stage = `${label}: выбор склада из поиска`;
      const search = page.locator("#search");
      await page.click("#open-search");
      await search.fill(verified.address);
      await page.locator(`#search-results button[data-id="${verified.id}"]`).click();
      stage = `${label}: отрисовка выбранной проверенной метки`;
      await page.locator(`.warehouse-pin.is-selected[data-warehouse-id="${verified.id}"]`).waitFor({ timeout: 10000 });
      assert.equal(await page.locator("#warehouse-address").textContent(), verified.address);
      const verifiedUrl = new URL(await page.locator("#route").getAttribute("href"));
      assert.equal(verifiedUrl.searchParams.get("rtext"), "~" + verified.position.join(","));
      stage = `${label}: зум кнопкой`;
      const markerZoom = (await readView(page)).zoom;
      for (let zoom = markerZoom; zoom < 18; zoom += 1) {
        await page.locator("#zoom-in").click();
        await waitForView(page, zoom, "greater");
      }
      await page.locator("#close-card").click();
      stage = `${label}: обычная метка на уровне зума 18`;
      const marker = page.locator(`.warehouse-pin[data-warehouse-id="${verified.id}"]`);
      await marker.waitFor({ timeout: 10000 });
      const box = await marker.boundingBox();
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className, { x, y });
      stage = `${label}: нажатие на проверенную метку (${Math.round(x)}, ${Math.round(y)}, ${String(hit).slice(0, 100)})`;
      if (mobile) await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y);
      await page.locator("#warehouse-card").waitFor({ timeout: 10000 });
      assert.equal(await page.locator("#warehouse-address").textContent(), verified.address);
      stage = `${label}: кнопка геопозиции`;
      await page.locator("#geolocate").click();
      await page.waitForFunction(() => window.geoRequests === 1);
      await page.waitForFunction(() => !JSON.parse(sessionStorage.getItem("ozon-map-tab-v2")).view);
      // GPS-derived centers are private. Inspect the real SDK instead of persisting them.
      const liveView = () => page.evaluate(() => window.testMapView());
      await page.waitForFunction(() => window.testMapView().zoom === 14);
      const gps = await liveView();
      assert.ok(Math.abs(gps.center[0] - latitude) < 0.04);
      assert.ok(Math.abs(gps.center[1] - longitude) < 0.04);

      stage = `${label}: ручное смещение карты`;
      const located = await settledView(page, liveView);
      await pan(page, context, mobile);
      await page.waitForFunction(({ center }) => {
        const view = window.testMapView();
        return Math.abs(view.center[1] - center[1]) > 0.0005;
      }, { stateKey, center: located.center }, { timeout: 10000 });
      const panned = await settledView(page, liveView);
      assert.equal(panned.zoom, located.zoom);
      assert.equal(await page.locator("#warehouse-address").textContent(), verified.address);
      const otherTab = await context.newPage();
      await otherTab.bringToFront();
      await page.bringToFront();
      assert.deepEqual(await liveView(), panned);
      assert.equal(await page.locator("#warehouse-address").textContent(), verified.address);
      await otherTab.close();

      stage = `${label}: копирование длинного адреса и переход к маршруту`;
      await page.click("#back-list");
      await search.fill(longest.address);
      await page.locator(`#search-results button[data-id="${longest.id}"]`).click();
      assert.equal(await page.locator("#warehouse-address").textContent(), longest.address);
      await page.locator("#copy-address").click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), longest.address);
      const link = page.locator("#route");
      const routeUrl = new URL(await link.getAttribute("href"));
      assert.equal(routeUrl.origin + routeUrl.pathname, "https://yandex.ru/maps/");
      assert.equal(routeUrl.searchParams.get("rtext"), "~" + (longest.position?.join(",") ?? longest.address));
      assert.equal(routeUrl.searchParams.get("rtt"), "auto");
      const before = await readView(page);
      const opened = context.waitForEvent("page");
      await link.click();
      const routePage = await opened;
      await routePage.waitForURL((url) => /(^|\.)yandex\.(ru|com)$/.test(url.hostname) && url.pathname.startsWith("/maps"), {
        waitUntil: "commit", timeout: 25000,
      });
      await routePage.close();
      await page.bringToFront();
      assert.deepEqual(await readView(page), before);
      assert.equal(await page.locator("#warehouse-address").textContent(), longest.address);
      assert.deepEqual(errors, []);

      await context.close();
      console.log(`${label}: API 2.1 и тайл, проверенная метка, геопозиция, зум и сдвиг карты, копирование и маршрут, сохранение вкладки.`);
    }
  } catch {
    // Browser errors and network request URLs can contain the API key.
    throw new Error(`Приёмка не пройдена на шаге «${stage}».`);
  } finally {
    await browser?.close();
    rmSync(buildDir, { recursive: true, force: true });
  }
}

module.exports = checkRelease;
