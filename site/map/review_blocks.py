"""Small OSM neighbourhoods for manual comparison with the loading diagrams.

The boxes are search windows, never warehouse positions. No geocoder required.
"""
import json
import time

from review_buildings import load_osm, vertex

# Catalogue id -> west, south, east, north. Keep only the relevant city blocks.
BLOCKS = {
    38: (37.522, 55.640, 37.527, 55.643),
    47: (37.540, 55.777, 37.544, 55.779),
    53: (37.302, 55.663, 37.310, 55.668),
    65: (37.596, 55.635, 37.601, 55.638),
    175: (37.602, 55.874, 37.608, 55.878),
    176: (37.609, 55.539, 37.615, 55.542),
    203: (37.709, 55.540, 37.719, 55.545),
    210: (37.102, 55.818, 37.123, 55.828),
    224: (37.884, 55.748, 37.891, 55.752),
    236: (37.962, 55.724, 37.968, 55.727),
    250: (37.861, 55.936, 37.866, 55.939),
    251: (38.027, 55.748, 38.031, 55.751),
    252: (37.763, 55.427, 37.772, 55.446),
    254: (37.865, 55.982, 37.882, 55.993),
    286: (30.068, 59.731, 30.076, 59.734),
    299: (30.383, 59.926, 30.387, 59.928),
    318: (30.435, 60.007, 30.441, 60.010),
    336: (30.393, 60.065, 30.400, 60.068),
    337: (30.407, 60.071, 30.421, 60.078),
    348: (30.339, 60.069, 30.350, 60.074),
    350: (30.316, 60.063, 30.323, 60.067),
    431: (43.916, 56.276, 43.925, 56.282),
    448: (60.617, 56.900, 60.622, 56.903),
    467: (65.554, 57.137, 65.559, 57.140),
}


# Adjacent blocks and addresses with competing letters or building numbers.
SUPPLEMENT = {
    254: (37.855, 55.977, 37.868, 55.984),
    287: (30.301, 59.854, 30.306, 59.857),
    294: (30.305, 59.879, 30.314, 59.885),
    344: (30.247, 60.011, 30.255, 60.015),
    353: (30.345, 60.078, 30.390, 60.095),
    358: (38.910, 45.098, 38.916, 45.102),
    363: (39.009, 45.090, 39.016, 45.094),
    407: (39.715, 47.231, 39.721, 47.235),
    431: (43.906, 56.275, 43.919, 56.283),
}


def objects(root):
    nodes = {node.get("id"): vertex(node) for node in root.findall("node")}
    for element in root:
        kind = element.tag
        if kind not in {"way", "node", "relation"}:
            continue
        tags = {tag.get("k"): tag.get("v") for tag in element.findall("tag")
                if tag.get("k").startswith("addr:") or tag.get("k") in {
                    "building", "building:levels", "name", "brand", "shop", "amenity", "office"}}
        if kind == "node":
            geometry = nodes[element.get("id")]
            if not geometry or not tags:
                continue
        elif kind == "way":
            if not tags.get("building"):
                continue
            geometry = [nodes.get(nd.get("ref")) for nd in element.findall("nd")]
            if len(geometry) < 4 or None in geometry or geometry[0] != geometry[-1]:
                continue
        else:
            if not tags.get("building"):
                continue
            geometry = None  # Fetch the complete relation separately before use.
        yield {"id": f"{kind}/{element.get('id')}", "version": element.get("version"),
               "geometry": geometry, "tags": tags}


if __name__ == "__main__":
    import base64
    import gzip

    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--supplement", action="store_true")
    args = parser.parse_args()
    missing = []
    for row_id, bounds in (SUPPLEMENT if args.supplement else BLOCKS).items():
        root = load_osm("/map", {"bbox": ",".join(map(str, bounds))})
        results = list(objects(root))
        if not results:
            missing.append(row_id)
        data = json.dumps(results, ensure_ascii=False, separators=(",", ":")).encode()
        encoded = base64.b64encode(gzip.compress(data)).decode()
        for offset in range(0, len(encoded), 12000):
            print(f"BLOCK {row_id} {offset // 12000} {encoded[offset:offset+12000]}", flush=True)
        time.sleep(1.2)
    if missing:
        raise SystemExit(f"Нет объектов OSM для строк {missing}")
