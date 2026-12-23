# Координаты складов

Координаты в `coordinates.json` получены из данных © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). Набор координат распространяется по [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/), которая разрешает хранение и публикацию с указанием авторства и при соблюдении условий лицензии. Источник списка складов и исходных адресов — каталог Ozon Job из `ozon-job/ozon-catalog-20261201-003739/warehouses.csv`.

## Покрытие

| Регион каталога | С проверенными координатами | В каталоге |
| --- | ---: | ---: |
| Москва и Московская область | 262 | 262 |
| Санкт-Петербург и Ленинградская область | 92 | 92 |
| Краснодарский край и Республика Адыгея | 40 | 40 |
| Ростовская область | 18 | 18 |
| Челябинская область | 14 | 14 |
| Нижегородская область | 13 | 14 |
| Свердловская область | 12 | 12 |
| Республика Татарстан | 3 | 3 |
| Пермский край | 9 | 9 |
| Тюменская область | 7 | 7 |
| Самарская область | 1 | 1 |
| Новосибирская область | 1 | 1 |
| Волгоградская область | 1 | 1 |
| Тверская область | 1 | 1 |
| **Всего** | **474** | **475** |

Москва, включая Зеленоград и Коммунарку, покрыта на 196 из 196. Московская область — 66 из 66. Разделение внутри первой группы сделано по указанию области в исходном адресе. На карте 472 отдельных меток. [Записи без координат](UNRESOLVED.csv) остаются в поиске с исходным адресом, причиной отсрочки и следующим шагом в таблице проверки.

## Сверка 23 декабря 2026 года

