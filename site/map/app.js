import { createSearch } from "./search.js";

const byId = (id) => document.getElementById(id);
const mapElement = byId("map");
const search = byId("search");
const results = byId("search-results");
const card = byId("warehouse-card");
const mapStatus = byId("map-status");
const announcement = byId("announcement");
const geolocate = byId("geolocate");
const zoomIn = byId("zoom-in");
const zoomOut = byId("zoom-out");

const overview = { center: [56, 49], zoom: 4 };
const batchSize = 16;

const app = byId("app");
const scene = byId("scene");
const dock = byId("dock");
const chooser = byId("chooser");
const catalogStatus = byId("catalog-status");
const retry = byId("retry-catalog");
const actions = byId("actions");
const desktop = matchMedia("(min-width: 800px) and (min-height: 580px)");
const storageKey = "ozon-map-tab-v2";
const legacyKey = "ozon-map-tab-v1";
let warehouses = [];
let findWarehouses;
let map, clusterer, pinLayout, selectedMarker;
let selected, historyList, snapshot;
let matches = [], firstRow = 0, activeIndex = -1, activeScroll, autoSelect;
let interaction = 0, copyReset, copyVersion = 0;
let previousView, privateView = false, followSelection = false;
const choosing = () => !chooser.hidden;

function currentView() {
  return map ? { center: map.getCenter(), zoom: map.getZoom() } : previousView;
}

function restoreTab() {
  if (!document.wasDiscarded && !["reload", "back_forward"].includes(performance.getEntriesByType("navigation")[0]?.type)) return;
  try {
    const current = sessionStorage.getItem(storageKey);
    const state = JSON.parse(current ?? sessionStorage.getItem(legacyKey));
    if (!state) return;
    const target = warehouses.find(w => w.id === state.selected?.id && w.address === state.selected.address);
    // The v1 camera may contain private GPS coordinates; restore only a verified selection.
    if (current && validView(state.view) && (target || !state.selected)) previousView = state.view;
    if (target) {
      if (choosing()) {
        snapshot = { selected: target, view: previousView };
        selected = target;
      } else selectWarehouse(target, undefined, false);
    }
  } catch {
    // Blocked storage or malformed legacy data must not prevent catalog use.
  }
}

function saveTabState() {
  if (!findWarehouses) return;
  const view = choosing() ? snapshot.view : currentView();
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({
      view: privateView ? undefined : view,
      selected: selected && { id: selected.id, address: selected.address },
    }));
    sessionStorage.removeItem(legacyKey);
  } catch {
    // The open tab still retains its in-memory state when storage is disabled.
  }
}

function validView(view) {
  return Array.isArray(view?.center) && view.center.length === 2 && view.center.every(Number.isFinite)
    && Math.abs(view.center[0]) <= 90 && Math.abs(view.center[1]) <= 180
    && Number.isFinite(view.zoom) && view.zoom >= 0 && view.zoom <= 23;
}

function say(message) {
  announcement.textContent = message;
}

function setMapStatus(message) {
  mapStatus.textContent = message;
  mapStatus.hidden = !message;
}

