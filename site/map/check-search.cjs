// Run the real static build without a key, SDK or outbound requests.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { chromium } = require("playwright");

async function openSearch(page) {
  if (await page.isHidden("#search")) {
    await page.click(await page.isVisible("#warehouse-card") ? "#back-list" : "#open-search");
  }
  await page.focus("#search");
}
async function fill(page, text) {
  await openSearch(page);
  await page.fill("#search", text);
}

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
      if (results.hidden) document.querySelector(card.hidden ? "#open-search" : "#back-list").click();
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      check(!results.hidden && card.hidden, "Search state");
      const total = Number(results.querySelector("button")?.getAttribute("aria-setsize") ?? 0);
      while (results.childElementCount < total) {
        const before = results.childElementCount;
        results.scrollTop = results.scrollHeight;
        results.dispatchEvent(new Event("scroll"));
        check(results.childElementCount > before, "Unreachable rows");
      }
      results.scrollTop = 0;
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
      check(JSON.parse(sessionStorage.getItem("ozon-map-tab-v2")).selected.id === id, "Stored selection");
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
      enter();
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
  async function checkList(count) {
    assert.equal(await page.locator("#announcement").textContent(), "Найдено складов: " + count);
    assert.equal(await scroll(), 0);
    // Traverse with native scroll events. Every position must become reachable.
    while (await list.locator("button").count() < count) {
      const before = await list.locator("button").count();
      await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await list.locator("button").nth(before).waitFor({ state: "attached" });
    }
    const ids = await list.locator("button").evaluateAll((buttons) => buttons.map((b) => +b.dataset.id));
    const { createSearch } = await import("./search.js");
    const expected = createSearch(warehouses)(await search.inputValue(), "").matches;
    assert.equal(ids.length, count);
    assert.deepEqual(ids, expected.map(({ warehouse }) => warehouse.id));
    await list.evaluate((el) => { el.scrollTop = 0; });
  }
  const selected = async (id) => {
    assert.ok(await card.isVisible());
    assert.equal(await card.getAttribute("data-id"), String(id));
    assert.equal(await page.locator("#warehouse-address").textContent(), warehouses[id - 1].address);
    assert.ok(await page.locator("#warehouse-name").evaluate((name) => {
      const rect = name.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === name;
    }), "Card title obscured");
  };

  await fill(page, "Химки");
  await activate(list.locator('[data-id="167"]'));
  await selected(167);
  await page.evaluate(() => navigator.clipboard.writeText("unchanged"));
  const old = await page.evaluateHandle(() => [document.querySelector("#copy-address"), document.querySelector("#route")]);
  await fill(page, "Москва");
  await checkList(262);
  assert.ok(await card.isHidden());
  assert.equal(await copy.count() + await route.count(), 0);
  assert.doesNotMatch(await page.locator("body").ariaSnapshot(), /Копировать|Яндекс Карты ↗/);
  assert.ok(await old.evaluate(([copy, link]) => {
    for (const command of [copy, link]) {
      command.focus();
      command.click();
    }
    return copy.disabled && !link.hasAttribute("href") && document.activeElement.id === "search";
  }));
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "clear");
  await page.keyboard.press("Shift+Tab");
  await search.press("Enter");
  assert.ok(await card.isHidden());
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "unchanged");
  assert.equal(page.context().pages().length, 1);
  await search.press("Escape");
  await selected(167);
  await openSearch(page);
  assert.ok(await card.isHidden());
  await fill(page, "");
  assert.equal(await copy.count() + await route.count(), 0);
  assert.equal(await list.locator("button").first().getAttribute("aria-setsize"), "475");
  await activate(page.locator("#cancel"));
  await selected(167);
  await activate(copy);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), warehouses[166].address);
  await activate(page.locator("#close-card"));
  assert.equal(await route.count(), 0);

  for (const [query, count] of [["Краснодар", 41], ["Химки Нагорно", 1], ["Москва", 262]]) {
    await fill(page, query);
    await checkList(count);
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
  const anchor = await list.evaluate(el => [...el.querySelectorAll("button")].find(button =>
    button.getBoundingClientRect().top >= el.getBoundingClientRect().top).dataset.id);
  const row = list.locator('[data-id="' + anchor + '"]');
  const offset = await row.evaluate(el => el.getBoundingClientRect().top);
  await row.evaluate(el => el.click());
  await activate(page.locator("#back-list"));
  assert.ok(Math.abs(await row.evaluate(el => el.getBoundingClientRect().top) - offset) <= 1);
  assert.equal(await page.evaluate(() => document.activeElement.id), "search-results");
  await openSearch(page);
  assert.equal(await active(), null);
  await fill(page, "м");
  await checkList(447);
  await list.evaluate((el) => { el.scrollTop = 4200; });
  await page.keyboard.press("End");
  await page.keyboard.insertText("о");
  assert.equal(await scroll(), 0);
  await search.press("ArrowUp");
  assert.ok(await scroll() > 0);
  await activate(page.locator("#clear"));
  assert.equal(await active(), null);
  assert.equal(await scroll(), 0);
  assert.equal(await page.locator("#region").count(), 0);
  await fill(page, "Москва");
  for (let i = 0; i < 8; i++) await search.press("ArrowDown");
  assert.equal(await active(), "warehouse-option-8");
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await search.press("Enter");
  await selected(8);
  await fill(page, warehouses[0].address);
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.ok(await card.isHidden());
  await search.press("Enter");
  await selected(1);
  await fill(page, "Флотская");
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

async function checkNavigation(page, warehouses) {
  const search = page.locator("#search");
  const list = page.locator("#search-results");
  const card = page.locator("#warehouse-card");
  const { createSearch } = await import("./search.js");
  const find = createSearch(warehouses);
  const ids = find("м", "").matches.map(({ warehouse }) => warehouse.id);
  const frames = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const shot = async (name) => {
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, name + ".png") });
  };

  // Consecutive edits without an idle pause, including a real clipboard paste.
  await fill(page, "");
  await search.pressSequentially("Москва");
  assert.equal(await page.textContent("#announcement"), "Найдено складов: 262");
  for (let i = 0; i < 5; i++) await search.press("Backspace");
  assert.equal(await search.inputValue(), "М");
  assert.equal(await page.textContent("#announcement"), "Найдено складов: 447");
  await search.press("ArrowUp");
  assert.equal(await search.getAttribute("aria-activedescendant"), "warehouse-option-" + ids.at(-1));
  await shot("last");
  await page.evaluate(() => navigator.clipboard.writeText("Химки"));
  await search.press("Control+a");
  await search.press("Control+v");
  await frames();
  assert.equal(await search.inputValue(), "Химки");
  assert.equal(await search.getAttribute("aria-activedescendant"), null);
  assert.equal(await list.locator("button").first().getAttribute("data-id"), "167");
  await search.press("ArrowDown");
  await search.press("Enter");
  await fill(page, "Москва");
  await list.locator("button").first().tap();
  assert.equal(await card.getAttribute("data-id"), "1");
  await page.tap("#copy-address");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), warehouses[0].address);
  assert.equal(new URL(await page.getAttribute("#route", "href")).searchParams.get("rtext"), "~" + warehouses[0].position.join());

  // Each arrow must expose the actual option, including the tail and batch boundaries.
  for (const reverse of [true, false]) {
    await fill(page, "");
    await fill(page, "м");
    await page.evaluate(async ({ ids, reverse }) => {
      const input = document.querySelector("#search");
      const list = document.querySelector("#search-results");
      for (let step = 0; step < ids.length; step++) {
        const index = reverse ? ids.length - 1 - step : step;
        input.dispatchEvent(new KeyboardEvent("keydown", {
          key: reverse ? "ArrowUp" : "ArrowDown", bubbles: true, cancelable: true,
        }));
        if (step % 13 === 0) await new Promise(requestAnimationFrame);
        const option = document.getElementById(input.getAttribute("aria-activedescendant"));
        const box = option?.getBoundingClientRect();
        const view = list.getBoundingClientRect();
        if (!option || document.activeElement !== input || +option.dataset.id !== ids[index]
            || option.ariaSelected !== "true" || +option.ariaPosInSet !== index + 1
            || +option.ariaSetSize !== ids.length || box.top < view.top || box.top >= view.bottom) {
          throw Error("Invalid active option at " + index + " " + JSON.stringify({
            reverse, box, view, top: list.scrollTop, id: option?.dataset.id, expected: ids[index],
            focus: document.activeElement.id, active: input.getAttribute("aria-activedescendant"),
          }));
        }
      }
    }, { ids, reverse });
    await search.press("Enter");
    assert.equal(await card.getAttribute("data-id"), String(reverse ? ids[0] : ids.at(-1)));
  }

  await fill(page, "");
  await fill(page, "м");
  await search.evaluate((input) => {
    for (let i = 0; i < 100; i++) input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
  });
  await frames();
  await page.setViewportSize({ width: 320, height: 568 });
  await frames();
  await page.addStyleTag({ content: "html { font-size: 150% }" });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize), "24px");
  await frames();
  assert.equal(await search.getAttribute("aria-activedescendant"), "warehouse-option-" + ids[99]);
  assert.ok(await page.evaluate(() => document.querySelector("#map-status").getBoundingClientRect().bottom
    <= document.querySelector(".map-tools").getBoundingClientRect().top), "Large text status over controls");
  await shot("large-text");
  await search.press("Enter");
  assert.equal(await card.getAttribute("data-id"), String(ids[99]));
  console.log("Rapid edits, paste, updated commands, both directions ×447 and active row after resize OK");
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
    for (const [width, height] of [[320, 568], [360, 800], [390, 844], [412, 915], [568, 320], [1280, 850], [1366, 768]]) {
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
      await page.waitForSelector("[data-ready=true]");
      assert.equal(await page.locator("#region").count(), 0);
      assert.equal(new Set(warehouses.map(w => w.region)).size, 14);
      await checkInteraction(page, warehouses, touch);
      console.log(width + "×" + height, "selection, keyboard, scrolling, reload and popup OK");
      if (width === 390) await checkNavigation(page, warehouses);
      if (width === 1366) await checkCatalog(page, warehouses);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser?.close();
    rmSync(build, { recursive: true, force: true });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
