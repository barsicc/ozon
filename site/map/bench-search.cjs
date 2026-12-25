// Usage: node bench-search.cjs BASE_BUILD CANDIDATE_BUILD RESULTS.json
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const { join, resolve } = require("node:path");
const { chromium } = require("playwright");

const [, , base, candidate, file] = process.argv;
const roots = { base, candidate };
const queries = ["м", "Москва", "Нежинская", "ыыыыы"];
const viewport = { width: 390, height: 844 };
const percentile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];

// Use the accepted matcher as the reference, independently of the timed UI.
async function reference() {
  const bytes = fs.readFileSync(join(base, "warehouses.json"));
  assert.deepEqual(fs.readFileSync(join(candidate, "warehouses.json")), bytes);
  for (const root of Object.values(roots)) {
    assert.equal(JSON.parse(fs.readFileSync(join(root, "config.json"))).yandexMapsKey, "");
  }
  const catalog = JSON.parse(bytes);
  const matchers = await Promise.all(Object.values(roots).map(async (root) =>
    (await import(resolve(root, "search.js"))).createSearch(catalog)));
  const cases = [...queries, "Краснодар", "Москва с", "хим", "Ленинградское 5", "1", "6 к 9",
    ...catalog.flatMap(({ name, address }) => [name, address])];
  for (const q of cases) assert.deepEqual(matchers[1](q, ""), matchers[0](q, ""), q);
  console.log("Equal matches, flags, order and autoSelect:", cases.length);
  return queries.map((q) => ({ q, ids: matchers[0](q, "").matches.map((m) => m.warehouse.id) }));
}

