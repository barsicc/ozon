"""Compare the industrial block around 51/11 with independently detected roof outlines.

The Microsoft data is only supporting evidence. It does not identify addresses
or tenants and is never used to assign a warehouse position automatically.
"""
import csv
import gzip
import io
import json
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import urlopen

INDEX = "https://bfppub.blob.core.windows.net/%24web/2026-11-12/dataset-links.csv"
TILE = "120133330"  # zoom 9, Nizhny Novgorod
BOUNDS = (43.9138, 56.2786, 43.9166, 56.2802)


def main():
    with urlopen(INDEX, timeout=60) as response:
        reader = csv.DictReader(io.TextIOWrapper(response, encoding="utf-8-sig"))
        links = [row["Url"] for row in reader if row["QuadKey"] == TILE]
    if not links:
        raise ValueError(f"No data for {TILE}")
    print("Microsoft Global ML Building Footprints, https://cdla.dev/permissive-2-0/")
    print(Path(__file__).with_name("CDLA-Permissive-2.0.txt").read_text(encoding="utf-8"))
    west, south, east, north = BOUNDS
    for link in links:
        url = urlsplit(link)
        if url.scheme != "https" or url.hostname not in {
            "bfppub.blob.core.windows.net", "minedbuildings.z5.web.core.windows.net",
            "minedbuildings.blob.core.windows.net", "bfppub.z5.web.core.windows.net",
        }:
            raise ValueError(f"Unexpected footprint host {url.hostname}")
        print(link)
        with urlopen(link, timeout=90) as response, gzip.GzipFile(fileobj=response) as stream:
            for line in stream:
                if b"43.91" not in line:
                    continue
                feature = json.loads(line)
                ring = feature["geometry"]["coordinates"][0]
                if any(west < x < east and south < y < north for x, y in ring):
                    print("ROOF", json.dumps(ring, separators=(",", ":")))


if __name__ == "__main__":
    main()
