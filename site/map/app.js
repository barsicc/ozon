import { createSearch } from "./search.js";

const byId = (id) => document.getElementById(id);
const mapElement = byId("map");
const search = byId("search");
const region = byId("region");
const results = byId("search-results");
const card = byId("warehouse-card");
const copy = byId("copy-address");
const route = byId("route");
const mapStatus = byId("map-status");
const announcement = byId("announcement");
const geolocate = byId("geolocate");
const zoomIn = byId("zoom-in");
const zoomOut = byId("zoom-out");

const overview = { center: [56, 49], zoom: 4 };
const batchSize = 16;
const storageKey = "ozon-map-tab-v1";

let warehouses = [];
let warehouseById = new Map();
let selected;
let findWarehouses;
let resultsKey;
let matches = [];
let firstRow = 0;
let activeIndex = -1;
let pendingSearch = Boolean(search.value);
let activeScroll;
let autoSelect;
let cardVersion = 0;
let map;
let clusterer;
let pinLayout;
let selectedMarker;
let interaction = 0;
let copyReset;

function readTabState() {
  // A fresh tab can inherit sessionStorage when opened from another tab.
  if (!document.wasDiscarded && !["reload", "back_forward"].includes(performance.getEntriesByType("navigation")[0]?.type)) {
    return {};
  }
  try {
    return JSON.parse(sessionStorage.getItem(storageKey)) ?? {};
  } catch {
    return {};
  }
}

const saved = readTabState();
let previousView = validView(saved.view) ? saved.view : undefined;

function validView(view) {
  return view?.center?.length === 2 && view.center.every(Number.isFinite)
    && Math.abs(view.center[0]) <= 90 && Math.abs(view.center[1]) <= 180
    && Number.isFinite(view.zoom) && view.zoom >= 0 && view.zoom <= 23;
}

function saveTabState() {
  if (map) previousView = { center: map.getCenter(), zoom: map.getZoom() };
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({
      view: previousView,
      region: region.value,
      selected: selected && { id: selected.id, address: selected.address },
    }));
  } catch {
    // The open tab still retains its in-memory state when storage is disabled.
  }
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

// Only a visible, committed selection may provide commands. While choosing,
// keep the previous record for cancellation, but revoke its actionable URL.
function syncCard() {
  cardVersion++;
  const visible = selected && results.hidden;
  card.hidden = !visible;
  copy.disabled = !visible;
  clearTimeout(copyReset);
  copy.textContent = "Скопировать адрес";
  if (visible) route.href = routeUrl(selected);
  else route.removeAttribute("href");
}

function clearActive() {
  if (activeIndex < 0) return;
  activeResize.disconnect();
  optionAt(activeIndex).setAttribute("aria-selected", "false");
  activeIndex = -1;
  search.removeAttribute("aria-activedescendant");
  results.removeAttribute("aria-activedescendant");
}

function hideResults() {
  pendingSearch = false;
  clearActive();
  results.hidden = true;
  search.setAttribute("aria-expanded", "false");
  syncCard();
  say("");
}

function renderResults() {
  if (!findWarehouses) {
    pendingSearch = Boolean(search.value);
    return;
  }
  const query = search.value;
  if (!/[\p{L}\p{N}]/u.test(query) && !region.value) {
    resultsKey = undefined;
    hideResults();
    return;
  }
  const key = JSON.stringify([query, region.value]);
  if (key === resultsKey) {
    if (results.hidden) openResults();
    return;
  }
  showResults(findWarehouses(query, region.value), key);
}

function openResults() {
  results.hidden = false;
  search.setAttribute("aria-expanded", "true");
  syncCard();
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

function showResults(response, key) {
  clearActive();
  resultsKey = key;
  ({ matches, autoSelect } = response);
  firstRow = 0;
  results.tabIndex = key && document.activeElement !== region ? -1 : 0;
  const fragment = rows(0, Math.min(matches.length, batchSize));
  if (!matches.length) {
    const row = document.createElement("li");
    row.className = "search-empty";
    row.setAttribute("role", "option");
    row.setAttribute("aria-disabled", "true");
    row.textContent = "Склады не найдены";
    fragment.append(row);
  }
  results.replaceChildren(fragment);
  openResults();
  results.scrollTop = 0;
}

function routeUrl(warehouse) {
  const url = new URL("https://yandex.ru/maps/");
  url.searchParams.set("rtext", "~" + (warehouse.position?.join(",") ?? warehouse.address));
  url.searchParams.set("rtt", "auto");
  return url.href;
}

function selectWarehouse(warehouse, { center = false, focus = false } = {}) {
  selected = warehouse;
  card.dataset.id = warehouse.id;
  const name = byId("warehouse-name");
  name.textContent = warehouse.name;
  byId("warehouse-address").textContent = warehouse.address;
  const note = byId("warehouse-note");
  note.textContent = warehouse.position ? "" : "Метка появится после проверки координат.";
  note.hidden = Boolean(warehouse.position);
  hideResults();
  card.scrollTop = 0;
  updateSelectedMarker();
  if (center && map && warehouse.position) {
    updateMapMargin();
    map.setCenter(warehouse.position, Math.max(map.getZoom(), 16), { useMapMargin: true });
  }
  if (focus) name.focus({ preventScroll: true });
  saveTabState();
}

function closeCard() {
  if (!selected) return;
  selected = undefined;
  delete card.dataset.id;
  syncCard();
  updateSelectedMarker();
  saveTabState();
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

  if (version !== cardVersion) return false;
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
    copy.focus({ preventScroll: true });
  }
}

