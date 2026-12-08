const byId = (id) => document.getElementById(id);
const mapElement = byId("map");
const search = byId("search");
const region = byId("region");
const results = byId("search-results");
const card = byId("warehouse-card");
const copy = byId("copy-address");
const mapStatus = byId("map-status");
const announcement = byId("announcement");
const geolocate = byId("geolocate");
const zoomIn = byId("zoom-in");
const zoomOut = byId("zoom-out");

const overview = { center: [56, 49], zoom: 4 };
const storageKey = "ozon-map-tab-v1";

let warehouses = [];
let warehouseById = new Map();
let selected;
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

function normalize(value) {
  return value.toLocaleLowerCase("ru-RU").replaceAll("ё", "е")
    .replace(/(\p{L})(\d)|(\d)(\p{L})/gu, "$1$3 $2$4")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function say(message) {
  announcement.textContent = message;
}

function setMapStatus(message) {
  mapStatus.textContent = message;
  mapStatus.hidden = !message;
}

async function readJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error("Не удалось загрузить " + path);
  return response.json();
}

function renderResults() {
  const query = normalize(search.value);
  const tokens = query.split(" ").filter(Boolean);
  results.replaceChildren();
  results.hidden = !tokens.length && !region.value;
  if (results.hidden) return;

  const matches = warehouses.filter((warehouse) =>
    (!region.value || warehouse.region === region.value)
    && tokens.every((token) => warehouse.searchText.includes(token))
  );
  if (query) {
    const rank = (warehouse) => Number(warehouse.searchName === query || warehouse.searchAddress === query);
    matches.sort((a, b) => rank(b) - rank(a));
  }
  showResults(matches);
}

function showResults(matches) {
  const fragment = document.createDocumentFragment();
  for (const warehouse of matches) {
    const row = document.createElement("li");
    const button = document.createElement("button");
    const name = document.createElement("strong");
    const address = document.createElement("span");
    button.type = "button";
    button.dataset.id = warehouse.id;
    name.textContent = warehouse.name;
    address.textContent = warehouse.address;
    button.append(name, address);
    row.append(button);
    fragment.append(row);
  }
  if (!matches.length) {
    const row = document.createElement("li");
    row.className = "search-empty";
    row.textContent = "Склады не найдены";
    fragment.append(row);
  }
  results.replaceChildren(fragment);
  results.hidden = false;
}

function routeUrl(warehouse) {
  const url = new URL("https://yandex.ru/maps/");
  url.searchParams.set("rtext", "~" + (warehouse.position?.join(",") ?? warehouse.address));
  url.searchParams.set("rtt", "auto");
  return url.href;
}

function selectWarehouse(warehouse, { center = false, focus = false } = {}) {
  selected = warehouse;
  results.hidden = true;
  clearTimeout(copyReset);
  copy.textContent = "Скопировать адрес";
  const name = byId("warehouse-name");
  name.textContent = warehouse.name;
  byId("warehouse-address").textContent = warehouse.address;
  const note = byId("warehouse-note");
  note.textContent = warehouse.position ? "" : "Метка появится после проверки координат.";
  note.hidden = Boolean(warehouse.position);
  byId("route").href = routeUrl(warehouse);
  card.hidden = false;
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
  card.hidden = true;
  updateSelectedMarker();
  saveTabState();
}

async function copyAddress(address) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(address);
      return true;
    } catch {
      // The legacy path can still work when clipboard permission is unavailable.
    }
  }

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
    results.hidden = true;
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
      showResults(group);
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
  if (!config.yandexMapsKey) {
    setMapStatus("Для Яндекс Карт нужен ключ API. Поиск по складам доступен.");
    return;
  }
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
    results.hidden = true;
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
search.addEventListener("keydown", (event) => {
  if (event.key === "Escape") results.hidden = true;
  if (event.key === "ArrowDown" && !results.hidden) {
    event.preventDefault();
    results.querySelector("button")?.focus();
  }
  if (event.key === "Enter" && !results.hidden) {
    event.preventDefault();
    results.querySelector("button")?.click();
  }
});
results.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    search.focus();
    results.hidden = true;
  }
});
results.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-id]");
  if (!button) return;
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
    results.hidden = true;
  }
  if (map) {
    setMapStatus("");
    positionForRegion();
  }
  saveTabState();
});

mapElement.addEventListener("pointerdown", () => {
  ++interaction;
  results.hidden = true;
}, { passive: true });
mapElement.addEventListener("wheel", () => { ++interaction; }, { passive: true });

byId("close-card").addEventListener("click", () => {
  closeCard();
  mapElement.focus({ preventScroll: true });
  results.hidden = true;
});
copy.addEventListener("click", async () => {
  const warehouse = selected;
  const success = await copyAddress(warehouse.address);
  if (warehouse !== selected) return;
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

async function initCatalog() {
  warehouses = await readJson("./warehouses.json");
  for (const warehouse of warehouses) {
    warehouse.searchName = normalize(warehouse.name);
    warehouse.searchAddress = normalize(warehouse.address);
    warehouse.searchText = [warehouse.searchName, warehouse.searchAddress, normalize(warehouse.region)].join(" ");
    warehouseById.set(warehouse.id, warehouse);
  }
  const regions = [...new Set(warehouses.map(({ region }) => region))];
  regions.sort((a, b) => a.localeCompare(b, "ru"));
  for (const name of regions) region.add(new Option(name, name));
  if (regions.includes(saved.region)) region.value = saved.region;
  const warehouse = warehouseById.get(saved.selected?.id);
  if (warehouse && warehouse.address === saved.selected.address) selectWarehouse(warehouse);
  if (search.value) renderResults();
}

initCatalog().then(() => {
  initMap().catch(() => {
    setMapStatus("Яндекс Карты не загрузились. Поиск по складам доступен.");
  });
}).catch(() => {
  setMapStatus("Каталог складов не загрузился. Обновите страницу.");
});
