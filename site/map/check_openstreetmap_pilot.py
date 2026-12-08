"""Check five unresolved catalog addresses with structured OpenStreetMap search."""
from argparse import ArgumentParser
import json
from pathlib import Path
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from check_geoapify import summarize_candidates


def eligible_rows(rows):
    diverse, repeats, regions = [], [], set()
    for row in rows:
        expected = row["expected"]
        key = expected["region"] or expected["city"]
        if row.get("status") != "unresolved" or not expected["street"] or not expected["house"]:
            continue
        group = repeats if key in regions else diverse
        group.append(row)
        regions.add(key)
    return [*diverse, *repeats][:5]


def lookup(row):
    reference = row["expected"]
    query = {
        "street": f"{reference['house']} {reference['street']}",
        "city": reference["city"],
        "countrycodes": "ru",
        "format": "jsonv2",
        "addressdetails": 1,
        "accept-language": "ru",
        "limit": 5,
    }
    if reference["region"]:
        query["state"] = reference["region"]
    request = Request(
        "https://nominatim.openstreetmap.org/search?" + urlencode(query),
        headers={"User-Agent": "OzonWarehouseMap/1.0 (https://github.com/barsicc/ozon; five-address verification)"},
    )
    time.sleep(1.1)
    try:
        with urlopen(request, timeout=20) as response:
            payload = json.load(response)
    except HTTPError as error:
        return {"error": f"http_{error.code}"}
    except (OSError, ValueError):
        return {"error": "connection_or_response"}
    details = []
    for result in payload:
        address = result.get("address", {})
        preferred = result.get("category") in {"building", "amenity", "shop", "office"} or result.get("type") == "house"
        candidate = {field: address[field] for field in (
            "city", "town", "village", "hamlet", "suburb", "locality", "state", "region",
        ) if field in address}
        candidate.update(
            formatted=result.get("display_name", ""),
            street=address.get("road") or address.get("pedestrian"),
            housenumber=address.get("house_number"),
            result_type="building" if preferred else result.get("type"),
            lat=float(result["lat"]),
            lon=float(result["lon"]),
            place_id=result.get("place_id"),
            datasource={"name": "OpenStreetMap", "license": "ODbL 1.0",
                        "url": f"https://www.openstreetmap.org/{result.get('osm_type')}/{result.get('osm_id')}"},
        )
        details.append(candidate)
    reason, point, evidence = summarize_candidates(reference, details)
    return {"reason": reason, "point": point, "candidates": evidence}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("audit", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    audit = json.loads(args.audit.read_text(encoding="utf-8"))
    rows = eligible_rows(audit["rows"])
    if len(rows) != 5:
        raise ValueError(f"Need five unresolved addresses with complete references, found {len(rows)}")
    output = []
    for row in rows:
        result = lookup(row)
        item = {"id": row["id"], "name": row["name"], "address": row["address"], **result}
        output.append(item)
        details = result.get("point") or next(iter(result.get("candidates", [])), {})
        print(f"{row['id']} · {row['address']} · {result.get('reason') or result['error']} · {details.get('formatted', '')}")
    args.output.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