function geolocateMap(manual) {
  const request = ++interaction;
  function unavailable() {
    if (manual && request === interaction) {
      setMapStatus("Не удалось определить местоположение. Проверьте разрешение в браузере.");
    }
  }
  if (!navigator.geolocation) {
    unavailable();
    return;
  }

  navigator.geolocation.getCurrentPosition(({ coords }) => {
    if (request !== interaction) return;
    if (region.value) {
      region.value = "";
      renderMarkers();
    }
    hideResults();
    setMapStatus("");
    updateMapMargin();
    map.setCenter([coords.latitude, coords.longitude], 14, { useMapMargin: true });
  }, unavailable, { timeout: 10000, maximumAge: 0 });
}

function updateMapMargin() {
  if (!map) return;
  const top = document.querySelector(".map-filters").getBoundingClientRect();
  const bottom = document.querySelector(".map-bottom").getBoundingClientRect();
  const bounds = mapElement.getBoundingClientRect();
  map.margin.setDefaultMargin([
    Math.round(top.bottom - bounds.top + 8),
    12,
    Math.round(bounds.bottom - bottom.top + 8),
    12,
  ]);
}

function visibleWarehouses() {
  return warehouses.filter((warehouse) =>
    warehouse.position && (!region.value || warehouse.region === region.value)
  );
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
    ++interaction;
    if (group.length > 1) {
      event.stopPropagation();
      closeCard();
      showResults({ matches: group.map((warehouse) => ({ warehouse })) });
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
  for (const warehouse of visibleWarehouses()) {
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
  if (selected?.position && (!region.value || selected.region === region.value)) {
    selectedMarker = createPlacemark(selected, true);
    selectedMarker.options.set("zIndex", 1000);
    map.geoObjects.add(selectedMarker);
  }
}

function positionForRegion() {
  const points = visibleWarehouses();
  if (!region.value) {
    map.setCenter(overview.center, overview.zoom);
    return;
  }
  if (!points.length) {
    setMapStatus("Для этого региона пока нет проверенных меток. Адреса доступны через поиск.");
    return;
  }
  updateMapMargin();
  const latitudes = points.map(({ position }) => position[0]);
  const longitudes = points.map(({ position }) => position[1]);
  const southwest = [Math.min(...latitudes), Math.min(...longitudes)];
  const northeast = [Math.max(...latitudes), Math.max(...longitudes)];
  if (southwest.every((value, index) => value === northeast[index])) {
    map.setCenter(southwest, 15, { useMapMargin: true });
  } else {
    map.setBounds([southwest, northeast], { checkZoomRange: true, useMapMargin: true, zoomMargin: 20 });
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
  map.events.add("click", () => {
    if (!results.hidden) hideResults();
  });
  byId("coordinate-credit").hidden = !warehouses.some((warehouse) => warehouse.position);
  byId("geoapify-credit").hidden = !warehouses.some((warehouse) => warehouse.geocoder === "Geoapify");
  setMapStatus("");
  renderMarkers();
  for (const button of [zoomIn, zoomOut, geolocate]) button.disabled = false;
  const resizeObserver = new ResizeObserver(updateMapMargin);
  for (const element of [mapElement, document.querySelector(".map-filters"), document.querySelector(".map-bottom")]) {
    resizeObserver.observe(element);
  }
  updateMapMargin();
  if (!previousView) {
    if (selected?.position) {
      map.setCenter(selected.position, 16, { useMapMargin: true });
    } else if (region.value) {
      positionForRegion();
    } else if (!interaction) {
      geolocateMap(false);
    }
  }
}

search.addEventListener("input", () => {
  ++interaction;
  renderResults();
});
search.addEventListener("focus", renderResults);
search.addEventListener("click", () => {
  if (results.hidden) renderResults();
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

function revealActive() {
  const option = optionAt(activeIndex);
  option.scrollIntoView({ block: option.offsetHeight > results.clientHeight ? "start" : "nearest" });
  activeScroll = results.scrollTop;
}

// Reflow can move the active row without generating a scroll event.
const activeResize = new ResizeObserver(() => {
  if (activeIndex >= 0 && results.scrollTop === activeScroll && !optionVisible(optionAt(activeIndex))) {
    revealActive();
  }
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
    if (results.hidden) renderResults();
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
  if (activeIndex >= 0 && results.scrollTop !== activeScroll) clearActive();
  const threshold = Math.min(2 * results.clientHeight, (results.scrollHeight - results.clientHeight) / 2);
  if (results.scrollTop < threshold && firstRow) {
    extendList(-1);
    if (activeIndex >= 0) activeScroll = results.scrollTop;
  } else if (results.scrollHeight - results.scrollTop - results.clientHeight < threshold) {
    extendList(1);
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!results.hidden || pendingSearch) {
    event.preventDefault();
    if (results.contains(document.activeElement)) search.focus({ preventScroll: true });
    hideResults();
  } else if (selected) {
    event.preventDefault();
    byId("close-card").click();
  }
});
document.addEventListener("focusin", (event) => {
  if (results.hidden && !pendingSearch) return;
  if (!event.target.closest(".map-top")) hideResults();
  else if (event.target !== search) clearActive();
});
results.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-id]");
  if (!button || results.hidden) return;
  ++interaction;
  selectWarehouse(warehouseById.get(Number(button.dataset.id)), { center: true, focus: true });
});

region.addEventListener("change", () => {
  ++interaction;
  if (region.value && selected?.region !== region.value) closeCard();
  renderMarkers();
  if (!map || search.value || !visibleWarehouses().length) {
    renderResults();
  } else {
    hideResults();
  }
  if (map) {
    setMapStatus("");
    positionForRegion();
  }
  saveTabState();
});

mapElement.addEventListener("pointerdown", () => {
  ++interaction;
  if (!results.hidden || pendingSearch) hideResults();
}, { passive: true });
mapElement.addEventListener("wheel", () => { ++interaction; }, { passive: true });

byId("close-card").addEventListener("click", () => {
  closeCard();
  mapElement.focus({ preventScroll: true });
});
copy.addEventListener("click", async () => {
  if (card.hidden || !selected) return;
  const version = cardVersion;
  const success = await copyAddress(selected.address, version);
  if (version !== cardVersion) return;
  clearTimeout(copyReset);
  copy.textContent = success ? "Адрес скопирован" : "Выделить адрес";
  say(success ? "Адрес скопирован" : "Автоматическое копирование недоступно");
  if (!success) {
    const range = document.createRange();
    range.selectNodeContents(byId("warehouse-address"));
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
  }
  copyReset = setTimeout(() => { copy.textContent = "Скопировать адрес"; }, 2500);
});

geolocate.addEventListener("click", () => geolocateMap(true));
for (const [button, direction] of [[zoomIn, 1], [zoomOut, -1]]) {
  button.addEventListener("click", () => {
    ++interaction;
    map.setZoom(Math.max(0, Math.min(23, map.getZoom() + direction)), {
      checkZoomRange: true,
      useMapMargin: true,
    });
  });
}
window.addEventListener("pagehide", saveTabState);

const catalogStatus = byId("catalog-status");
const retry = byId("retry-catalog");

async function initCatalog() {
  if (retry.disabled || findWarehouses) return;
  if (pendingSearch && document.activeElement === retry) search.focus({ preventScroll: true });
  retry.disabled = true;
  retry.hidden = true;
  byId("catalog-message").textContent = "Загружаем список складов…";
  try {
    const data = await readJson("./warehouses.json");
    if (!Array.isArray(data) || !data.length || data.some((item, index) =>
      item?.id !== index + 1 || ![item.name, item.address, item.region].every((v) => typeof v === "string" && v.trim()))) {
      throw new Error("Некорректный каталог");
    }
    const regions = [...new Set(data.map(({ region }) => region))];
    regions.sort((a, b) => a.localeCompare(b, "ru"));
    findWarehouses = createSearch(data);
    warehouses = data;
    warehouseById = new Map(data.map((warehouse) => [warehouse.id, warehouse]));
    for (const name of regions) region.add(new Option(name, name));
    if (regions.includes(saved.region)) region.value = saved.region;
  } catch {
    byId("catalog-message").textContent = "Не удалось загрузить список складов.";
    retry.disabled = false;
    retry.hidden = false;
    return;
  }
  catalogStatus.hidden = true;
  region.disabled = false;
  const showQuery = pendingSearch;
  pendingSearch = false;
  const warehouse = warehouseById.get(saved.selected?.id);
  if (warehouse && warehouse.address === saved.selected.address) selectWarehouse(warehouse);
  if (showQuery) renderResults();
  setMapStatus("Загружаем карту…");
  initMap().catch(() => {
    setMapStatus("Карта недоступна. Найдите склад по названию или адресу.");
  });
}

retry.addEventListener("click", initCatalog);
initCatalog();