async function readJson(path) {
  const controller = new AbortController();
  let timeout;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new Error("Время ожидания истекло"));
    }, 10000);
  });
  const request = fetch(path, { signal: controller.signal }).then((response) => {
    if (!response.ok) throw new Error("Не удалось загрузить " + path);
    return response.json();
  });
  try {
    // Only the winner can reach the caller, even if a late body ignores abort.
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

function revokeCommands() {
  ++copyVersion;
  clearTimeout(copyReset);
  const link = byId("route");
  if (link) {
    link.removeAttribute("href");
    byId("copy-address").disabled = true;
  }
  actions.replaceChildren();
  card.hidden = true;
  delete card.dataset.id;
  byId("copy-error").hidden = true;
  byId("return-pin").hidden = true;
}

function layout() {
  const wide = desktop.matches;
  const idle = !choosing() && !selected;
  dock.hidden = choosing() || (!wide && !idle);
  scene.hidden = choosing() && !wide;
  scene.inert = choosing();
  const gpsParent = !wide && idle ? dock : document.querySelector(".map-tools");
  if (geolocate.parentNode !== gpsParent) gpsParent.append(geolocate);
  app.dataset.mode = choosing() ? "search" : selected ? "card" : "overview";
  if (wide) app.style.setProperty("--dock-space", dock.offsetHeight + 42 + "px");
  updateMapMargin();
}

function beginSearch(list) {
  if (choosing()) return;
  ++interaction;
  snapshot = { selected, historyList, view: currentView(), followSelection };
  revokeCommands();
  chooser.hidden = false;
  chooser.insertBefore(catalogStatus, results);
  layout();
  updateSelectedMarker();
  search.value = list?.query ?? "";
  if (list && list.index != null) {
    showResults(list);
    const option = optionAt(list.index);
    const offset = Math.max(0, Math.min(list.offset, results.clientHeight - Math.min(option.offsetHeight, results.clientHeight)));
    results.scrollTop += option.getBoundingClientRect().top - results.getBoundingClientRect().top - offset;
    results.focus({ preventScroll: true });
    activate(list.index, results);
  } else {
    if (list) showResults(list);
    else renderResults();
    (list?.group ? results : search).focus({ preventScroll: true });
  }
}

function cancelSearch() {
  const prior = snapshot;
  if (prior.selected) selectWarehouse(prior.selected, prior.historyList, false);
  else closeCard();
  followSelection = prior.followSelection;
  byId("return-pin").hidden = !(map && selected?.position && !followSelection);
  if (map && prior.view) map.setCenter(prior.view.center, prior.view.zoom, { duration: 0 });
  saveTabState();
}

function endSearch() {
  clearActive();
  chooser.hidden = results.hidden = true;
  search.setAttribute("aria-expanded", "false");
  if (catalogStatus.parentNode === chooser) app.append(catalogStatus);
  snapshot = undefined;
  say("");
}

function renderResults() {
  byId("clear").hidden = !search.value;
  if (!findWarehouses) return;
  showResults(findWarehouses(search.value, ""));
}

function clearActive() {
  if (activeIndex < 0) return;
  activeResize.disconnect();
  optionAt(activeIndex).setAttribute("aria-selected", "false");
  activeIndex = -1;
  search.removeAttribute("aria-activedescendant");
  results.removeAttribute("aria-activedescendant");
}

function showResults(list) {
  clearActive();
  ({ matches, autoSelect } = list);
  const group = Boolean(list.group);
  byId("field").hidden = group;
  byId("scope").hidden = group;
  byId("clear").hidden = !search.value;
  byId("count").textContent = group ? "Здесь два склада" : "Найдено " + matches.length;
  firstRow = Math.min(Math.max(0, (list.index ?? 0) - 7), Math.max(0, matches.length - batchSize));
  const fragment = rows(firstRow, Math.min(firstRow + batchSize, matches.length));
  if (!matches.length) {
    const row = document.createElement("li");
    row.className = "search-empty";
    row.setAttribute("role", "option");
    row.setAttribute("aria-disabled", "true");
    row.textContent = "Склады не найдены";
    fragment.append(row);
  }
  results.replaceChildren(fragment);
  results.hidden = false;
  results.scrollTop = 0;
  search.setAttribute("aria-expanded", "true");
  say(matches.length ? "Найдено складов: " + matches.length : "Склады не найдены");
}

// Keep a contiguous slice. Native layout handles wrapping and font/width
// changes. There are no estimated heights or pending jobs for old queries.
function optionAt(index) {
  return results.children[index - firstRow]?.firstElementChild;
}

function rows(start, end) {
  const fragment = document.createDocumentFragment();
  for (let index = start; index < end; index++) {
    const { warehouse, partial } = matches[index];
    const row = document.createElement("li");
    const button = document.createElement("button");
    const name = document.createElement("strong");
    const address = document.createElement("span");
    row.setAttribute("role", "presentation");
    button.type = "button";
    button.id = "warehouse-option-" + warehouse.id;
    button.setAttribute("role", "option");
    button.tabIndex = -1;
    button.setAttribute("aria-selected", "false");
    button.setAttribute("aria-posinset", index + 1);
    button.setAttribute("aria-setsize", matches.length);
    button.dataset.id = warehouse.id;
    name.textContent = warehouse.name;
    address.textContent = warehouse.address;
    button.append(name, address);
    if (partial) {
      const note = document.createElement("small");
      note.textContent = "Проверьте номер — совпадение неполное";
      button.append(note);
    }
    row.append(button);
    fragment.append(row);
  }
  return fragment;
}

function routeUrl(warehouse) {
  const url = new URL("https://yandex.ru/maps/");
  url.searchParams.set("rtext", "~" + (warehouse.position?.join(",") ?? warehouse.address));
  url.searchParams.set("rtt", "auto");
  return url.href;
}

function selectWarehouse(warehouse, list, center = true) {
  ++interaction;
  endSearch();
  revokeCommands();
  selected = warehouse;
  historyList = list;
  card.dataset.id = warehouse.id;
  const name = byId("warehouse-name");
  name.textContent = warehouse.name;
  byId("warehouse-address").textContent = warehouse.address;
  byId("warehouse-note").hidden = Boolean(warehouse.position);
  byId("back-list").lastElementChild.textContent = list ? "К списку" : "Найти склад";
  byId("pager").hidden = !list;
  if (list) {
    byId("ordinal").textContent = (list.index + 1) + " из " + list.matches.length;
    for (const [id, title, delta] of [["previous", "Предыдущий склад", -1], ["next", "Следующий склад", 1]]) {
      const neighbor = list.matches[list.index + delta]?.warehouse;
      byId(id).disabled = !neighbor;
      byId(id).setAttribute("aria-label", title + (neighbor ? ", " + neighbor.name : ""));
    }
  }
  updateSelectedMarker();
  actions.append(byId("commands").content.cloneNode(true));
  byId("route").href = routeUrl(warehouse);
  byId("copy-address").addEventListener("click", copyCurrent);
  card.hidden = false;
  byId("details").scrollTop = 0;
  followSelection = Boolean(warehouse.position && (center || !previousView));
  if (followSelection) {
    if (!map) privateView = false;
    previousView = { center: warehouse.position, zoom: Math.max(map?.getZoom() ?? 0, 16) };
  }
  layout();
  name.focus({ preventScroll: true });
  say([warehouse.name, warehouse.address, list && byId("ordinal").textContent].filter(Boolean).join(". "));
  saveTabState();
}

function neighbor(delta) {
  if (card.hidden || !historyList) return;
  const index = historyList.index + delta;
  const item = historyList.matches[index];
  if (item) selectWarehouse(item.warehouse, { ...historyList, index });
}

function closeCard() {
  ++interaction;
  endSearch();
  selected = historyList = undefined;
  followSelection = false;
  revokeCommands();
  updateSelectedMarker();
  layout();
  byId("open-search").focus({ preventScroll: true });
  saveTabState();
}

async function copyCurrent(event) {
  const button = event.currentTarget;
  if (button !== byId("copy-address") || card.hidden || !selected) return;
  const version = ++copyVersion;
  clearTimeout(copyReset);
  const label = button.querySelector("span");
  label.textContent = "Копировать";
  const success = await copyAddress(selected.address, version);
  if (version !== copyVersion) return;
  byId("copy-error").hidden = success;
  label.textContent = success ? "Скопировано" : "Повторить";
  say(success ? "Адрес скопирован" : byId("copy-error").textContent);
  if (!success) {
    const range = document.createRange();
    range.selectNodeContents(byId("warehouse-address"));
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    byId("details").scrollTop = 0;
  } else {
    copyReset = setTimeout(() => { label.textContent = "Копировать"; }, 2500);
  }
}

async function copyAddress(address, version) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(address);
      return true;
    } catch {
      // The legacy path can still work when clipboard permission is unavailable.
    }
  }

  if (version !== copyVersion) return false;
  const field = document.createElement("textarea");
  field.value = address;
  field.readOnly = true;
  field.className = "visually-hidden";
  document.body.append(field);
  field.select();
  field.setSelectionRange(0, address.length);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    byId("copy-address").focus({ preventScroll: true });
  }
}

