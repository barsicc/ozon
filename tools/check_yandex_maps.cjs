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
  <script src="${scriptUrl}"></script>
  <script>
    async function initMap() {
      await ymaps3.ready;
      const { YMap, YMapDefaultSchemeLayer, YMapDefaultFeaturesLayer, YMapMarker } = ymaps3;
      const center = [37.588144, 55.733842];
      const map = new YMap(document.getElementById("map"), {
        mode: "raster",
        location: { center, zoom: 13 },
      });
      map.addChild(new YMapDefaultSchemeLayer());
      map.addChild(new YMapDefaultFeaturesLayer());

      const marker = document.createElement("span");
      marker.id = "control-marker";
      marker.textContent = "Контрольная точка";
      map.addChild(new YMapMarker({ coordinates: center }, marker));
    }
    initMap().catch(() => { document.body.dataset.mapError = "true"; });
  </script>
</body>
</html>`;
}

async function checkMap() {
  if (!apiKey) {
    throw new Error("Секрет YANDEX_MAPS_JS_API_KEY отсутствует.");
  }

  const scriptUrl = new URL("https://api-maps.yandex.ru/v3/");
  scriptUrl.searchParams.set("apikey", apiKey);
  scriptUrl.searchParams.set("lang", "ru_RU");

  let stage = "запуск Chromium";
  const browser = await chromium.launch().catch(() => {
    throw new Error("Не удалось запустить Chromium.");
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 750 } });
    // Подменяем только документ проекта. Запросы к Яндексу идут по сети.
    await page.route(siteUrl, (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: testPage(scriptUrl.href.replaceAll("&", "&amp;")) })
    );

    let apiStatus;
    let referer;
    let tileLoaded = false;
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.origin === scriptUrl.origin && url.pathname === scriptUrl.pathname) {
        apiStatus = response.status();
        referer = response.request().headers().referer;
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
    if (apiStatus !== 200 || !referer || new URL(referer).origin !== new URL(siteUrl).origin) {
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
    throw new Error(`Проверка не прошла на шаге «${stage}».`);
  } finally {
    await browser.close();
  }
}

checkMap().then(
  () => console.log("Яндекс Карты: JavaScript API загрузился с разрешённого домена, метка и подложка появились."),
  (error) => {
    console.error(error.message);
    process.exitCode = 1;
  },
);
