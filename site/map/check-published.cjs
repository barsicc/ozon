const assert = require("node:assert/strict");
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
  let stage = "запуск Chrome";
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const context = await browser.newContext({
      ...devices["Pixel 7"],
      geolocation: { latitude: 55.7096004, longitude: 37.470771 },
      permissions: ["geolocation"],
    });
    stage = "загрузка опубликованного каталога";
    const dataResponse = await context.request.get(new URL("warehouses.json", url).href);
    assert.ok(dataResponse.ok());
    const warehouses = await dataResponse.json();
    assert.equal(warehouses.length, 475);
    assert.equal(warehouses.filter((warehouse) => warehouse.position).length, 274);
    const verified = warehouses.find((warehouse) => warehouse.position);
    const unverified = warehouses.find((warehouse) => !warehouse.position);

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

    stage = "отображение метки склада с проверенными координатами";
    const search = page.locator("#search");
    await search.fill(verified.name);
    await page.locator(`#search-results button[data-id="${verified.id}"]`).click();
    await page.locator(`.warehouse-pin.is-selected[data-warehouse-id="${verified.id}"]`).waitFor();
    assert.equal(await page.locator("#warehouse-address").textContent(), verified.address);
    console.log(`Видна метка и открылась карточка «${verified.name}».`);

    stage = "поиск и карточка склада без координат";
    await search.fill(unverified.address);
    await page.locator(`#search-results button[data-id="${unverified.id}"]`).click();
    await page.locator("#warehouse-card").waitFor();
    await page.locator("#warehouse-note").waitFor();
    assert.equal(await page.locator("#warehouse-name").textContent(), unverified.name);
    assert.equal(await page.locator("#warehouse-address").textContent(), unverified.address);
    assert.equal(await page.locator(`.warehouse-pin[data-warehouse-id="${unverified.id}"]`).count(), 0);
    console.log(`Склад «${unverified.name}» найден по адресу. Карточка открылась, метки нет.`);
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