function geolocateMap() {
  const request = ++interaction;
  function unavailable() {
    if (request === interaction) setMapStatus("Позиция недоступна. Проверьте разрешение.");
  }
  if (!map || choosing()) return;
  if (!navigator.geolocation) return unavailable();
  navigator.geolocation.getCurrentPosition(({ coords }) => {
    if (request !== interaction) return;
    privateView = true;
    followSelection = false;
    if (selected?.position) byId("return-pin").hidden = false;
    setMapStatus("");
    map.setCenter([coords.latitude, coords.longitude], 14, { useMapMargin: true, duration: 0 });
    saveTabState();
  }, unavailable, { timeout: 10000, maximumAge: 0 });
}

// The SDK owns its whole container. The mobile panel and attribution links
// sit outside it. Only floating controls and desktop panels consume margins.
function updateMapMargin() {
  if (!map || !mapElement.clientHeight) return;
  map.container?.fitToViewport();
  const bounds = mapElement.getBoundingClientRect();
  const tools = document.querySelector(".map-tools");
  let bottom = 44;
  for (const el of mapElement.querySelectorAll('[class*="copyright"],[class*="gotoymaps"],[class*="gototech"]')) {
    const box = el.getBoundingClientRect();
    if (box.height && box.top > bounds.top + bounds.height / 2) bottom = Math.max(bottom, bounds.bottom - box.top + 8);
  }
  const reserve = Math.ceil(scene.offsetHeight - bounds.height + bottom);
  scene.style.setProperty("--reserve", reserve + "px");
  app.style.setProperty("--desk-bottom", reserve + 10 + "px");
  const left = desktop.matches ? (choosing() ? chooser : dock).getBoundingClientRect().right - bounds.left + 16 : 16;
  const right = bounds.right - tools.getBoundingClientRect().left + 16;
  map.margin.setDefaultMargin([16, Math.round(right), Math.ceil(bottom), Math.round(left)]);
  if (followSelection && !choosing()) centerSelection();
}

