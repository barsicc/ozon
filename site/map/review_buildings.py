"""Read primary public sources for warehouse building verification."""
from argparse import ArgumentParser
import base64
from concurrent.futures import ThreadPoolExecutor
import gzip
import json
from pathlib import Path
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import xml.etree.ElementTree as ET

from build import SITE, read_catalog
from spb_addresses import SNAPSHOT, find_addresses
from check_geoapify import normalize, reference, street_key

OSM = "https://api.openstreetmap.org/api/0.6"
SPB = "https://gis.iac.spb.ru/arcgis/rest/services/EAS_SERVICE/EAS_SERVICE_WGS84/MapServer/3"
EXTRA_WAYS = {44062291, 109831984, 375901139, 93097547, 392994751, 54842621, 25107551, 506446428,
              73027277, 965622842, 1550239945, 1509139038, 149295144, 53168330, 414351600, 288106740,
              907262692, 164928304, 136194361, 308320784, 192940378, 192940377, 41658373, 1103771223,
              249861617, 728773124, 153616318, 77487285, 168297836}
EXTRA_RELATIONS = {21022396, 13250557, 17008523, 3288248, 13291508}
EXTRA_NODES = {11155895334, 12199052559, 7480016689, 11071758616, 5329318626}
FOLLOWUP_WAYS = {125079756, 504287324, 767318634, 895336445, 1293516926, 389700366,
                 131769194, 182490596, 115932943, 331986462}
FOLLOWUP_RELATIONS = {5426297, 19478945, 6344344, 19714848, 2013934, 21141060, 21022396}
FOLLOWUP_WAYS.update({29984789, 31005780, 1194961051, 1364949847, 79549716})


def fetch(url, params=None, timeout=30):
    if params:
        url += "?" + urlencode(params)
    req = Request(url, headers={"User-Agent": "OzonWarehouseMap/1.0 (https://github.com/barsicc/ozon)"})
    with urlopen(req, timeout=timeout) as response:
        return response.read()


def source_rows(audit_file):
    old = json.loads((SITE / "coordinates.json").read_text(encoding="utf-8"))
    audit = {}
    if audit_file is not None:
        audit = {row["id"]: row for row in json.loads(audit_file.read_text(encoding="utf-8"))["rows"]}
    for index, (region, name, address) in enumerate(read_catalog(), 1):
        if str(index) not in old:
            yield {
                "id": index, "region": region, "address": address, "name": name,
                "reference": reference(index, region, address),
                "candidates": [
                    c for q in audit.get(index, {}).get("queries", []) for c in q.get("candidates", [])
                ],
            }


def osm_object(candidate):
    if candidate.get("datasource", {}).get("sourcename") != "openstreetmap":
        return None
    data = bytes.fromhex(candidate["place_id"])
    path = re.search(rb"openstreetmap:address:(way|node|relation)/(\d+)", data)
    if path:
        return path[1].decode("ascii"), int(path[2])
    if len(data) >= 31 and data[21:23] == bytes.fromhex("f901") and data[20] in (1, 2, 3):
        return {1: "relation", 2: "way", 3: "node"}[data[20]], int.from_bytes(data[23:31], "little")
    return None


def batches(values, size=75):
    values = sorted(values)
    for offset in range(0, len(values), size):
        yield values[offset:offset + size]


def load_osm(path, params=None):
    try:
        return ET.fromstring(fetch(OSM + path, params))
    except (OSError, ValueError, ET.ParseError) as error:
        print(f"OSM {path.split('?')[0]}: {type(error).__name__}", flush=True)
        return ET.Element("osm")


def vertex(node):
    """Deleted nodes and incomplete API responses cannot define a ring."""
    try:
        lon, lat = float(node.attrib["lon"]), float(node.attrib["lat"])
    except (KeyError, ValueError):
        return None
    if node.get("visible") == "false" or not (-180 <= lon <= 180 and -90 <= lat <= 90):
        return None
    return [lon, lat]


