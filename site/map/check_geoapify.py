"""Audit the existing warehouse catalog against Geoapify, one group at a time."""
from argparse import ArgumentParser
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import re
from threading import Lock
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import urlopen

from build import SITE, read_catalog

API_URL = "https://api.geoapify.com/v1/geocode/search"
REGIONS = {
    "мо": "Московская область",
    "московская обл": "Московская область",
    "ло": "Ленинградская область",
    "ленинградская обл": "Ленинградская область",
}
CITY_BLOCKS = (
    (262, "Москва"), (354, "Санкт-Петербург"), (383, "Краснодар"), (394, "Сочи"),
    (412, "Ростов-на-Дону"), (426, "Челябинск"), (440, "Нижний Новгород"),
    (452, "Екатеринбург"), (455, "Казань"), (464, "Пермь"), (471, "Тюмень"),
    (472, "Самара"), (473, "Новосибирск"), (474, "Волгоград"), (475, "Тверь"),
)
# Localities in the source address that differ from the main city of the catalog group.
LOCALITIES = {
    19: "Новоивановское", 31: "Одинцово", 52: "Одинцово", 53: "Глазынино",
    71: "Одинцово", 83: "Коммунарка", 85: "Красногорск", 91: "Одинцово",
    95: "Московский", 97: "Московский", 103: "Коммунарка", 106: "Красногорск",
    109: "Красногорск", 112: "Красногорск", 115: "Сосенское", 128: "ВНИИССОК",
    133: "Красногорск", 139: "Путилково", 142: "Красногорск", 164: "Отрадное",
    167: "Химки", 176: "Боброво", 177: "Химки", 184: "Химки",
    192: "Видное", 193: "Нахабино", 203: "Видное", 210: "Лобаново",
    211: "Долгопрудный", 212: "Реутов", 214: "Котельники", 215: "Дзержинский",
    216: "Реутов", 219: "Троицк", 220: "Мытищи", 221: "Люберцы", 222: "Люберцы",
    223: "Знамя Октября", 224: "Салтыковка", 226: "Люберцы", 227: "Подрезково",
    229: "Мытищи", 230: "Мытищи", 231: "Мытищи", 232: "Мытищи", 233: "Подольск",
    234: "Подольск", 235: "Апрелевка", 236: "Павлино", 237: "Люберцы",
    238: "Подольск", 239: "Балашиха", 240: "Королёв", 241: "Лобня", 242: "Королёв",
    243: "Балашиха", 244: "Еремино", 245: "Железнодорожный", 246: "Октябрьский",
    247: "Зеленоград", 248: "Королёв", 249: "Зеленоград", 250: "Болшево",
    251: "Железнодорожный", 252: "Домодедово", 253: "Быково", 254: "Пушкино",
    255: "Жуковский", 256: "Пушкино", 257: "Ивантеевка", 258: "Щёлково",
    259: "Пушкино", 260: "Раменское", 261: "Электросталь", 262: "Серпухов",
    264: "Шушары", 269: "Кудрово", 271: "Кудрово", 274: "Кудрово",
    278: "Горелово", 286: "Красное Село", 291: "Новогорелово", 312: "Новоселье",
    324: "Мурино", 327: "Мурино", 331: "Мурино", 333: "Мурино", 334: "Мурино",
    336: "Бугры", 337: "Бугры", 352: "Парголово", 353: "Порошкино",
    356: "Российский", 369: "Знаменский", 381: "Яблоновский", 394: "Сириус",
    395: "Ленинакан", 427: "Дзержинск", 428: "Дзержинск", 455: "Набережные Челны",
}
AMBIGUOUS_CITIES = {
    "отрадное", "октябрьский", "российский", "знаменский", "ленинакан", "пушкино",
    "быково", "горелово", "новоселье", "красное село", "боброво", "еремино", "московский",
}
# Spelling and component-order corrections apply only to the reference and the retry query.
REFERENCE_VARIANTS = {
    90: "Москва, улица Земляной Вал, 33",
    95: "Московский, Солнечная улица, 3",
    224: "Московская область, Салтыковка, Носовихинское шоссе, влд. 4, стр. 16",
    313: "Санкт-Петербург, Репнинская улица, 7 литер А",
    455: "Республика Татарстан, Набережные Челны, Мензелинский тракт, 35",
    468: "Тюмень, улица Эрвье, 32 стр. 1",
}
STREET_TYPES = {}
for group in (
    "улица ул", "проспект просп пр-кт пр-т пр", "бульвар бул б-р", "шоссе ш", "переулок пер",
    "проезд пр-д", "набережная наб", "площадь пл", "аллея ал", "микрорайон мкр",
    "территория тер", "дорога", "тракт", "линия", "просека", "тупик", "квартал",
):
    names = group.split()
    STREET_TYPES.update(dict.fromkeys(names, names[0]))