function centerSelection() {
  if (!selected?.position || !map) return;
  followSelection = true;
  privateView = false;
  byId("return-pin").hidden = true;
  map.setCenter(selected.position, Math.max(map.getZoom(), 16), { useMapMargin: true, duration: 0 });
}

function manualMove() {
  ++interaction;
  followSelection = false;
  if (selected?.position && !choosing()) byId("return-pin").hidden = false;
}

function createPlacemark(warehouse, active = false, group = [warehouse]) {
  const marker = new ymaps.Placemark(warehouse.position, {
    warehouseId: warehouse.id,
    pinClass: active ? "warehouse-pin is-selected" : "warehouse-pin",
    count: group.length > 1 ? group.length : "",
    hintContent: warehouse.name,
  }, {
    iconLayout: pinLayout,
    iconShape: { type: "Circle", coordinates: [0, 0], radius: 16 },
    openBalloonOnClick: false,
  });
  marker.events.add("click", (event) => {
    if (choosing() || (active && selectedMarker !== marker)) return;
    if (active) {
      byId("warehouse-name").focus({ preventScroll: true });
      return;
    }
    ++interaction;
    if (group.length > 1) {
      event.stopPropagation();
      beginSearch({ query: "", group: true, matches: group.map((warehouse) => ({ warehouse })) });
      return;
    }
    selectWarehouse(warehouse);
  });
  return marker;
}

function clearSelectedMarker() {
  if (!selectedMarker) return;
  map.geoObjects.remove(selectedMarker);
  selectedMarker = undefined;
}

function renderMarkers() {
  if (!map) return;
  clearSelectedMarker();
  clusterer.removeAll();
  const locations = new Map();
  for (const warehouse of warehouses) {
    if (!warehouse.position) continue;
    const key = warehouse.position.join(",");
    if (!locations.has(key)) locations.set(key, []);
    locations.get(key).push(warehouse);
  }
  clusterer.add([...locations.values()].map((group) => createPlacemark(group[0], false, group)));
  updateSelectedMarker();
}

function updateSelectedMarker() {
  if (!map) return;
  clearSelectedMarker();
  if (selected?.position && !choosing()) {
    selectedMarker = createPlacemark(selected, true);
    selectedMarker.options.set("zIndex", 1000);
    map.geoObjects.add(selectedMarker);
  }
}

function loadYandexMaps(apiKey) {
  return new Promise((resolve, reject) => {
    const url = new URL("https://api-maps.yandex.ru/2.1/");
    url.searchParams.set("apikey", apiKey);
    url.searchParams.set("lang", "ru_RU");
    url.searchParams.set("coordorder", "latlong");
    const script = document.createElement("script");
    script.src = url.href;
    script.referrerPolicy = "origin";
    const timeout = setTimeout(fail, 15000);
    function fail() {
      clearTimeout(timeout);
      script.remove();
      reject(new Error("Не удалось загрузить API Яндекс Карт 2.1"));
    }
    script.onerror = fail;
    script.onload = () => {
      if (!window.ymaps?.ready) {
        fail();
        return;
      }
      window.ymaps.ready(() => {
        clearTimeout(timeout);
        resolve();
      }, fail);
    };
    document.head.append(script);
  });
}

