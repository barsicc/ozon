"""Check the OSM footprints from the December review against the actual catalog."""
import csv
import hashlib
import json
import re
from collections import defaultdict

from shapely.geometry import Point, shape

from build import CATALOG, SITE, prepare_data


def check():
    expected_csv = "e01d34f7a0dfe890855c44913cb424405a2b123288c06c4b4fdd6a6c1a5b5567"
    assert hashlib.sha256(CATALOG.read_bytes()).hexdigest() == expected_csv
    rows = prepare_data()
    coordinates = json.loads((SITE / "coordinates.json").read_bytes())
    features = json.loads((SITE / "verified-buildings.geojson").read_bytes())["features"]
    reviewed = {int(i) for i, record in coordinates.items()
                if record.get("snapshot", "").startswith(("osm-api-202612", "geofabrik-south-261221"))}
    assert len(features) == len(reviewed) >= 112
    assert {f["id"] for f in features} == reviewed

    groups = defaultdict(list)
    missing = {}
    for row in rows:
        if "position" in row:
            groups[tuple(row["position"])].append(row["id"])
        else:
            missing[row["id"]] = (row["name"], row["address"])
    assert set(missing) <= {431}, missing
    assert sorted(g for g in groups.values() if len(g) > 1) == [[317, 319], [421, 422]]
    with (SITE / "UNRESOLVED.csv").open(encoding="utf-8", newline="") as stream:
        pending = list(csv.DictReader(stream))
    assert len(pending) == len(missing)
    assert {int(r["id"]): (r["name"], r["address"]) for r in pending} == missing
    assert all(r["reason"] and r["next_step"] for r in pending)

    points = {pos: Point(*pos[::-1]) for pos in groups}
    for feature in features:
        i, props = feature["id"], feature["properties"]
        record = coordinates[str(i)]
        assert record["source"] == "https://www.openstreetmap.org/" + props["osm"], i
        assert record["osmVersion"] == props["version"] and record["verification"], i
        polygon = shape(feature["geometry"])
        assert polygon.is_valid and polygon.geom_type in ("Polygon", "MultiPolygon"), i
        pos = tuple(rows[i - 1]["position"])
        assert polygon.contains(points[pos]), i
        assert all(other == pos or not polygon.covers(pt) for other, pt in points.items()), i

    oblast = sum(bool(re.search(r"московская обл|,\s*мо\s*,", r["address"], re.I))
                 for r in rows[:262])
    assert oblast == 66
    print(f"Москва {262 - oblast}/196, МО {oblast}/66. Россия {len(coordinates)}/{len(rows)}. "
          f"Меток {len(groups)}, проверено контуров {len(features)}, без точки {len(missing)}.")


if __name__ == "__main__":
    check()
