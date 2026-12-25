const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { chromium, devices } = require("playwright");

const url = new URL(process.env.MAP_URL);
const release = process.env.MAP_RELEASE;

async function waitForRelease() {
  const marker = new URL("release.txt", url);
  marker.searchParams.set("release", release);
  for (let attempt = 0; attempt < 18; attempt++) {
    try {
      const response = await fetch(marker, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (response.ok && (await response.text()).trim() === release) return;
    } catch {
      // GitHub Pages can take a short time to serve the new deployment.
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error("Опубликованный сайт ещё не отдаёт выбранный выпуск.");
}

async function checkPublished() {
  await waitForRelease();
  const expected = JSON.parse(execFileSync("python3", [
    "-B", "-c", "import json; from build import prepare_data; print(json.dumps(prepare_data()))",
  ], { cwd: __dirname, encoding: "utf8" }));
  const previousBytes = execFileSync("git", [
    "show", `${process.env.MAP_PREVIOUS_RELEASE}:site/map/coordinates.json`,
  ], { cwd: __dirname });
  const previous = JSON.parse(previousBytes);
  const unchangedCoordinates = previousBytes.equals(readFileSync(join(__dirname, "coordinates.json")));
  const positionCounts = new Map();
  for (const warehouse of expected) {
    if (!warehouse.position) continue;
    const key = warehouse.position.join(",");
    positionCounts.set(key, (positionCounts.get(key) ?? 0) + 1);
  }
  const newVerified = expected.find((warehouse) => warehouse.position && !previous[warehouse.id]
    && positionCounts.get(warehouse.position.join(",")) === 1);
  // A UI-only release must exercise an existing uniquely located warehouse.
  // Never fall back for a change to the coordinate file.
  const verified = newVerified ?? (unchangedCoordinates
    ? expected.find((warehouse) => warehouse.id === 1 && warehouse.position
      && positionCounts.get(warehouse.position.join(",")) === 1)
    : undefined);
  const unverified = expected.find((warehouse) => !warehouse.position);
  assert.ok(verified, "Ожидается новая отдельная метка либо неизменные координаты и контрольная метка ID 1");
  const [latitude, longitude] = verified.position;
  let stage = "запуск Chrome";
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const context = await browser.newContext({
      ...devices["Pixel 7"],
      geolocation: { latitude, longitude },
      permissions: ["geolocation"],
    });
    stage = "загрузка опубликованного каталога";
    const dataResponse = await context.request.get(new URL("warehouses.json", url).href);
    assert.ok(dataResponse.ok());
    const warehouses = await dataResponse.json();
    assert.equal(warehouses.length, 475);
    assert.deepEqual(warehouses, expected);
    const marked = warehouses.filter((warehouse) => warehouse.position);
    const unique = new Set(marked.map((warehouse) => warehouse.position.join(",")));
    console.log(`Публичный каталог: ${marked.length} складов с координатами; ${unique.size} отдельных точек; ${warehouses.length - marked.length} складов без метки.`);

    stage = "HTTPS-адрес, JavaScript API 2.1 и тайл подложки";
    const page = await context.newPage();
    const api = page.waitForResponse((response) =>
      response.ok() && response.url().startsWith("https://api-maps.yandex.ru/2.1/"),
    { timeout: 35000 });
    const tile = page.waitForResponse((response) => {
      const source = new URL(response.url());
      return /\.yandex\.(net|ru|com)$/.test(source.hostname)
        && /renderer-tiles|\/tiles?(?:[/?]|$)/i.test(source.hostname + source.pathname)
        && response.ok() && response.headers()["content-type"]?.startsWith("image/");
    }, { timeout: 35000 });
    const [document, apiResponse] = await Promise.all([
      page.goto(url.href, { waitUntil: "domcontentloaded" }), api, tile,
    ]);
    assert.ok(document.ok());
    assert.equal(page.url(), url.href);
    const referer = await apiResponse.request().headerValue("referer");
    assert.equal(new URL(referer).origin, url.origin);
    console.log("HTTPS HTTP 200. JavaScript API 2.1 и тайл подложки получены от Яндекса.");

    stage = "поиск всех складов по исходным адресам";
    await page.waitForSelector("[data-ready=true]");
    await page.click("#open-search");
    const absent = await page.evaluate((catalog) => {
      const input = document.getElementById("search");
      return catalog.filter(({ id, address }) => {
        input.value = address;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return !document.querySelector(`#search-results [data-id="${id}"]`);
      }).map(({ id }) => id);
    }, warehouses);
    assert.deepEqual(absent, []);
    console.log(`Поиск возвращает все ${warehouses.length} складов по исходным адресам.`);

    stage = "отображение контрольной метки";
    const search = page.locator("#search");
    await search.fill(verified.name);
    await page.locator(`#search-results button[data-id="${verified.id}"]`).click();
    await page.locator(`.warehouse-pin.is-selected[data-warehouse-id="${verified.id}"]`).waitFor();
    assert.equal(await page.locator("#warehouse-address").textContent(), verified.address);

    stage = "открытие карточки нажатием на контрольную метку";
    const stateKey = "ozon-map-tab-v2";
    const view = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key))?.view, stateKey);
    for (let zoom = view.zoom; zoom < 18; zoom += 1) {
      await page.locator("#zoom-in").click();
      await page.waitForFunction(({ key, previousZoom }) =>
        JSON.parse(sessionStorage.getItem(key))?.view?.zoom > previousZoom,
      { key: stateKey, previousZoom: zoom });
    }
    await page.locator("#close-card").click();
    const marker = page.locator(`.warehouse-pin[data-warehouse-id="${verified.id}"]`);
    await marker.waitFor({ timeout: 10000 });
    const box = await marker.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator("#warehouse-card").waitFor({ timeout: 10000 });
    assert.equal(await page.locator("#warehouse-address").textContent(), verified.address);
    console.log(`Нажатие на контрольную метку открыло карточку «${verified.name}».`);

    stage = "проверка карточек Москвы, Подмосковья, Петербурга и юга России";
    for (const id of [65, 175, 203, 251, 254, 294, 344, 358, 407]) {
      const item = warehouses.find((w) => w.id === id);
      await page.click("#back-list");
      await search.fill(item.address);
      await page.locator(`#search-results button[data-id="${id}"]`).click();
      await page.locator(`.warehouse-pin.is-selected[data-warehouse-id="${id}"]`).waitFor();
      assert.equal(await page.locator("#warehouse-address").textContent(), item.address);
      const route = new URL(await page.locator("#route").getAttribute("href"));
      assert.equal(route.searchParams.get("rtext"), "~" + item.position.join(","));
    }
    console.log("Проверены карточки, метки и маршруты 9 дополнительных складов.");

    if (unverified) {
      stage = "поиск и карточка склада без координат";
      await page.click("#back-list");
      await search.fill(unverified.address);
      await page.locator(`#search-results button[data-id="${unverified.id}"]`).click();
      await page.locator("#warehouse-card").waitFor();
      await page.locator("#warehouse-note").waitFor();
      assert.equal(await page.locator("#warehouse-name").textContent(), unverified.name);
      assert.equal(await page.locator("#warehouse-address").textContent(), unverified.address);
      assert.equal(await page.locator(`.warehouse-pin[data-warehouse-id="${unverified.id}"]`).count(), 0);
      console.log(`Склад «${unverified.name}» найден по адресу. Карточка открылась, метки нет.`);
    }
    console.log(`Проверен опубликованный выпуск ${release} по адресу ${url.href}`);
  } catch {
    // Network diagnostic messages can contain the browser key.
    throw new Error(`Проверка опубликованной карты остановилась на шаге «${stage}».`);
  } finally {
    await browser.close();
  }
}

checkPublished().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
