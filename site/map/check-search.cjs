// Run the real static build without a key, SDK or outbound requests.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { chromium } = require("playwright");

const url = "http://localhost/site/map/";

async function checkCatalog(page, warehouses) {
  // Exercise the same input, option, keyboard and copy handlers as the UI. Do not
  // substitute a matcher, a clipboard mock, or an expected list of warehouse IDs.
  const totals = await page.evaluate(async (warehouses) => {
    const input = document.querySelector("#search");
    const results = document.querySelector("#search-results");
    const card = document.querySelector("#warehouse-card");
    function check(condition, message) {
      if (!condition) throw new Error(message + " — " + input.value);
    }
    function query(value) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      check(!results.hidden && card.hidden, "Search state");
      return [...results.querySelectorAll("button")].map((button) => +button.dataset.id);
    }
    function enter() {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      check(!results.hidden && card.hidden, "Unexpected selection");
    }
    let postcodes = 0, suffixes = 0, units = 0, copied = 0;
    for (const { id, address, name, region, position } of warehouses) {
      check(query(address).includes(id), "Missing address " + id);
      if ([317, 319, 421, 422].includes(id)) enter();
      for (const code of address.match(/(?<!\d)\d{6}(?!\d)/g) ?? []) {
        check(query(code).includes(id), "Missing postcode " + id);
        postcodes++;
      }
      const suffix = address.match(/^\d{4}([1-9]\d)(?!\d)/)?.[1];
      if (suffix && ![address.slice(6), region, name].some((text) => text.includes(suffix))) {
        check(!query(name + " " + suffix).includes(id), "Postcode mistaken for house " + id);
        enter();
        suffixes++;
      }
      // Unicode-aware equivalent of the audit's Python re.I word boundary.
      const unit = address.match(/(?<!\d)(\d{1,3})\s*,?\s*к(?:орпус|орп)?\.?\s*(\d+)(?![\p{L}\p{N}_])/iu);
      if (unit) {
        for (const separator of ["к", " к ", " корпус ", " корп. "]) {
          check(query(name + " " + unit[1] + separator + unit[2]).includes(id), "Missing unit " + id);
        }
        units++;
      }
      check(query(name)[0] === id, "Name rank " + id);
      results.querySelector("button").click();
      check(!card.hidden && +card.dataset.id === id && results.hidden, "Displayed selection");
      check(JSON.parse(sessionStorage.getItem("ozon-map-tab-v1")).selected.id === id, "Stored selection");
      check(document.querySelector("#warehouse-name").textContent === name, "Wrong title");
      check(document.querySelector("#warehouse-address").textContent === address, "Wrong address");
      const route = new URL(document.querySelector("#route").href);
      check(route.origin + route.pathname === "https://yandex.ru/maps/" && route.searchParams.get("rtt") === "auto"
        && route.searchParams.get("rtext") === "~" + (position?.join(",") ?? address), "Wrong route");
      document.querySelector("#copy-address").click();
      check(await navigator.clipboard.readText() === address, "Wrong clipboard " + id);
      copied++;
    }

    for (const value of ["Нежинская 17", "Химки Нагорное 14", "Нежинская 6 к 9", "Нежинская 1к1",
      "Нежинская 6 стр 1", "Нежинская владение 6", "Ленинградское дом 5", "Кунцево дом 1",
      "Дальневосточный д 54", "Савушкина д 65", "Еремино д 3", "Алтуфьево д 4/1"]) {
      check(!query(value).length, "False match");
    }
    for (const [value, expected] of [
      ["Химки Нагорное шоссе 4", 177], ["Химки Нагорное 4", 177], ["Химки Нагорное ш. 4", 177],
      ["Дмитровское шоссе", 174], ["Дмитровское", 174], ["Ленинградское владение 5", 167],
      ["Шарикоподшипниковская 2000+ м²", 100], ["Гражданский 75к7стр1", 322], ["Цандера 7к2а", 122],
      ["Бестужевская 10 лит. А", 317], ["Еремино стр 49А/3", 244], ["Алтуфьево пом 4/1", 182],
      ["6-я Радиальная 3к5", 129], ["Химки Подрезково стр 4с", 227], ["Челябинск 250-летия 27", 415],
    ]) check(query(value)[0] === expected, "Expected " + expected);
    check(query("Ленинградское 5").join() === "167,105" && results.lastChild.querySelector("small"), "Partial number");
    check(query("хим").join() === "167,177,184,227,19", "Prefix rank");
    check(query("Москва с").includes(2), "Missing partial name");
    return { copied, postcodes, suffixes, units };
  }, warehouses);
  assert.deepEqual(totals, { copied: 475, postcodes: 446, suffixes: 360, units: 83 });
  console.log("Catalog, names, addresses, selection, routes and clipboard", totals);
}