async function initMap() {
  const config = await readJson("./config.json");
  if (!config.yandexMapsKey) throw new Error("Карта недоступна");
  await loadYandexMaps(config.yandexMapsKey);
  const behavior = ["drag", "dblClickZoom", "multiTouch", "scrollZoom"];
  map = new ymaps.Map(mapElement, { ...(previousView ?? overview), controls: [], behaviors: behavior });
  pinLayout = ymaps.templateLayoutFactory.createClass(
    '<span class="{{ properties.pinClass }}" data-warehouse-id="{{ properties.warehouseId }}">{{ properties.count }}</span>'
  );
  clusterer = new ymaps.Clusterer({ clusterOpenBalloonOnClick: false, maxZoom: 17 });
  map.geoObjects.add(clusterer);

  map.events.add("boundschange", saveTabState);
  byId("coordinate-credit").hidden = !warehouses.some(w => w.position);
  byId("geoapify-credit").hidden = !warehouses.some(w => w.geocoder === "Geoapify");
  setMapStatus("");
  if (selected?.position && !followSelection && !choosing()) byId("return-pin").hidden = false;
  renderMarkers();
  for (const button of [zoomIn, zoomOut, geolocate]) button.disabled = false;
  const observer = new ResizeObserver(updateMapMargin);
  for (const element of [mapElement, dock, card, scene.querySelector("footer")]) observer.observe(element);
  layout();
  saveTabState();
}

function viewport() {
  const vv = window.visualViewport;
  if (vv && vv.scale === 1) {
    app.style.setProperty("--height", vv.height + "px");
    app.style.setProperty("--top", vv.offsetTop + "px");
  }
  layout();
  if (activeIndex >= 0) revealActive();
}
window.visualViewport?.addEventListener("resize", viewport);
window.visualViewport?.addEventListener("scroll", viewport);
window.addEventListener("resize", viewport);
viewport();

byId("open-search").addEventListener("click", () => beginSearch());
byId("back-list").addEventListener("click", () => beginSearch(historyList));
byId("previous").addEventListener("click", () => neighbor(-1));
byId("next").addEventListener("click", () => neighbor(1));
byId("return-pin").addEventListener("click", () => {
  ++interaction;
  centerSelection();
});
byId("close-card").addEventListener("click", closeCard);
byId("cancel").addEventListener("click", cancelSearch);
byId("clear").addEventListener("click", () => {
  search.value = "";
  renderResults();
  search.focus({ preventScroll: true });
});
search.addEventListener("input", () => {
  if (choosing() && !byId("field").hidden) renderResults();
});

function optionVisible(option) {
  const box = option.getBoundingClientRect();
  const list = results.getBoundingClientRect();
  return box.top >= list.top && box.top < Math.min(list.bottom, window.innerHeight) && box.width > 0;
}

function extendList(direction) {
  if (direction > 0) {
    const end = firstRow + results.childElementCount;
    if (end < matches.length) results.append(rows(end, Math.min(end + batchSize, matches.length)));
  } else if (firstRow) {
    // When entering from the end with ArrowUp, anchor the existing rows
    // while adding their predecessors, regardless of native scroll anchoring.
    const top = results.scrollTop;
    const height = results.scrollHeight;
    const start = Math.max(0, firstRow - batchSize);
    results.prepend(rows(start, firstRow));
    firstRow = start;
    results.scrollTop = top + results.scrollHeight - height;
  }
}

let activeWidth, activeHeight;
function revealActive() {
  const box = optionAt(activeIndex).getBoundingClientRect();
  const view = results.getBoundingClientRect();
  // Scroll only the list. A fractional line height can otherwise leave the
  // first half-pixel above the viewport, making Enter reject a visible row.
  if (box.top < view.top || box.height > view.height) {
    results.scrollTop += Math.floor(box.top - view.top);
  } else if (box.bottom > view.bottom) {
    results.scrollTop += Math.ceil(box.bottom - view.bottom);
  }
  activeScroll = results.scrollTop;
  activeWidth = results.clientWidth;
  activeHeight = results.clientHeight;
}

const activeResize = new ResizeObserver(() => {
  if (activeIndex >= 0 && results.scrollTop === activeScroll) revealActive();
});

function moveActive(direction, owner) {
  if (!matches.length) return;
  const initial = activeIndex < 0;
  const index = initial ? (direction > 0 ? 0 : matches.length - 1)
    : Math.max(0, Math.min(matches.length - 1, activeIndex + direction));
  clearActive();
  if (!optionAt(index)) {
    if (initial) {
      firstRow = direction > 0 ? 0 : Math.max(0, matches.length - batchSize);
      results.replaceChildren(rows(firstRow, Math.min(firstRow + batchSize, matches.length)));
    } else {
      extendList(direction);
    }
  }
  activate(index, owner);
}