Сохранены все 362 записи с координатами из [базовой версии](https://github.com/barsicc/ozon/commit/cb4988627934ac663729c8bdc82f34075a75d824). Добавлено 112 записей. У каждой в `coordinates.json` есть ссылка на OSM, версия объекта и обоснование выбора (`verification`). Ссылки в `evidence` служат для сверки названий, адресов, арендаторов и схем. Все новые координаты получены из OpenStreetMap. Позиция внутри здания не определяет вход, этаж или ворота.

При недоступности сервиса ЕАС Петербурга номера корпусов и литеры дополнительно сверялись по [адресному справочнику от 08.08.2023](https://github.com/ludanekrasova/SPb-Address-Correction/blob/3d34da8bcc87a84d680a384473f6e9540cff1380/data/building_20230808.csv). `directoryIds` указывает идентификаторы совпавших записей в этой версии. [Проверка резервного источника](https://github.com/barsicc/ozon/actions/runs/51204049297). Справочник не определяет геометрию и может не отражать новые здания.

[Контуры зданий](verified-buildings.geojson) © OpenStreetMap contributors, ODbL 1.0. Координаты GeoJSON идут в порядке долгота, широта. Включены мультиполигоны с вырезанными дворами. Для автономной проверки из корня репозитория с Python 3 и Shapely 2.x выполните `python3 -B site/map/check_buildings.py`. Тест сверяет SHA-256 каталога, адреса и источники, валидность контуров, попадание точек, отсутствие других меток в этих контурах и полный перечень отложенных строк. Файлы проверки в сборку сайта не копируются.

### Открытый вопрос по «Флотской»

Проверена [вакансия Ozon](https://nesiditsa.ru/vacancy/136873848) по проспекту Ленина, 51 к11 в Нижнем Новгороде. В [описании комплекса](https://www.gipernn.ru/prodazha-imuschestvennyh-kompleksov/prosp-lenina-d-51-k11-id2748471) есть здание 540,3 м² у котельной. [Городская схема теплоснабжения, с. 49](https://admgor.nnov.ru/uploads/editor/c2/70/22401.%D0%9E%D0%9C-%D0%9F%D0%A1%D0%A2.001.000.%20%D0%93%D0%BB%D0%B0%D0%B2%D0%B0%201.pdf#page=49) подтверждает котельную [51 к10](https://www.openstreetmap.org/way/56040886). [Сверка крыш](https://github.com/barsicc/ozon/actions/runs/51207141063) выявила рядом с ней длинный контур около 613 м². У него нет привязки к арендатору. Контур [51 к11 в OSM](https://www.openstreetmap.org/way/174568498) площадью около 65 м² содержит офис. В этом же комплексе нужно различить [новое здание с магазином](https://nizhniy-novgorod.olan.ru/for-rent-free-appointment/164488785-300-0-m-300000-rub-pr-kt-lenina) и склад. Сведения для исследования крыш взяты из [Microsoft Global ML Building Footprints](https://github.com/microsoft/GlobalMLBuildingFootprints) по [CDLA Permissive 2.0](CDLA-Permissive-2.0.txt), в сборке они не используются.

## Ранее добавленные координаты

По итогам сверки 8 декабря 2026 года добавили 86 точек OpenStreetMap, полученных через Geoapify, и три точки по контурам OpenStreetMap, подтверждённым при разборе результатов. Для найденных через Geoapify точек сохраняются `geocoder`, проверенный адрес из ответа `geocodedAddress`, идентификатор `placeId`, атрибуция `datasource` и ссылка на прогон `auditRun`. Geoapify разрешает хранить результаты при соблюдении требований к атрибуции. [Документация Geoapify](https://www.geoapify.com/geocoding-api/) · [Условия использования](https://www.geoapify.com/terms-and-conditions/)

## Проверка и формат

Ключ в JSON обозначает порядковый номер записи в исходном CSV, начиная с 1 без строки заголовка. Поле `address` хранит исходный адрес для сверки при сборке, `lat` и `lon` содержат координаты WGS 84, `osmAddress` — адрес, использованный для сопоставления, `source` — ссылку на объект OpenStreetMap или на опубликованную таблицу, `snapshot` — идентификатор выгрузки. Поля `osmVersion` и `osmPostcode` заполнены при наличии в выбранных данных. SHA-256 исходного CSV `e01d34f7a0dfe890855c44913cb424405a2b123288c06c4b4fdd6a6c1a5b5567`.

При сопоставлении проверяли населённый пункт, улицу и полный номер, сохраняя различия между дробными номерами, корпусами, строениями и литерами. Населённые пункты проверяли по тегам адреса или по административным границам OpenStreetMap. Там, где у объекта не было тега города, для ряда адресов проверили соседние адреса с указанием города. Для зданий с полигоном брали точку внутри контура, для адресных точек — координаты объекта OpenStreetMap. Проверка относится к зданию по адресу из каталога, вход и место разгрузки требуют отдельного уточнения.

Объект [ДС Ozon](https://www.openstreetmap.org/way/1165076025) на улице Адмирала Корнилова сопоставлен по адресу `37с8` и названию склада. Для Бестужевской улицы, 10 литера А и улицы Худякова, 12А каталог содержит по две записи, каждая пара относится к одному адресу и использует общую точку.

## Выгрузки

| `snapshot` | Источник |
| --- | --- |
| `osm-api-20261222` | [OpenStreetMap API](https://wiki.openstreetmap.org/wiki/API_v0.6), проверка объектов по ID из сохранённого набора от 22 декабря |
| `geofabrik-south-261221` | [Выгрузка OSM Южного федерального округа](https://download.geofabrik.de/russia/south-fed-district/south-fed-district-261221.osm.pbf) |
| `osm-api-20261222-blocks` | [OSM по кварталам](https://github.com/barsicc/ozon/actions/runs/51181597095) |
| `osm-api-20261223-followup` | [Полные объекты и составные контуры](https://github.com/barsicc/ozon/actions/runs/51204049272) |
| `osm-api-20261223-supplement` | [Соседние здания и ориентиры](https://github.com/barsicc/ozon/actions/runs/51204450760) |
| `osm-api-20261223-varshavskaya` | [Квартал Варшавской улицы](https://github.com/barsicc/ozon/actions/runs/51206252051) |
| `moscow-hack25` | [Снимок Москвы в best_hack25](https://github.com/kalmykovgroup/best_hack25/blob/3c5db2a517e6e7b1bcfe9c45a3af06cf16afaa98/source/10-moscow.osm.pbf) |
| `moscow-garbagequest` | [Снимок Москвы и части области от 30 августа 2021 в GarbageQuest](https://github.com/DuckMoleStudio/GarbageQuest/blob/86848e617c8050b637262f363b9614ff29649704/src/main/resources/RU-MOW.osm.pbf) |
| `moscow-engineer-route-plan` | [Снимок области в engineer_route_plan](https://github.com/vseminoy/engineer_route_plan/blob/239d9d01561537626186de7ea87d7d877f86eafa/osrm/moscow-oblast.osm.pbf) |
| `petersburg-20260925` | [Снимок BBBike от 25 сентября 2026 в GeoLogic-Monitor](https://github.com/kotafan1rich/GeoLogic-Monitor/blob/9e98e460874420412b9921c077bc702a0d886472/osrm/data/SanktPetersburg.osm.pbf) |
| `petersburg-building-age` | [Снимок OpenStreetMap из SpbBuildingAgeMaps](https://github.com/MaxWellHays/SpbBuildingAgeMaps/blob/5cd15833a092513a2324ead138a0399c732a0f68/SpbBuildingAgeMaps/Resources/RU-SPE.osm.pbf) |
| `tyumen-blocksnet` | [Снимок Тюмени в tyumen-blocksnet](https://github.com/axxlv/tyumen-blocksnet/blob/f8c00ef73372ba2bf1bc26784c9bd66ba4e78a83/examples/data_tyumen/refined/tyumen_refined.osm.pbf) |
| `perm-population-mapping` | [Снимок объектов OpenStreetMap в population-mapping-perm](https://github.com/8MVR3/population-mapping-perm/blob/d53d46946acb26756402c0b6c34d8110d7b7495c/data/osm_test/pois_osm.geojson) |
| `laroute-chelyabinsk` | [Таблица адресов Челябинска из OpenStreetMap в laRoute](https://github.com/Airumov/laroute/blob/9c697a6f96a6981ee6037abffc30429f24e3f7f9/data/chelyabinsk_addresses.json) |
| `laroute-ekaterinburg` | [Таблица адресов Екатеринбурга из OpenStreetMap в laRoute](https://github.com/Airumov/laroute/blob/9c697a6f96a6981ee6037abffc30429f24e3f7f9/data/ekaterinburg_addresses.json) |
| `laroute-kazan` | [Таблица адресов Казани из OpenStreetMap в laRoute](https://github.com/Airumov/laroute/blob/9c697a6f96a6981ee6037abffc30429f24e3f7f9/data/kazan_addresses.json) |

Дополнительная сверка границ проводилась по [полигонам OpenStreetMap в Russia_geojson_OSM](https://github.com/timurkanaz/Russia_geojson_OSM/tree/5af46d6dab9a502713611846892e4185f157dab7). Происхождение адресных таблиц указано в [описании laRoute](https://github.com/Airumov/laroute/blob/9c697a6f96a6981ee6037abffc30429f24e3f7f9/README.md).