DASHES = str.maketrans("–—‐‑\u200b", "---- ")
HOUSE_CHARACTERS = str.maketrans("abcehkmoptxy", "авсенкмортху")
WORD = re.compile(r"[а-яёa-z0-9]+(?:-[а-яёa-z0-9]+)*", re.I)
HOUSE_LABEL = r"(?:номер|дом|д|зд|здание|влд|владение|вл|стр|строение|з/у)"
NUMBER = r"\d+(?:[а-яa-z](?![а-яa-z0-9]))?(?:\s*[/\-]\s*\d+(?:[а-яa-z](?![а-яa-z0-9]))?)*"
HOUSE_BASE = re.compile(rf"^(?:{HOUSE_LABEL}\s*\.?\s*|№\s*)?({NUMBER})")
HOUSE_PART = re.compile(
    rf"^[\s.,]*(корпус|корп|к|k|строение|стр|с|c|литера|литер|лит)[\s.]*({NUMBER}|[а-яa-z](?![а-яa-z0-9]))"
)
PREMISES = re.compile(r"[\s,;]+(?:пом(?:ещение|ещ)?|офис|трц|тц|подъезд|этаж|на \d+ этаже)\b.*$", re.I)
LOCALITY_LABELS = {"г", "город", "поселок", "посёлок", "п", "пгт", "гп", "деревня", "д", "хутор", "х"}


def normalize(value):
    return " ".join(value.casefold().replace("ё", "е").translate(DASHES).split())


def locality_key(value):
    return " ".join(word for word in WORD.findall(normalize(value).replace("-", " "))
                    if word not in LOCALITY_LABELS)


def street_key(value):
    words = WORD.findall(normalize(value))
    kind = frozenset(STREET_TYPES[w] for w in words if w in STREET_TYPES)
    name = tuple(sorted(w for w in words if w not in STREET_TYPES and w not in {"им", "имени"}))
    return name, kind


def house_parts(value):
    value = normalize(value).strip(" .;,")
    base = HOUSE_BASE.match(value)
    if not base:
        return None
    house = re.sub(r"\s+", "", base[1]).translate(HOUSE_CHARACTERS)
    rest = value[base.end():]
    parts = []
    letter = re.match(r"^\s+([а-яa-z])(?![а-яa-z0-9])(?!\.?\s*\d)", rest)
    if letter and not HOUSE_PART.match(rest):
        house += letter[1].translate(HOUSE_CHARACTERS)
        rest = rest[letter.end():]
    while part := HOUSE_PART.match(rest):
        parts.append((part[1][0].translate(HOUSE_CHARACTERS), re.sub(r"\s+", "", part[2]).translate(HOUSE_CHARACTERS)))
        rest = rest[part.end():]
    if rest.strip(" .;,"):
        return None
    return house, tuple(sorted(parts))


def region_in_address(address, region):
    fragments = [part.strip(" .") for part in address.split(",")]
    for fragment in fragments:
        token = normalize(fragment)
        if token in REGIONS:
            return REGIONS[token]
        administrative = re.search(
            r"(?:республика\s+[а-яё-]+|[а-яё-]+\s+(?:область|обл\.?|край))",
            fragment, re.I,
        )
        if administrative:
            return re.sub(r"\bобл\.?$", "область", administrative[0], flags=re.I)
    return region if "," not in region else ""