function activate(index, owner) {
  activeIndex = index;
  const activeOption = optionAt(index);
  activeOption.setAttribute("aria-selected", "true");
  owner.setAttribute("aria-activedescendant", activeOption.id);
  revealActive();
  activeResize.observe(results);
  activeResize.observe(activeOption);
}

function searchKey(event) {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (results.hidden) return;
    event.preventDefault();
    moveActive(event.key === "ArrowDown" ? 1 : -1, event.currentTarget);
  } else if (event.key === "Enter" && !results.hidden) {
    event.preventDefault();
    const option = activeIndex >= 0 ? optionAt(activeIndex) : autoSelect && optionAt(0);
    if (option && results.scrollTop === (activeIndex >= 0 ? activeScroll : 0) && optionVisible(option)) {
      option.click();
    }
  }
}

search.addEventListener("keydown", searchKey);
results.addEventListener("keydown", searchKey);
results.addEventListener("scroll", () => {
  if (results.hidden || !matches.length) return;
  if (activeIndex >= 0 && results.scrollTop !== activeScroll) {
    // A rotation can clamp scrollTop before the viewport resize event.
    if (activeWidth !== results.clientWidth || activeHeight !== results.clientHeight) revealActive();
    else clearActive();
  }
  const threshold = Math.min(2 * results.clientHeight, (results.scrollHeight - results.clientHeight) / 2);
  if (results.scrollTop < threshold && firstRow) {
    extendList(-1);
    if (activeIndex >= 0) revealActive();
  } else if (results.scrollHeight - results.scrollTop - results.clientHeight < threshold) {
    extendList(1);
  }
});

document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (choosing() || selected) {
    event.preventDefault();
    if (choosing()) cancelSearch();
    else closeCard();
  }
});
chooser.addEventListener("focusin", event => {
  if (activeIndex >= 0 && !event.target.hasAttribute("aria-activedescendant")) clearActive();
});
results.addEventListener("click", event => {
  const button = event.target.closest("button[data-id]");
  if (!button || results.hidden || !results.contains(button)) return;
  const index = Number(button.getAttribute("aria-posinset")) - 1;
  const warehouse = matches[index]?.warehouse;
  if (warehouse?.id !== Number(button.dataset.id)) return;
  const offset = button.getBoundingClientRect().top - results.getBoundingClientRect().top;
  selectWarehouse(warehouse, { matches, autoSelect, query: search.value, group: byId("field").hidden, index, offset });
});

mapElement.addEventListener("pointerdown", manualMove, { passive: true });
mapElement.addEventListener("wheel", manualMove, { passive: true });
geolocate.addEventListener("click", geolocateMap);

for (const [button, direction] of [[zoomIn, 1], [zoomOut, -1]]) {
  button.addEventListener("click", () => {
    manualMove();
    map.setZoom(Math.max(0, Math.min(23, map.getZoom() + direction)), {
      checkZoomRange: true,
      useMapMargin: true,
    });
  });
}
window.addEventListener("pagehide", saveTabState);

async function initCatalog() {
  if (retry.disabled || findWarehouses) return;
  if (choosing() && document.activeElement === retry) search.focus({ preventScroll: true });
  retry.disabled = true;
  retry.hidden = true;
  byId("catalog-message").textContent = "Загружаем склады…";
  try {
    const data = await readJson("./warehouses.json");
    if (!Array.isArray(data) || !data.length || data.some((item, index) =>
      item?.id !== index + 1 || ![item.name, item.address, item.region].every((v) => typeof v === "string" && v.trim()))) {
      throw new Error("Некорректный каталог");
    }

    findWarehouses = createSearch(data);
    warehouses = data;
  } catch {
    byId("catalog-message").textContent = "Не удалось загрузить список складов.";
    retry.disabled = false;
    retry.hidden = false;
    return;
  }
  catalogStatus.hidden = true;

  restoreTab();
  saveTabState();
  if (choosing()) renderResults();
  app.dataset.ready = "true";
  setMapStatus("Загружаем карту…");
  initMap().catch(() => {
    map = undefined;
    setMapStatus("Карта недоступна. Найдите склад по названию или адресу.");
  });
}

retry.addEventListener("click", initCatalog);
initCatalog();
