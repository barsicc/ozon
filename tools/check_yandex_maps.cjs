const { chromium } = require("playwright");

const siteUrl = "https://barsicc.github.io/ozon/";
const apiKey = process.env.YANDEX_MAPS_JS_API_KEY?.trim();

function testPage(scriptUrl) {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <title>Проверка Яндекс Карт</title>
  <style>
    #map { width: 800px; height: 600px; }
    #control-marker { color: white; background: #185adb; padding: 8px; }
  </style>
</head>
<body>
  <div id="map"></div>
  <script referrerpolicy="origin" src="${scriptUrl}"></script>
  <script>
    function reportMapError() {
      document.body.dataset.mapError = "true";
    }

    if (!window.ymaps) {
      reportMapError();
    } else {
      ymaps.ready(() => {
        try {
          const center = [55.733842, 37.588144];
          const map = new ymaps.Map("map", { center, zoom: 13, controls: [] });
          const markerLayout = ymaps.templateLayoutFactory.createClass(
            '<span id="control-marker">Контрольная точка</span>'
          );
          map.geoObjects.add(new ymaps.Placemark(center, {}, { iconLayout: markerLayout }));
        } catch {
          reportMapError();
        }
      }, reportMapError);
    }
  </script>
</body>
</html>`;
}

async function getApiResponse(scriptUrl, origin) {
  const version = scriptUrl.pathname === "/2.1/" ? "2.1" : "3.0";
  const source = `${new URL(origin).hostname}, API ${version}`;
  try {
    const response = await fetch(scriptUrl, {
      headers: { referer: `${origin}/` },
      signal: AbortSignal.timeout(8_000),
    });
    const status = `${source}: HTTP ${response.status}`;
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("json")) {
      await response.body?.cancel();
      if (/javascript|ecmascript/i.test(contentType)) return `${status}, JavaScript`;
      if (contentType.includes("html")) return `${status}, HTML`;
      return status;
    }
    const body = await response.text();
    if (/invalid api.?key|api.?key.{0,30}not valid|неверн.{0,15}ключ/i.test(body)) return `${status}, ключ отклонён`;
    if (/referer|referrer|whitelist|domain/i.test(body)) return `${status}, ограничение по домену`;
    return `${status}, JSON вместо JavaScript`;
  } catch {
    return `${source}: нет ответа`;
  }
}

async function checkMap() {
  if (!apiKey) {
    throw new Error("Секрет YANDEX_MAPS_JS_API_KEY отсутствует.");
  }

  const scriptUrl = new URL("https://api-maps.yandex.ru/2.1/");
  scriptUrl.searchParams.set("apikey", apiKey);
  scriptUrl.searchParams.set("lang", "ru_RU");

  let stage = "запуск Chrome";
  let apiResponse;
  let apiRequest;
  let apiNetworkError;
  let refererMatches;
  const browser = await chromium.launch({ channel: "chrome" }).catch(() => {
    throw new Error("Не удалось запустить Chrome.");
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 750 } });
    // Подменяем только документ проекта. Запросы к Яндексу идут по сети.
    await page.route(siteUrl, (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: testPage(scriptUrl.href.replaceAll("&", "&amp;")) })
    );

    let tileLoaded = false;
    const isApiRequest = (url) => new URL(url).origin + new URL(url).pathname === scriptUrl.origin + scriptUrl.pathname;
    page.on("request", (request) => {
      if (isApiRequest(request.url())) apiRequest = request;
    });
    page.on("requestfailed", (request) => {
      if (isApiRequest(request.url())) {
        const reason = request.failure()?.errorText;
        apiNetworkError = /^net::ERR_[A-Z0-9_]+$/.test(reason ?? "") ? reason : "неизвестная ошибка сети";
      }
    });
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (isApiRequest(response.url())) {
        apiResponse = response;
      }
      const yandexHost = [".yandex.net", ".yandex.ru", ".yandex.com"].some((suffix) =>
        url.hostname.endsWith(suffix)
      );
      const tile = /(?:renderer-tiles|\/tiles?(?:[/?]|$))/i.test(url.hostname + url.pathname);
      if (yandexHost && tile && response.ok() && response.headers()["content-type"]?.startsWith("image/")) {
        tileLoaded = true;
      }
    });

    stage = "загрузка API с домена barsicc.github.io";
    await page.goto(siteUrl, { waitUntil: "domcontentloaded", timeout: 35_000 });
    const referer = await apiRequest?.headerValue("referer");
    refererMatches = Boolean(referer && new URL(referer).origin === new URL(siteUrl).origin);
    if (apiResponse?.status() !== 200 || !refererMatches) {
      throw new Error("Ответ JavaScript API или Referer не прошёл контроль.");
    }

    stage = "отрисовка контрольной метки";
    await page.locator("#control-marker:visible, body[data-map-error]").first().waitFor({
      state: "visible", timeout: 25_000,
    });
    if (await page.locator("body[data-map-error]").count()) {
      throw new Error("Инициализация карты завершилась ошибкой.");
    }

    stage = "загрузка подложки Яндекс Карт";
    const timeoutAt = Date.now() + 20_000;
    while (!tileLoaded && Date.now() < timeoutAt) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!tileLoaded) {
      throw new Error("Браузер не получил изображение тайла.");
    }
  } catch {
    // Ошибки браузера могут содержать полный URL с ключом.
    const modernUrl = new URL("/v3/", scriptUrl);
    modernUrl.search = scriptUrl.search;
    const probes = apiResponse ? [] : await Promise.all([
      getApiResponse(scriptUrl, new URL(siteUrl).origin),
      getApiResponse(scriptUrl, "http://localhost:38672"),
      getApiResponse(modernUrl, new URL(siteUrl).origin),
    ]);
    const diagnostics = [
      `HTTP ${apiResponse?.status() ?? "без ответа"}`,
      `Referer ${refererMatches ? "совпадает" : "не подтверждён"}`,
      apiNetworkError,
      ...probes,
    ].filter(Boolean).join(", ");
    throw new Error(`Проверка не прошла на шаге «${stage}» (${diagnostics}).`);
  } finally {
    await browser.close();
  }
}

checkMap().then(async () => {
  console.log("Яндекс Карты: JavaScript API 2.1 загрузился с разрешённого домена, контрольная метка видна, тайл подложки получен.");
  await require("../site/map/check.cjs")();
}).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