def osm_evidence(rows, *, followup=False):
    wanted = ({"way": FOLLOWUP_WAYS.copy(), "node": set(), "relation": FOLLOWUP_RELATIONS.copy()}
              if followup else {"way": set(EXTRA_WAYS), "node": set(EXTRA_NODES), "relation": set(EXTRA_RELATIONS)})
    associations = {}
    for row in rows:
        objects = set()
        for candidate in row["candidates"]:
            if candidate["reason"] in {"different_locality", "city_only", "region_not_confirmed"}:
                continue
            result = osm_object(candidate)
            if result and result[1] > 0:
                kind, identifier = result
                objects.add(f"{kind}/{identifier}")
                wanted[kind].add(identifier)
        associations[row["id"]] = sorted(objects)
    ways, nodes, relations = {}, {}, {}

    def add(root):
        for elm in root:
            if elm.tag == "way":
                ways[int(elm.attrib["id"])] = elm
            elif elm.tag == "node" and vertex(elm) is not None:
                nodes[int(elm.attrib["id"])] = elm
            elif elm.tag == "relation":
                relations[int(elm.attrib["id"])] = elm

    for batch in batches(wanted["way"], 40):
        add(load_osm("/ways", {"ways": ",".join(map(str, batch))}))
    for identifier in sorted(wanted["relation"]):
        add(load_osm(f"/relation/{identifier}/full"))
    members = {int(child.attrib["ref"]) for way in ways.values() for child in way.findall("nd")}
    for batch in batches((wanted["node"] | members) - nodes.keys(), 100):
        add(load_osm("/nodes", {"nodes": ",".join(map(str, batch))}))

    def tags(element):
        return {tag.attrib["k"]: tag.attrib["v"] for tag in element.findall("tag")
                if tag.attrib["k"].startswith("addr:") or tag.attrib["k"] in {"name", "brand", "type", "building", "shop", "amenity"}}

    def outline(way):
        refs = [int(nd.attrib["ref"]) for nd in way.findall("nd")]
        return [vertex(nodes[ref]) for ref in refs] if all(ref in nodes for ref in refs) else []

    features = {}
    for identifier, way in ways.items():
        features[f"way/{identifier}"] = {"tags": tags(way), "geometry": outline(way), "version": way.attrib["version"]}
    for identifier in wanted["node"] & nodes.keys():
        features[f"node/{identifier}"] = {"tags": tags(nodes[identifier]), "geometry": vertex(nodes[identifier]),
                                           "version": nodes[identifier].attrib["version"]}
    for identifier, relation in relations.items():
        features[f"relation/{identifier}"] = {
            "tags": tags(relation), "version": relation.attrib["version"],
            "members": [{"role": member.attrib["role"], "object": f"way/{member.attrib['ref']}"}
                        for member in relation.findall("member") if member.attrib["type"] == "way"],
        }
    print(f"OSM: {len(features)} объектов с тегами и геометрией.", flush=True)
    return {"rows": associations, "features": features}


def registry_evidence(rows, snapshot=None):
    city = [row for row in rows if row["region"].startswith("Ленинградская")
            and "Санкт-Петербург" in row["address"]]
    result = live_registry(city) if snapshot is None else {"url": SPB, "offline": True}
    incomplete = [row for row in city if not isinstance(result.get("rows", {}).get(row["id"]), list)
                  or not result["rows"][row["id"]]]
    if incomplete:
        print(f"ЕАС: {result.get('error', 'неполные данные')}. Сверка {len(incomplete)} строк со снимком 2023-08-08.")
        raw = snapshot.read_bytes() if snapshot else fetch(SNAPSHOT, timeout=60)
        result["directory"] = {"url": SNAPSHOT, "rows": find_addresses(incomplete, raw)}
    return result