async function checkInteraction(page, warehouses, touch) {
  const search = page.locator("#search");
  const list = page.locator("#search-results");
  const card = page.locator("#warehouse-card");
  const copy = page.locator("#copy-address");
  const route = page.locator("#route");
  const activate = (locator) => touch ? locator.tap() : locator.click();
  const active = () => search.getAttribute("aria-activedescendant");
  const scroll = () => list.evaluate((element) => element.scrollTop);
  const selected = async (id) => {
    assert.ok(await card.isVisible());
    assert.equal(await card.getAttribute("data-id"), String(id));
    assert.equal(await page.locator("#warehouse-address").textContent(), warehouses[id - 1].address);
    assert.ok(await page.locator("#warehouse-name").evaluate((name) => {
      const rect = name.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === name;
    }), "Card title obscured");
  };

  await search.fill("Химки");
  await activate(list.locator('[data-id="167"]'));
  await selected(167);
  await page.evaluate(() => navigator.clipboard.writeText("unchanged"));
  await search.fill("Москва");
  assert.equal(await list.locator("button").count(), 262);
  assert.ok(await card.isHidden() && await copy.isDisabled());
  assert.equal(await route.getAttribute("href"), null);
  assert.doesNotMatch(await page.locator("body").ariaSnapshot(), /Скопировать адрес|Построить маршрут/);
  for (const command of [copy, route]) {
    await command.evaluate((element) => { element.focus(); element.click(); });
    assert.ok(await search.evaluate((el) => document.activeElement === el));
  }
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "region");
  await page.keyboard.press("Shift+Tab");
  await search.press("Enter");
  assert.ok(await card.isHidden());
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "unchanged");
  assert.equal(page.context().pages().length, 1);
  await search.press("Escape");
  await selected(167);
  await activate(search);
  assert.ok(await card.isHidden());
  await search.clear();
  await selected(167);
  await activate(copy);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), warehouses[166].address);
  await activate(page.locator("#close-card"));
  assert.equal(await route.getAttribute("href"), null);

  for (const [query, count] of [["Краснодар", 41], ["Химки Нагорно", 1], ["Москва", 262]]) {
    await search.fill(query);
    assert.equal(await list.locator("button").count(), count);
    await search.press("Enter");
    assert.ok(await card.isHidden() && await list.isVisible());
  }
  await search.press("ArrowDown");
  await search.press("ArrowDown");
  assert.equal(await active(), "warehouse-option-2");
  await search.press("ArrowUp");
  assert.equal(await active(), "warehouse-option-1");
  await list.evaluate((el) => { el.scrollTop = 3200; });
  await search.press("Enter");
  assert.ok(await card.isHidden());
  await search.press("Escape");
  await activate(search);
  assert.equal(await scroll(), 3200);
  assert.equal(await active(), null);
  await search.fill("м");
  await list.evaluate((el) => { el.scrollTop = 4200; });
  await page.keyboard.press("End");
  await page.keyboard.insertText("о");
  assert.equal(await scroll(), 0);
  await search.press("ArrowUp");
  assert.ok(await scroll() > 0);
  await page.locator("#region").selectOption({ index: 1 });
  assert.equal(await active(), null);
  assert.equal(await scroll(), 0);
  await page.locator("#region").selectOption("");
  await search.fill("Москва");
  for (let i = 0; i < 8; i++) await search.press("ArrowDown");
  assert.equal(await active(), "warehouse-option-8");
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await search.press("Enter");
  await selected(8);
  await search.fill(warehouses[0].address);
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.ok(await card.isHidden());
  await search.press("Enter");
  await selected(1);
  await search.fill("Флотская");
  await search.press("Enter");
  await selected(431);
  await activate(copy);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), warehouses[430].address);
  const opened = page.context().waitForEvent("page");
  await activate(route);
  const popup = await opened;
  await popup.waitForURL("https://yandex.ru/maps/**");
  assert.equal(new URL(popup.url()).searchParams.get("rtext"), "~" + warehouses[430].address);
  await popup.close();
  await page.bringToFront();
  await selected(431);
  await page.reload();
  await card.waitFor();
  await selected(431);
  await page.keyboard.press("Escape");
  assert.ok(await card.isHidden());
}

async function run() {
  const build = mkdtempSync(join(tmpdir(), "ozon-search-"));
  let browser;
  try {
    execFileSync("python3", [join(__dirname, "build.py"), build], { env: { ...process.env, YANDEX_MAPS_JS_API_KEY: "" } });
    const warehouses = JSON.parse(readFileSync(join(build, "warehouses.json"), "utf8"));
    assert.equal(warehouses.filter((row) => row.position).length, 474);
    assert.equal(new Set(warehouses.filter((row) => row.position).map((row) => row.position.join())).size, 472);
    assert.equal(warehouses[430].position, undefined);
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    console.log("Chromium", browser.version());
    for (const [width, height] of [[320, 568], [360, 800], [390, 844], [412, 915], [568, 320], [1280, 850]]) {
      const touch = width < 720;
      const context = await browser.newContext({
        viewport: { width, height }, hasTouch: touch, isMobile: touch,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      await context.route("**/*", (route) => {
        const path = route.request().url();
        if (path.startsWith(url)) return route.fulfill({ path: join(build, path.slice(url.length) || "index.html") });
        if (path.startsWith("https://yandex.ru/maps/")) return route.fulfill({ body: "Offline route check" });
        return route.abort();
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.setDefaultTimeout(5000);
      await page.goto(url);
      await page.waitForSelector("#region option:nth-child(15)", { state: "attached" });
      assert.equal(await page.locator("#region option").count(), 15);
      await checkInteraction(page, warehouses, touch);
      console.log(width + "×" + height, "selection, keyboard, scrolling, reload and popup OK");
      if (!touch) await checkCatalog(page, warehouses);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser?.close();
    rmSync(build, { recursive: true, force: true });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