async function sample({ q, ids, sweep }) {
  const input = document.getElementById("search");
  const list = document.getElementById("search-results");
  const message = document.getElementById("announcement");
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  const launcher = document.getElementById("open-search");
  if (launcher && document.getElementById("chooser").hidden) launcher.click();
  input.focus();
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await frame();
  await frame();
  if (input.value || (launcher ? list.hidden || list.querySelector("button")?.ariaSetSize !== "475" : !list.hidden)) {
    throw Error("Dirty start");
  }
  const tasks = [];
  const observer = new PerformanceObserver((batch) => tasks.push(...batch.getEntries()));
  observer.observe({ type: "longtask" });
  function ready() {
    if (input.value !== q || list.hidden || list.scrollTop || input.ariaExpanded !== "true") return false;
    if (!ids.length) return message.textContent === "Склады не найдены"
      && list.querySelector(".search-empty")?.textContent === message.textContent
      && !list.querySelector("button") && list.clientHeight > 0;
    if (message.textContent !== "Найдено складов: " + ids.length) return false;
    const rect = list.getBoundingClientRect();
    let bottom = rect.top;
    for (let i = 0; i < ids.length && (i < 5 || bottom < rect.bottom - 5); i++) {
      const row = list.children[i]?.querySelector("button");
      if (!row || +row.dataset.id !== ids[i] || !row.textContent || !row.clientHeight) return false;
      const box = row.getBoundingClientRect();
      if (box.top > bottom + 6 || (i === 0 && box.top >= innerHeight)) return false;
      bottom = box.bottom;
    }
    return true;
  }
  let start;
  input.addEventListener("input", () => { start = performance.now(); }, { once: true, capture: true });
  input.value = q;
  input.dispatchEvent(new InputEvent("input", { data: q, inputType: "insertText", bubbles: true }));
  const handled = performance.now();
  while (!ready()) {
    if (performance.now() - start > 3000) throw Error("Stale or incomplete results for " + q);
    await frame();
  }
  await frame();
  await frame();
  const end = performance.now();
  if (!ready()) throw Error("Rows changed before second frame");
  const dom = list.querySelectorAll("button").length;
  const domRows = list.childElementCount;
  const first = [...list.querySelectorAll("button")].slice(0, 5).map((b) => +b.dataset.id);
  const scroll = [], frames = [];
  let sweepMs;
  if (ids.length > 16) {
    // First scroll immediately after measurement, then cross every boundary on a full sweep.
    const sweepStart = performance.now();
    for (let offset = 0; offset < ids.length; offset += 16) {
      const target = Math.min(offset + 15, ids.length - 1);
      const row = list.children[target];
      if (!row) throw Error("Inaccessible row " + target);
      const before = performance.now();
      row.scrollIntoView({ block: "end" });
      await frame();
      const middle = performance.now();
      await frame();
      frames.push(middle - before, performance.now() - middle);
      const elapsed = performance.now() - before;
      const rect = list.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      if (box.bottom > rect.bottom + 1 || box.bottom < rect.top || +row.firstChild.dataset.id !== ids[target]) {
        throw Error("Scroll gap at " + target);
      }
      scroll.push(elapsed);
      if (!sweep) break;
    }
    if (sweep) {
      sweepMs = performance.now() - sweepStart;
      const buttons = [...list.querySelectorAll("button")];
      if (buttons.length !== ids.length || buttons.some((b, i) => +b.dataset.id !== ids[i])) throw Error("ID mismatch");
      if (+buttons.at(-1).dataset.id !== ids.at(-1)) throw Error("Missing tail");
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
  tasks.push(...observer.takeRecords());
  observer.disconnect();
  return { q, n: ids.length, first, dom, domRows, handler: handled - start, ms: end - start, scroll, frames, sweep, sweepMs,
    long: tasks.filter((t) => t.startTime < end && t.startTime + t.duration > start).map((t) => t.duration),
    scrollLong: tasks.filter((t) => t.startTime >= end).map((t) => t.duration) };
}

async function run() {
  const expected = await reference();
  const types = { html: "text/html", css: "text/css", js: "text/javascript", json: "application/json" };
  const server = http.createServer((req, res) => {
    const path = req.url.match(/^\/(base|candidate)\/(app.js|search.js|styles.css|config.json|warehouses.json)?$/);
    if (!path) return res.writeHead(404).end();
    const name = path[2] || "index.html";
    res.writeHead(200, { "Content-Type": types[name.split(".").pop()], "Cache-Control": "no-store" });
    res.end(fs.readFileSync(join(roots[path[1]], name)));
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/";
    const page = await browser.newPage({ viewport, hasTouch: true, isMobile: true });
    const data = { browser: browser.version(), node: process.version, playwright: require("playwright/package.json").version,
      viewport, touch: true, cache: false, warmup: "first cycle of each block", rows: [], summary: [] };
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await page.route("**/*", (r) => r.request().url().startsWith(url) ? r.continue() : r.abort());
    for (const cpu of [1, 4]) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
      for (let block = 0; block < 4; block++) {
        for (const version of ["base", "candidate"]) {
          await page.goto(url + version + "/");
          await page.waitForFunction(() => document.getElementById("catalog-status").hidden
            && document.getElementById("map-status").textContent.includes("склад"));
          for (let cycle = 0; cycle <= 5; cycle++) {
            for (const item of expected) {
              const row = await page.evaluate(sample, { ...item, sweep: cycle === 1 });
              data.rows.push({ version, cpu, block, cycle, ...row });
            }
          }
          fs.writeFileSync(file, JSON.stringify(data, null, 2));
          console.log(cpu, block, version, "OK");
        }
      }
    }
    for (const cpu of [1, 4]) for (const q of queries) for (const version of Object.keys(roots)) {
      const rows = data.rows.filter((r) => r.cpu === cpu && r.q === q && r.version === version && r.cycle);
      assert.equal(rows.length, 20);
      const times = rows.map((r) => r.ms);
      const scroll = rows.flatMap((r) => r.scroll);
      data.summary.push({ cpu, q, version, n: rows[0].n, dom: rows[0].dom,
        p50: percentile(times, .5), p95: percentile(times, .95), max: Math.max(...times),
        long: rows.flatMap((r) => r.long).length, scrollP95: percentile(scroll, .95),
        sweepDurationP95: percentile(rows.map(r => r.sweepMs).filter(Number.isFinite), .95),
        frameP95: percentile(rows.flatMap(r => r.frames), .95),
        sweepP95: percentile(rows.filter(r => r.sweep).flatMap(r => r.scroll), .95),
        scrollMax: scroll.length ? Math.max(...scroll) : null, scrollLong: rows.flatMap((r) => r.scrollLong).length });
    }
    console.table(data.summary);
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } finally {
    server.close();
    await browser.close();
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
