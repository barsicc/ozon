"""Read the pinned address directory when the EAS web service is unavailable.

This is evidence for manual review only. The CSV supplies no coordinates.
"""
import csv
from collections import defaultdict
from hashlib import sha256
from io import StringIO
import re

from check_geoapify import house_parts, normalize, street_key

SNAPSHOT = ("https://raw.githubusercontent.com/ludanekrasova/SPb-Address-Correction/"
            "3d34da8bcc87a84d680a384473f6e9540cff1380/data/building_20230808.csv")
DIGEST = "4297bd88ec6fc423439f706deca04843f2ca79c3e2c250af09073c5076678ba2"


def find_addresses(rows, raw):
    if sha256(raw).hexdigest() != DIGEST:
        raise ValueError("Изменился снимок адресного справочника Петербурга")
    index = defaultdict(list)
    for record in csv.DictReader(StringIO(raw.decode("utf-8-sig"))):
        if record["is_actual"] != "True":
            continue
        index[normalize(record["house"])].append(record)

    matches = {}
    for row in rows:
        ref = row["reference"]
        number = house_parts(ref["house"])
        words = set(street_key(ref["street"])[0]) - {"г"}
        if row["id"] == 265:
            words, number = {"обуховской", "обороны"}, ("295", (("л", "ас"),))
        if not number or not words:
            continue
        # Return alternatives, including different letters and structures.
        # Avoid matching e.g. the district in place of the street.
        found = []
        for record in index[number[0]]:
            street = record["full_address"].split(", дом ")[0].split(",")[-1]
            name, kind = street_key(street)
            expected_kind = street_key(ref["street"])[1]
            if expected_kind and kind and not expected_kind.intersection(kind):
                continue
            if not words.issubset(name):
                continue
            components = [(label, re.sub(r"\.0$", "", normalize(record[key])))
                          for label, key in (("к", "corpus"), ("с", "build_number"), ("л", "liter"))
                          if record[key]]
            found.append({"id": record["id"], "address": record["full_address"],
                          "type": record["type"], "sameNumber": tuple(sorted(components)) == number[1]})
        matches[row["id"]] = found
    return matches
