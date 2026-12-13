"""Find address-tagged building candidates in a current OSM regional extract."""
from argparse import ArgumentParser
import base64
from collections import defaultdict
import gzip
import json
from pathlib import Path
import re

import osmium
from shapely import from_wkb
from shapely.geometry import mapping

from build import SITE, read_catalog
from check_geoapify import house_parts, reference, street_key


DATASETS = {
    "moscow": ("Москва,", "https://download.bbbike.org/osm/bbbike/Moscow/Moscow.osm.pbf"),
    "petersburg": ("Ленинградская", "https://download.bbbike.org/osm/bbbike/SanktPetersburg/SanktPetersburg.osm.pbf"),
    "south": (("Краснодарский", "Ростовская"), "https://download.geofabrik.de/russia/south-fed-district-latest.osm.pbf"),
}


def base_number(house):
    match = re.search(r"\d+", house)
    return match[0] if match else ""


def index_references(region_prefix):
    points = json.loads((SITE / "coordinates.json").read_text(encoding="utf-8"))
    index = defaultdict(list)
    for identifier, (region, name, address) in enumerate(read_catalog(), 1):
        if str(identifier) in points or not region.startswith(region_prefix):
            continue
        ref = reference(identifier, region, address)
        key = street_key(ref["street"])[0], base_number(ref["house"])
        if all(key):
            index[key].append((identifier, ref["house"]))
    return index


class AddressReader(osmium.SimpleHandler):
    def __init__(self, index):
        super().__init__()
        self.index = index
        self.factory = osmium.geom.WKBFactory()
        self.candidates = defaultdict(list)

    def matches(self, obj):
        tags = obj.tags
        house = tags.get("addr:housenumber")
        street = tags.get("addr:street") or tags.get("addr:place")
        if not (house and street):
            return []
        return self.index.get((street_key(street)[0], base_number(house)), [])

    def save(self, obj, matches, kind, identifier, lat, lon, geometry=None):
        tags = {tag.k: tag.v for tag in obj.tags if tag.k.startswith("addr:")
                or tag.k in {"name", "brand", "type", "building", "shop", "amenity"}}
        house = house_parts(tags["addr:housenumber"])
        result = {
            "id": f"{kind}/{identifier}", "lat": lat, "lon": lon,
            "version": obj.version, "geometry": geometry, "tags": tags,
        }
        for row_id, expected in matches:
            self.candidates[row_id].append({**result, "fullNumber": house is not None and house == house_parts(expected)})

    def node(self, obj):
        matches = self.matches(obj)
        if matches and obj.location.valid():
            self.save(obj, matches, "node", obj.id, obj.location.lat, obj.location.lon)

    def area(self, obj):
        matches = self.matches(obj)
        if not matches or not obj.tags.get("building"):
            return
        try:
            polygon = from_wkb(self.factory.create_multipolygon(obj))
        except (RuntimeError, ValueError):
            return
        if not polygon.is_valid or polygon.is_empty:
            return
        point = polygon.representative_point()
        outline = polygon.simplify(0.000002, preserve_topology=True)
        self.save(obj, matches, "way" if obj.from_way() else "relation", obj.orig_id(),
                  point.y, point.x, mapping(outline))


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("region", choices=DATASETS)
    parser.add_argument("pbf", type=Path)
    args = parser.parse_args()
    prefixes, url = DATASETS[args.region]
    index = index_references(prefixes)
    handler = AddressReader(index)
    handler.apply_file(str(args.pbf), locations=True, idx="flex_mem")
    rows = {
        row: sorted(candidates, key=lambda match: (not match["fullNumber"], not match["geometry"], match["id"]))[:24]
        for row, candidates in handler.candidates.items()
    }
    print(f"{args.region}: {len(rows)} строк со сведениями об адресных объектах.", flush=True)
    data = json.dumps({"source": url, "rows": rows}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    encoded = base64.b64encode(gzip.compress(data)).decode("ascii")
    for offset in range(0, len(encoded), 12000):
        print(f"AUDIT_GZIP {offset // 12000:03d} {encoded[offset:offset + 12000]}")


if __name__ == "__main__":
    main()