def live_registry(rows):
    try:
        metadata = json.loads(fetch(SPB, {"f": "json"}))
    except (OSError, ValueError) as error:
        return {"error": type(error).__name__, "url": SPB}
    fields = [field["name"] for field in metadata.get("fields", [])]
    if not {"PADDRESS", "HOUSE"} <= set(fields):
        return {"error": "unexpected_schema", "url": SPB}
    print(f"Петербургский реестр: {metadata.get('name')}, поля {fields}", flush=True)

    def query(row):
        ref = row["reference"]
        street = street_key(ref["street"])[0]
        if not street and row["id"] == 321:
            street = ("6-я", "линия")
        number = re.search(r"\d+", ref["house"] or (row["address"].split("д.55")[-1] if row["id"] != 321 else "55"))
        if not street or not number:
            return []
        words = sorted(street, key=len, reverse=True)[:2]
        conditions = [f"UPPER(PADDRESS) LIKE '%{word.upper().replace(chr(39), chr(39) * 2)}%'" for word in words]
        conditions.append(f"HOUSE LIKE '{number[0]}%'")
        params = {"f": "json", "where": " AND ".join(conditions),
                  "outFields": ",".join(f for f in fields if f in {"PADDRESS", "HOUSE", "LITER", "КОРПУС", "ID_BUILDING_EAS"}), "outSR": 4326,
                  "returnGeometry": "true", "resultRecordCount": 60}
        try:
            result = json.loads(fetch(SPB + "/query", params, timeout=18))
        except (OSError, ValueError) as error:
            return {"error": type(error).__name__}
        if "error" in result:
            return {"error": result["error"]}
        return result.get("features", [])

    city_rows = [row for row in rows if row["region"].startswith("Ленинградская")]
    with ThreadPoolExecutor(max_workers=4) as pool:
        selected = dict(zip((row["id"] for row in city_rows), pool.map(query, city_rows)))
    print(f"Петербургский реестр: {sum(bool(v) and isinstance(v, list) for v in selected.values())} адресных запросов вернули данные.", flush=True)
    return {"url": SPB, "fields": fields, "rows": selected}


def nearby_south(rows):
    results = {}
    southern = ("Краснодарский", "Ростовская")
    for row in rows:
        if not row["region"].startswith(southern):
            continue
        ref = row["reference"]
        street = street_key(ref["street"])[0]
        candidates = [candidate for candidate in row["candidates"]
                      if street and street_key(candidate.get("street") or "")[0] == street
                      and normalize(ref["city"]) in normalize(candidate.get("formatted") or "")
                      and candidate.get("result_type") in {"building", "amenity"}
                      and isinstance(candidate.get("lat"), (int, float))
                      and isinstance(candidate.get("lon"), (int, float))]
        if not candidates:
            continue
        point = candidates[0]
        lon, lat = point["lon"], point["lat"]
        bounds = [lon - 0.0025, lat - 0.0016, lon + 0.0025, lat + 0.0016]
        root = load_osm("/map", {"bbox": ",".join(f"{coordinate:.6f}" for coordinate in bounds)})
        vertices = {node.attrib["id"]: xy for node in root.findall("node") if (xy := vertex(node))}
        shapes = []
        for way in root.findall("way"):
            tags = {tag.attrib["k"]: tag.attrib["v"] for tag in way.findall("tag")
                    if tag.attrib["k"].startswith("addr:") or tag.attrib["k"] in {"name", "building", "shop", "amenity"}}
            if not tags.get("building"):
                continue
            refs = [node.attrib["ref"] for node in way.findall("nd")]
            if len(refs) < 4 or refs[0] != refs[-1] or not all(ref in vertices for ref in refs):
                continue
            shapes.append({"id": f"way/{way.attrib['id']}", "version": way.attrib["version"],
                           "geometry": [vertices[ref] for ref in refs], "tags": tags})
        results[row["id"]] = {"bounds": bounds, "shapes": shapes}
    print(f"OSM: окрестности {len(results)} южных адресов.", flush=True)
    return {"url": OSM + "/map", "rows": results}


def main():
    parser = ArgumentParser(description=__doc__)
    sources = {"osm": osm_evidence, "registry": registry_evidence, "south-nearby": nearby_south,
               "followup": lambda rows: osm_evidence([], followup=True)}
    parser.add_argument("source", choices=sources)
    parser.add_argument("audit", type=Path, nargs="?")
    parser.add_argument("--directory", type=Path, help="Local copy of building_20230808.csv for offline review")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.source in {"osm", "south-nearby"} and not args.audit:
        parser.error("Provide the original audit JSON for this source")
    rows = list(source_rows(args.audit))
    evidence = registry_evidence(rows, args.directory) if args.source == "registry" else sources[args.source](rows)
    payload = json.dumps(evidence, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    args.output.write_bytes(payload)
    encoded = base64.b64encode(gzip.compress(payload)).decode("ascii")
    for offset in range(0, len(encoded), 12000):
        print(f"AUDIT_GZIP {offset // 12000:03d} {encoded[offset:offset + 12000]}")


if __name__ == "__main__":
    main()
