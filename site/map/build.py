"""Build the static map from the canonical warehouse CSV and verified coordinates."""
import argparse
import csv
import json
import math
import os
from pathlib import Path
import shutil


SITE = Path(__file__).resolve().parent
CATALOG = SITE.parents[1] / "ozon-job/ozon-catalog-20261201-003739/warehouses.csv"
FIELDS = ["Регион", "Название склада", "Адрес"]


def read_catalog():
    with CATALOG.open(encoding="utf-8-sig", newline="") as file:
        reader = csv.reader(file, delimiter=";")
        if next(reader) != FIELDS:
            raise ValueError("Неожиданные столбцы каталога")
        rows = list(reader)

    if len(rows) != 475 or any(
        len(row) != 3 or not all(field.strip() for field in row) for row in rows
    ):
        raise ValueError("Ожидаются 475 заполненных строк каталога")
    if len({(name, address) for _, name, address in rows}) != len(rows):
        raise ValueError("В каталоге повторяются название и адрес")

    return rows


def prepare_data():
    rows = read_catalog()
    coordinates = json.loads((SITE / "coordinates.json").read_text(encoding="utf-8"))
    row_ids = {str(index) for index in range(1, len(rows) + 1)}
    if not isinstance(coordinates, dict) or coordinates.keys() - row_ids:
        raise ValueError("Координаты ссылаются на отсутствующую строку каталога")

    warehouses = []
    for index, (region, name, address) in enumerate(rows, start=1):
        warehouse = dict(id=index, region=region, name=name, address=address)
        point = coordinates.get(str(index))
        if point is not None:
            if point["address"] != address or not point.get("source"):
                raise ValueError(f"Адрес или источник координат не совпадает, строка {index}")
            lat, lon = point["lat"], point["lon"]
            if not (math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError(f"Недопустимые координаты, строка {index}")
            warehouse["position"] = [lat, lon]
            if point.get("geocoder") == "Geoapify":
                warehouse["geocoder"] = "Geoapify"
        warehouses.append(warehouse)
    return warehouses


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="directory to serve as the map")
    args = parser.parse_args()
    output = args.output.resolve()
    if output == SITE:
        parser.error("Choose a build directory outside the site source directory.")

    warehouses = prepare_data()
    output.mkdir(parents=True, exist_ok=True)
    for name in ("index.html", "styles.css", "app.js", "search.js"):
        shutil.copyfile(SITE / name, output / name)
    write_json(output / "warehouses.json", warehouses)
    write_json(output / "config.json", {"yandexMapsKey": os.environ.get("YANDEX_MAPS_JS_API_KEY", "").strip()})
    count = sum("position" in warehouse for warehouse in warehouses)
    print(f"Готово: {len(warehouses)} складов в поиске, {count} с проверенными координатами.")


if __name__ == "__main__":
    main()
