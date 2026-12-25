// Only search keys are folded. Cards, storage, the clipboard and routes use the source record.
function fold(value) {
  return value.toLowerCase().replaceAll("ё", "е").trim().replace(/\s+/gu, " ");
}

const streetTypes = new Map([
  ["ш", "шоссе"], ["ул", "улица"], ["прт", "проспект"], ["пркт", "проспект"], ["пр", "проспект"],
  ["просп", "проспект"], ["прд", "проезд"], ["пер", "переулок"], ["наб", "набережная"],
  ["бр", "бульвар"], ["бул", "бульвар"], ["пл", "площадь"], ["ал", "аллея"],
]);
const qualifiers = new Map([
  ["д", "дом"], ["дом", "дом"], ["зд", "здание"], ["здание", "здание"],
  ["вл", "владение"], ["влад", "владение"], ["влд", "владение"], ["владение", "владение"],
  ["к", "корпус"], ["корп", "корпус"], ["корпус", "корпус"],
  ["с", "строение"], ["стр", "строение"], ["строение", "строение"],
  ["лит", "литера"], ["литер", "литера"], ["литера", "литера"],
  ["пом", "помещение"], ["помещ", "помещение"], ["помещение", "помещение"], ["офис", "офис"],
]);

function tokenize(text) {
  return text.replace(/пр-к?т|пр-д|б-р/gu, (word) => word.replace("-", ""))
    .replace(/(?<!\p{L})лит(\p{L})(?!\p{L})/gu, "лит $1")
    .replace(/(\d)к$/u, "$1 к")
    .replace(/(\d)\s+([абвг])$/u, "$1$2")
    .match(/\d+(?:[а-яa-z]?[/-]\d+)*(?:[а-яa-z](?![\p{L}\d]|\s*\.?\s*\d))?|\p{L}+|\p{N}/gu) ?? [];
}

// Parse both queries and catalog rows. Never search inside a postcode. Keep compound
// numbers intact, including fractions, ranges and suffixes such as the А in 7к2А.
function parse(text) {
  const tokens = tokenize(text);
  const words = [];
  const numbers = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    let value = token;
    let kind = qualifiers.get(token);
    const next = tokens[i + 1] ?? "";
    if (kind && (/^\d/u.test(next) || (next.length === 1 && ["литера", "корпус", "строение"].includes(kind)))) {
      value = tokens[++i];
    } else if (/^\d/u.test(token)) {
      if (/^\d{6,}$/u.test(token)) kind = "индекс";
      else if (tokens[i - 1] === "округ") kind = "округ";
      else if (next.startsWith("этаж")) kind = "этаж";
      else if (/^(я|й|е|ая|ый|летия|лет|км)$/u.test(next)) kind = "улица";
    } else {
      words.push(token);
      continue;
    }
    numbers.push({ kind, value });
  }
  return { words, numbers };
}

function indexWarehouse(warehouse) {
  const name = fold(warehouse.name);
  const address = fold(warehouse.address);
  const { words, numbers } = parse(address);
  // Multiple unlabelled numbers (e.g. "ш,19,1") are useful hints but
  // insufficient to confirm a house. Never infer one from a district or floor.
  const unlabelled = numbers.filter((number) => !number.kind);
  if (unlabelled.length > 1) {
    for (const number of unlabelled) number.kind = "уточнение";
  }
  const nameWords = tokenize(name);
  for (const value of nameWords) {
    if (/^\d/u.test(value)) numbers.push({ kind: "название", value });
  }
  const terms = new Set([...nameWords, ...words, ...tokenize(fold(warehouse.region))]);
  for (const term of terms) {
    const expanded = streetTypes.get(term) ?? qualifiers.get(term);
    if (expanded) terms.add(expanded);
  }
  for (const { kind } of numbers) if (qualifiers.has(kind)) terms.add(kind);
  return { warehouse, name, address, numbers, terms, text: [...terms].join(" ") };
}

function numberScore(numbers, { kind, value, beforeUnit }) {
  let score = 0;
  for (const part of numbers) {
    if (beforeUnit && ["корпус", "литера", "помещение", "офис", "округ", "этаж", "уточнение"].includes(part.kind)) continue;
    if (kind && part.kind !== kind && !(kind === "дом" && !part.kind)) continue;
    if (part.value === value) {
      // A bare number may refer to a street or a unit. Prefer the actual building.
      if (kind || !part.kind || ["дом", "владение", "здание", "название"].includes(part.kind)) return 3;
      score = Math.max(score, 2);
    } else if (!kind && part.kind !== "индекс" && part.value.includes(value)) {
      score = Math.max(score, 1);
    }
  }
  return score;
}

function wordScore(entry, { term, expanded }) {
  if (entry.terms.has(expanded)) return 3;
  if (!entry.text.includes(term)) return 0;
  for (const candidate of entry.terms) if (candidate.startsWith(term)) return 2;
  return 1;
}

export function createSearch(warehouses) {
  const entries = warehouses.map(indexWarehouse);
  const seen = new Set();
  const shared = new Set();
  for (const { address, warehouse } of entries) {
    const key = warehouse.position?.join(",") ?? address;
    if (seen.has(key)) shared.add(key);
    seen.add(key);
  }

  return (input, region) => {
    const query = fold(input);
    const { words, numbers } = parse(query);
    const terms = words.map((word) => {
      const expanded = streetTypes.get(word) ?? qualifiers.get(word) ?? word;
      // A trailing abbreviation can also be the start of a name ("Москва с…").
      const typing = query.endsWith(word) && !numbers.length;
      return { term: typing ? word : expanded, expanded };
    });
    for (const [i, number] of numbers.entries()) {
      number.beforeUnit = !number.kind && ["корпус", "строение", "литера"].includes(numbers[i + 1]?.kind);
    }
    const matches = [];
    candidates: for (const entry of entries) {
      const { warehouse, name, address } = entry;
      if (region && warehouse.region !== region) continue;
      const exact = query === name || query === address;
      let score = 0;
      let partial = false;
      if (!exact) {
        for (const term of terms) {
          const points = wordScore(entry, term);
          if (!points) continue candidates;
          score += points;
        }
        for (const number of numbers) {
          const points = numberScore(entry.numbers, number);
          if (!points) continue candidates;
          if (points < 3) partial = true;
          score += points;
        }
      }
      matches.push({ warehouse, score, partial, exact });
    }
    matches.sort((a, b) => b.exact - a.exact || a.partial - b.partial || b.score - a.score);
    const first = matches[0];
    const unique = Boolean(first?.exact && !matches[1]?.exact);
    const autoSelect = unique && (query === fold(first.warehouse.name)
      || !shared.has(first.warehouse.position?.join(",") ?? query));
    return { matches, autoSelect };
  };
}