def reference(row_id, region, address):
    city = LOCALITIES.get(row_id) or next(city for end, city in CITY_BLOCKS if row_id <= end)
    region = region_in_address(address, region)
    # Trim trailing premises details only. Every house component stays in the query.
    core = PREMISES.sub("", REFERENCE_VARIANTS.get(row_id, address)).translate(DASHES).strip(" ,;.")
    core = re.sub(rf"(?<!\w)({HOUSE_LABEL})(?=\d)", r"\1 ", core, flags=re.I)
    city_re = r"[\s-]+".join(re.escape(word) for word in locality_key(city).split())
    city_matches = list(re.finditer(rf"(?<!\w){city_re}(?!\w)", core.replace("ё", "е").replace("Ё", "Е"), re.I))
    if not city_matches:
        return {"city": city, "region": region, "street": "", "house": "", "simplified": cleanup(address)}
    tail = core[city_matches[-1].end():].strip(" ,;.")
    tail = re.sub(r"^(?:г\.?о\.?|г\.?|пгт|гп|д\.)\s*[,;.]\s*", "", tail, flags=re.I)
    for start in re.finditer(r"(?<![а-яёa-z\d/-])\d+(?!\d)", tail, re.I):
        number = tail[start.start():]
        if not house_parts(number):
            continue
        lead = tail[:start.start()].strip(" ,;.")
        label = re.search(rf"(?<!\w){HOUSE_LABEL}\s*\.?$", lead, re.I)
        if label:
            qualifier = lead[label.start():]
            if normalize(qualifier.rstrip(".")) not in {"д", "дом", "номер"}:
                number = qualifier + " " + number
            lead = lead[:label.start()].strip(" ,;.")
        street = re.split(r"\s*,\s*", lead)[-1].strip()
        if not re.search(r"[а-яё]", street, re.I) or not street_key(street)[0] or street_key(street)[0] == ("г",):
            continue
        if re.search(rf"(?<!\w){HOUSE_LABEL}\s*\.?\s*\d", street, re.I):
            continue
        street = re.sub(r"(?<!\w)(?:пр-кт|пр-т|ул|пер|б-р)\b\.?\s*",
                        lambda m: STREET_TYPES[m[0].lower().rstrip(" .")] + " ", street, flags=re.I).strip()
        if normalize(city) in AMBIGUOUS_CITIES and region:
            simplified = f"{region}, {city}, {street}, {number}"
        else:
            simplified = f"{city}, {street}, {number}"
        return {"city": city, "region": region, "street": street, "house": number, "simplified": simplified}
    return {"city": city, "region": region, "street": "", "house": "", "simplified": cleanup(address)}


def cleanup(address):
    # For irregular addresses retain the original building syntax and remove only standalone metadata.
    return ", ".join(
        part.strip() for part in address.split(",")
        if part.strip() and not re.fullmatch(r"[\s\u200b]*\d{6}", part)
        and normalize(part) not in {"россия", "российская федерация"}
        and not re.match(r"\s*(?:г\.о\.|вн\.тер\.г\.|м\.р-н|с\.п\.)", part, re.I)
    )


def distance_m(a, b):
    lat1, lon1 = map(math.radians, a)
    lat2, lon2 = map(math.radians, b)
    delta = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 12742000 * math.asin(math.sqrt(min(1, delta)))


def evaluate(expected, candidate):
    city_fields = ("city", "town", "village", "hamlet", "suburb", "city_district", "locality")
    locality = locality_key(expected["city"])
    candidate_cities = {locality_key(str(candidate.get(field) or "")) for field in city_fields}
    if not candidate.get("housenumber") and candidate.get("result_type") not in {"street", "building", "amenity"}:
        return "city_only"
    if locality not in candidate_cities:
        return "different_locality"
    if not expected["street"] or not expected["house"]:
        return "source_components_for_review"
    expected_region = normalize(expected["region"])
    observed_state = normalize(str(candidate.get("state") or ""))
    ambiguous = normalize(expected["city"]) in AMBIGUOUS_CITIES
    if expected_region and (ambiguous or observed_state):
        observed = " ".join((observed_state, normalize(str(candidate.get("region") or ""))))
        region_words = set(WORD.findall(expected_region)) - {"область", "край", "республика"}
        if not region_words or not region_words <= set(WORD.findall(observed)):
            return "region_not_confirmed"

    expected_name, expected_type = street_key(expected["street"])
    found_name, found_type = street_key(candidate.get("street") or candidate.get("road") or "")
    if expected_name != found_name or (expected_type and found_type and not expected_type & found_type):
        return "different_street"
    if not candidate.get("housenumber") or candidate.get("result_type") == "street":
        return "street_only"
    if house_parts(expected["house"]) != house_parts(str(candidate["housenumber"])):
        return "different_building"
    rank = candidate.get("rank") or {}
    if candidate.get("result_type") not in {"building", "amenity"} or rank.get("match_type") in {
        "match_by_street", "match_by_city", "interpolation", "interpolated",
    }:
        return "building_precision_not_confirmed"
    lat, lon = candidate.get("lat"), candidate.get("lon")
    if not (isinstance(lat, (int, float)) and isinstance(lon, (int, float))
            and -90 <= lat <= 90 and -180 <= lon <= 180):
        return "invalid_coordinates"
    return "exact"


