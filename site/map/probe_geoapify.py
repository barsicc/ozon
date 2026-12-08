"""Test one real request and read the provider's published geocoding/storage terms."""
from html.parser import HTMLParser
import os
import re
import time
from urllib.request import urlopen

from check_geoapify import ApiFailure, fetch_results, read_catalog

PAGES = (
    "https://www.geoapify.com/geocoding-api/",
    "https://www.geoapify.com/terms-and-conditions/",
)


class PageText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.visible = []
        self.skip = False

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style"}:
            self.skip = True

    def handle_endtag(self, tag):
        if tag in {"script", "style"}:
            self.skip = False

    def handle_data(self, data):
        if not self.skip:
            self.visible.append(data.strip())


for url in PAGES:
    try:
        with urlopen(url, timeout=12) as response:
            parser = PageText()
            parser.feed(response.read().decode("utf-8", errors="replace"))
    except (OSError, ValueError):
        print(f"Условия: {url} · страница недоступна")
        continue
    text = " ".join(" ".join(parser.visible).split())
    excerpts = re.findall(
        r".{0,85}(?:stor(?:e|ing|age) (?:the |our |geocod|your |API |result)|"
        r"cach(?:e|ing) (?:the |our |geocod|your |API |result)|"
        r"redistribut|attribution).{0,140}", text, flags=re.I,
    )
    for excerpt in excerpts[:12]:
        print(f"Условия: {url} · {excerpt.strip()}")

key = os.environ.get("GEOAPIFY_API_KEY", "").strip()
if not key:
    raise SystemExit("Секрет GEOAPIFY_API_KEY недоступен.")
started = time.monotonic()
try:
    results = fetch_results(read_catalog()[18][2], key)
except ApiFailure as error:
    raise SystemExit(f"Geoapify: {error.status}, {time.monotonic() - started:.1f} c.") from None
print(f"Geoapify: {len(results)} результатов за {time.monotonic() - started:.1f} c.")
for candidate in results:
    print({name: candidate.get(name) for name in ("result_type", "city", "street", "housenumber", "datasource")})