def summarize_candidates(expected, candidates):
    accepted = []
    evidence = []
    for candidate in candidates:
        reason = evaluate(expected, candidate)
        record = {field: candidate[field] for field in (
            "formatted", "city", "town", "village", "hamlet", "suburb", "city_district", "locality",
            "street", "housenumber", "result_type", "lat", "lon", "place_id", "datasource", "state",
        ) if field in candidate}
        record["reason"] = reason
        evidence.append(record)
        if reason == "exact":
            accepted.append(record)
    if not accepted:
        priority = ("source_components_for_review", "region_not_confirmed", "invalid_coordinates",
                    "building_precision_not_confirmed", "different_building", "street_only",
                    "different_street", "different_locality", "city_only")
        reasons = {record["reason"] for record in evidence}
        return next((reason for reason in priority if reason in reasons), "nothing_found"), None, evidence
    first = accepted[0]
    if any(distance_m((first["lat"], first["lon"]), (other["lat"], other["lon"])) > 35
           for other in accepted[1:]):
        return "multiple_buildings", None, evidence
    return "exact", first, evidence


class ApiFailure(Exception):
    def __init__(self, status, stop=False):
        super().__init__(status)
        self.status = status
        self.stop = stop


request_lock = Lock()
next_request_time = 0.0


def wait_for_request_slot():
    global next_request_time
    while True:
        with request_lock:
            delay = next_request_time - time.monotonic()
            if delay <= 0:
                next_request_time = time.monotonic() + 0.25
                return
        time.sleep(delay)


def pause_requests(delay):
    global next_request_time
    with request_lock:
        next_request_time = max(next_request_time, time.monotonic() + delay)


def fetch_results(query, api_key):
    params = urlencode({"text": query, "format": "json", "lang": "ru", "limit": 5,
                        "filter": "countrycode:ru", "apiKey": api_key})
    for attempt in range(3):
        wait_for_request_slot()
        try:
            with urlopen(f"{API_URL}?{params}", timeout=15) as response:
                payload = json.load(response)
            results = payload.get("results") if isinstance(payload, dict) else None
            if not isinstance(results, list) or not all(isinstance(item, dict) for item in results):
                raise ApiFailure("invalid_api_response")
            return results
        except HTTPError as error:
            if error.code in {401, 402, 403}:
                raise ApiFailure(f"http_{error.code}", stop=True) from None
            if error.code == 429:
                if attempt == 2:
                    raise ApiFailure("http_429", stop=True) from None
                retry_after = error.headers.get("Retry-After", "")
                delay = int(retry_after) if retry_after.isdigit() else 2 ** (attempt + 1)
                if delay > 60:
                    raise ApiFailure("http_429", stop=True) from None
                pause_requests(delay)
            elif error.code >= 500 and attempt < 2:
                time.sleep(2 ** attempt)
            else:
                raise ApiFailure(f"http_{error.code}") from None
        except (OSError, ValueError):
            if attempt == 2:
                raise ApiFailure("connection_or_invalid_response") from None
            time.sleep(2 ** attempt)


def audit_row(row, api_key):
    expected = row["expected"]
    row["queries"] = []
    queries = [("original", row["address"])]
    if expected["simplified"] != row["address"]:
        queries.append(("simplified", expected["simplified"]))
    for label, query in queries:
        try:
            result = fetch_results(query, api_key)
        except ApiFailure as error:
            row["queries"].append({"stage": label, "text": query, "error": error.status})
            if error.stop:
                row["status"] = "api_error"
                row["reason"] = error.status
                return True
            continue
        reason, point, evidence = summarize_candidates(expected, result)
        row["queries"].append({"stage": label, "text": query, "reason": reason, "candidates": evidence})
        if point:
            row["status"] = label
            row["point"] = point
            return False
    errors = [query["error"] for query in row["queries"] if "error" in query]
    row["status"] = "api_error" if errors else "unresolved"
    row["reason"] = errors[-1] if errors else row["queries"][-1]["reason"]
    return False


def compare_old(row, old):
    if row["status"] in {"api_error", "api_not_run"}:
        return "old_kept_api_error"
    if "point" not in row:
        different_building = any(query.get("reason") in {"different_building", "multiple_buildings"}
                                 for query in row.get("queries", []))
        return "building_conflict" if different_building else "old_kept_unconfirmed"
    new = row["point"]
    row["distance_m"] = round(distance_m((old["lat"], old["lon"]), (new["lat"], new["lon"])), 1)
    return "coordinate_conflict" if row["distance_m"] > 40 else "building_confirmed"


def audit(stage, api_key, output, retry_ids=None):
    coordinates = json.loads((SITE / "coordinates.json").read_text(encoding="utf-8"))
    rows = []
    for row_id, (region, name, address) in enumerate(read_catalog(), 1):
        if retry_ids is not None and row_id not in retry_ids:
            continue
        old = coordinates.get(str(row_id))
        if old is not None and old["address"] != address:
            raise ValueError(f"Исходный адрес изменился, строка {row_id}")
        if (stage == "missing" and old is not None) or (stage == "existing" and old is None):
            continue
        row = dict(id=row_id, name=name, address=address, expected=reference(row_id, region, address))
        if old is not None:
            row["old"] = old
        rows.append(row)

    stop_reason = None

    def process(row):
        nonlocal stop_reason
        if stop_reason:
            row["status"] = "api_not_run"
            row["reason"] = stop_reason
        elif audit_row(row, api_key):
            stop_reason = row["reason"]
        if "old" in row:
            row["comparison"] = compare_old(row, row["old"])

    if stage != "prepare":
        with ThreadPoolExecutor(max_workers=5) as pool:
            for index, _ in enumerate(pool.map(process, rows), 1):
                if index % 50 == 0:
                    print(f"Проверено {index} из {len(rows)} строк.", flush=True)

    summary = Counter(row.get("status", "prepared") for row in rows)
    reasons = Counter(row["reason"] for row in rows if row.get("status") == "unresolved")
    api_reasons = Counter(row["reason"] for row in rows if row.get("status") in {"api_error", "api_not_run"})
    comparisons = Counter(row["comparison"] for row in rows if "comparison" in row)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({
        "stage": stage, "counts": summary, "unresolved_reasons": reasons, "api_error_reasons": api_reasons,
        "existing_comparison": comparisons, "rows": rows,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Всего: {len(rows)}.")
    if stage == "missing":
        print(f"По исходному адресу: {summary['original']}. После упрощения дополнительно: {summary['simplified']}.")
        print(f"Без геокодированных точек: {len(rows) - summary['original'] - summary['simplified']}.")
    if comparisons:
        print(f"Сверка прежних меток: {dict(comparisons)}.")
    print(f"Не распознаны: {summary['unresolved']}. Ошибки API: {summary['api_error']}. "
          f"Запрос не выполнен после ошибки или лимита: {summary['api_not_run']}.")
    print(f"Причины среди обработанных адресов: {dict(reasons)}.")
    if api_reasons:
        print(f"Причины сбоев API: {dict(api_reasons)}.")
    for row in [row for row in rows if row.get("status") == "unresolved"][:6]:
        print(f"{row['id']} · {row['address']} · {row['reason']}")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=("prepare", "missing", "existing"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--retry-from", type=Path)
    args = parser.parse_args()
    api_key = os.environ.get("GEOAPIFY_API_KEY", "").strip()
    if args.stage != "prepare" and not api_key:
        parser.exit(2, "Отсутствует секрет GEOAPIFY_API_KEY. Запросы к сервису не выполнялись.\n")
    retry_ids = None
    if args.retry_from:
        previous = json.loads(args.retry_from.read_text(encoding="utf-8"))
        if previous["stage"] != args.stage:
            parser.error("The previous audit is for a different group.")
        retry_ids = {row["id"] for row in previous["rows"] if row["status"] in {"api_error", "api_not_run"}}
    audit(args.stage, api_key, args.output, retry_ids)


if __name__ == "__main__":
    main()
