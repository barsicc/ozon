"""Collect Ozon Job mini-warehouses from the visible Android lists."""

import argparse
import csv
import logging
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
import re
from statistics import median
import struct
import subprocess
import sys
import time
import xml.etree.ElementTree as ET


PACKAGE = "ru.ozon.hire"
REMOTE_XML = "/sdcard/ozon-warehouse-screen.xml"
BOUNDS = re.compile(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]")
COUNT = re.compile(r"([\d\s]+)\s+объект(?:а|ов)?", re.I)
RATE = re.compile(r"₽\s*/")
ADDRESS = re.compile(
    r"\b\d{6}\b|\b(?:г|ул|д|пос|пгт|мкр|пер|пр-кт|пр-т|ш|б-р)\.?\s|"
    r"\b(?:улица|шоссе|проспект|область|район|территория|здание|корпус)\b", re.I
)
TYPE = re.compile(
    r"(?:мини[\s-]+)?(?:склад|сц|сортировочный центр)|"
    r"(?:крупный|обычный) склад|(?:производственно-)?сортировочный центр|"
    r"распределительный центр|рфц|рц|фф|фулфилмент(?:-центр)?|"
    r"кросс[\s-]*док|дарк[\s-]*стор|dark\s*store|ozon fresh", re.I
)
CARD_BADGES = {"бонус друга", "есть обеды", "высокий тариф", "записаться", "о складе", "выдаем велосипед"}
READY = {"Собран", "Пусто"}
REGION_FIELDS = (
    "Регион", "Статус", "Счётчик в списке складов", "Адресов мини-складов собрано",
    "Примечание", "Позиций в меню выбора региона",
)
CATALOG_FIELDS = ("Регион", "Название склада", "Адрес")


def normal(text):
    return " ".join(text.split()).casefold().replace("ё", "е").translate(str.maketrans("‑–—", "---"))


def count_of(text):
    match = COUNT.fullmatch(" ".join(text.split()))
    return int(re.sub(r"\D", "", match[1])) if match else None


def is_address(text):
    return ADDRESS.search(text) and any(character.isdigit() for character in text)


def card_fields(labels):
    rate = next((i for i, text in enumerate(labels) if RATE.search(text)), None)
    category = next((i for i, text in enumerate(labels) if TYPE.fullmatch(normal(text))), None)
    anchor = rate if rate is not None else category
    if not anchor:
        return None
    name = next((text for text in reversed(labels[:anchor]) if normal(text) not in CARD_BADGES), "")
    if not any(character.isalpha() for character in name):
        return None
    kind = labels[category] if category is not None else ""
    card_labels = labels[anchor + 1:]
    location = next((text for text in card_labels if is_address(text)), "")
    if not location:
        route = next((i for i, text in enumerate(card_labels) if normal(text).startswith("построить маршрут")), 0)
        if route:
            candidate = card_labels[route - 1]
            if (re.search(r"[а-яА-ЯёЁ]{2,}", candidate) and not TYPE.fullmatch(normal(candidate))
                    and not RATE.search(candidate) and not re.fullmatch(r"[\d.,\s]+(?:км|м)", normal(candidate))):
                location = candidate
    return name, kind, location


def box(node):
    match = BOUNDS.fullmatch(node.get("bounds", ""))
    return tuple(map(int, match.groups())) if match else (0, 0, 0, 0)


def inside(bounds, area):
    left, top, right, bottom = bounds
    return right > left and bottom > top and area[1] <= (top + bottom) // 2 < area[3]


def display_text(node):
    return (node.get("text") or node.get("content-desc") or "").strip()


class Screen:
    def __init__(self, xml):
        root = ET.fromstring(xml)
        self.nodes = [node for node in root.iter("node") if node.get("package") == PACKAGE]
        if not self.nodes:
            raise ValueError("Открой Ozon Job и оставь телефон разблокированным.")
        self.area = box(self.nodes[0])
        self.parents = {child: parent for parent in root.iter() for child in parent}

    def find(self, *labels):
        return next((node for node in self.nodes if normal(display_text(node)) in labels
                     and inside(box(node), self.area)), None)

    def in_picker(self):
        return self.find("выбор региона", "выбор регионов") is not None


class Phone:
    def __init__(self, executable, fast=False):
        self.executable = executable
        self.reader = None
        if fast:
            try:
                import uiautomator2
            except ImportError as error:
                raise RuntimeError("Установи на ПК: python -m pip install uiautomator2") from error
            serial = self.adb("get-serialno").decode().strip()
            self.reader = uiautomator2.connect_usb(serial)

    def adb(self, *args):
        result = subprocess.run([str(self.executable), *map(str, args)], capture_output=True, timeout=30)
        if result.returncode:
            raise RuntimeError((result.stderr or result.stdout).decode("utf-8", "replace").strip())
        return result.stdout

    def screen(self):
        if self.reader is not None:
            try:
                xml = self.reader.dump_hierarchy()
            except Exception as error:
                raise RuntimeError(f"Android не передал экран: {error}") from error
            return Screen(xml)
        for _ in range(3):
            output = self.adb("shell", "uiautomator", "dump", REMOTE_XML)
            if b"UI hierchary dumped to:" in output or b"UI hierarchy dumped to:" in output:
                return Screen(self.adb("exec-out", "cat", REMOTE_XML))
            time.sleep(0.4)
        raise RuntimeError(output.decode("utf-8", "replace").strip() or "Android не выгрузил экран.")

    def tap(self, bounds, delay=0.45):
        left, top, right, bottom = bounds
        self.adb("shell", "input", "tap", (left + right) // 2, (top + bottom) // 2)
        time.sleep(delay)

    def scroll(self, area, down, fraction=0.53):
        left, top, right, bottom = area
        x = (left + right) // 2
        a = top + round((bottom - top) * (0.5 + fraction / 2))
        b = top + round((bottom - top) * (0.5 - fraction / 2))
        start, end = (a, b) if down else (b, a)
        self.adb("shell", "input", "swipe", x, start, x, end, 550)
        time.sleep(0.25)

    def back(self):
        self.adb("shell", "input", "keyevent", 4)
        time.sleep(0.6)

    def checkbox_pixels(self):
        return self.adb("exec-out", "screencap")


def blue_checkbox(frame, target, screen_width):
    if len(frame) < 16:
        raise ValueError("Android не вернул снимок для проверки галочки.")
    width, height, pixel_format = struct.unpack_from("<III", frame)
    channels = {1: 4, 2: 4, 3: 3, 5: 4}.get(pixel_format)
    if channels is None or width != screen_width or height <= 0:
        raise ValueError("Не удалось сопоставить снимок экрана с положением галочки.")
    pixels = len(frame) - width * height * channels
    if pixels not in (12, 16):
        raise ValueError("Не удалось прочитать снимок для проверки галочки.")
    x = (target[0] + target[2]) // 2
    y = (target[1] + target[3]) // 2
    radius = max(4, round(width * 0.024))
    blue = total = 0
    for row in range(max(0, y - radius), min(height, y + radius + 1), 2):
        for column in range(max(0, x - radius), min(width, x + radius + 1), 2):
            offset = pixels + (row * width + column) * channels
            red, green, color_blue = frame[offset:offset + 3]
            if pixel_format == 5:
                red, color_blue = color_blue, red
            blue += color_blue >= 145 and color_blue - red >= 60 and color_blue - green >= 35
            total += 1
    return total > 0 and blue / total >= 0.16


@dataclass(frozen=True)
class WarehouseView:
    region: str
    count: int | None
    open_picker: tuple
    area: tuple
    empty: bool
    cards: tuple

    def position(self):
        return tuple((name, location) for name, _, _, location in self.cards)

    def card_step(self):
        _, top, _, bottom = self.area
        height = bottom - top
        boxes = sorted((card[3] for card in self.cards), key=lambda bounds: bounds[1])
        # A clipped first row would underestimate the distance to the next card.
        pitches = [following[1] - current[1] for current, following in zip(boxes, boxes[1:])
                   if top < current[1] < following[1] < bottom]
        sizes = [b[3] - b[1] for b in boxes if top < b[1] < b[3] < bottom]
        return min(0.82, max(0.3, median(pitches or sizes) / height)) if pitches or sizes else 0.75


class WarehouseReadError(ValueError):
    pass


def warehouse_view(screen, expected=None):
    if screen.in_picker():
        raise ValueError("Открой список на вкладке «Склады».")
    left, top, right, bottom = screen.area
    height, width = bottom - top, right - left
    header = (left, top, right, top + round(height * 0.14))
    header_nodes = [node for node in screen.nodes if inside(box(node), header)]
    counters = [node for node in header_nodes if count_of(display_text(node)) is not None]
    counter = counters[0] if counters else None
    buttons = [node for node in header_nodes if node.get("clickable") == "true"
               and (box(node)[0] + box(node)[2]) / 2 > left + width * 0.81]
    if counter is not None:
        group = screen.parents.get(counter, list(header_nodes))
        titles = [node for node in group if box(node)[3] <= box(counter)[1] + 4
                  and display_text(node) and box(node)[0] < left + width * 0.75]
    else:
        titles = []
    if not titles:
        titles = [node for node in header_nodes if display_text(node)
                  and node.get("clickable") != "true"
                  and box(node)[0] < left + width * 0.75 and box(node)[2] > left + width * 0.36
                  and box(node)[1] < top + height * 0.09
                  and count_of(display_text(node)) is None]
    if expected and not any("," in display_text(node) for node in titles):
        expected_titles = [node for node in header_nodes if normal(display_text(node)) == expected
                           and box(node)[1] < top + height * 0.10
                           and (counter is None or box(node)[3] <= box(counter)[1] + 4)]
        titles = expected_titles or titles
    if not titles:
        raise ValueError("Не нашёл название региона в шапке списка «Склады».")
    title = max(titles, key=lambda node: len(display_text(node)))
    region = display_text(title)
    if buttons:
        picker = box(min(buttons, key=lambda node: abs(box(node)[1] - box(title)[1])))
    elif counter is not None or expected == normal(region) or screen.find("вид услуг") is not None:
        y = (box(title)[1] + box(counter if counter is not None else title)[3]) // 2
        x = left + round(width * 0.93)
        picker = (x - 1, y - 1, x + 1, y + 1)
    else:
        raise ValueError("Не нашёл значок выбора региона в шапке списка.")
    cards = []
    for node in screen.nodes:
        if node.get("clickable") != "true":
            continue
        labels = [child.get("text", "").strip() for child in node.findall("node") if child.get("text", "").strip()]
        fields = card_fields(labels)
        if fields:
            if not all(fields):
                nested = [display_text(child) for child in node.iter("node") if display_text(child)]
                if sum(TYPE.fullmatch(normal(text)) is not None for text in nested) <= 1:
                    expanded = card_fields(nested)
                    if expanded and expanded[0] == fields[0]:
                        fields = tuple(a or b for a, b in zip(fields, expanded))
                    if not all(fields):
                        logging.info("Неполная строка %s: %s", fields[0], nested)
            cards.append((*fields, box(node)))
    if not cards:
        # Some cards place the title, rate and address in nested accessibility groups.
        for category in (node for node in screen.nodes if TYPE.fullmatch(normal(node.get("text", "")))):
            parent = screen.parents.get(category)
            while parent is not None and box(parent)[3] - box(parent)[1] < height * 0.72:
                labels = [node.get("text", "").strip() for node in parent.iter("node") if node.get("text", "").strip()]
                if sum(TYPE.fullmatch(normal(text)) is not None for text in labels) > 1:
                    break
                fields = card_fields(labels)
                if fields and fields[1] and fields[2] and any(RATE.search(text) for text in labels):
                    cards.append((*fields, box(parent)))
                    break
                parent = screen.parents.get(parent)
    list_y = top + round(height * 0.19)
    for node in screen.nodes:
        if "HorizontalScrollView" in node.get("class", "") and (box(node)[1] - top) < height * 0.20:
            list_y = max(list_y, box(node)[3])
    area = (left, list_y, right, bottom - round(height * 0.10))
    return WarehouseView(region, count_of(display_text(counter)) if counter is not None else None,
                         picker, area, screen.find("ничего не нашли") is not None, tuple(cards))


@dataclass(frozen=True)
class RegionRow:
    name: str
    selected: bool | None
    target: tuple
    advertised: int
    name_target: tuple = ()
    visual_target: tuple = ()


@dataclass(frozen=True)
class PickerView:
    rows: dict
    area: tuple
    apply: tuple
    width: int


def picker_view(screen):
    title = screen.find("выбор региона", "выбор регионов")
    apply = screen.find("применить")
    if title is None or apply is None:
        raise ValueError("Не распознал экран «Выбор региона» и кнопку «Применить».")
    search = screen.find("найти")
    left, top, right, bottom = screen.area
    width, height = right - left, bottom - top
    area = (left, box(search if search is not None else title)[3], right,
            box(apply)[1] - round(height * 0.025))
    count_nodes = [node for node in screen.nodes if inside(box(node), area)
                   and count_of(display_text(node)) is not None]
    words = [node for node in screen.nodes if inside(box(node), area)
             and node.get("text", "").strip() and count_of(display_text(node)) is None]
    rows = {}
    for counter in count_nodes:
        cbox = box(counter)
        name_nodes = [node for node in words if box(node)[3] <= cbox[1] + 3
                      and 0 <= cbox[1] - box(node)[3] < height * 0.034
                      and abs(box(node)[0] - cbox[0]) < width * 0.05]
        if not name_nodes:
            continue
        name_node = max(name_nodes, key=lambda node: box(node)[3])
        name = display_text(name_node)
        if normal(name) in {"найти", "выбор региона", "выбор регионов", "применить"}:
            continue

        toggle = None
        current = screen.parents.get(counter)
        while current is not None and 0 < box(current)[3] - box(current)[1] < height * 0.16:
            descendants = list(current.iter("node"))
            if name_node in descendants and sum(count_of(display_text(n)) is not None for n in descendants) == 1:
                toggle = next((node for node in descendants if node.get("checkable") == "true"
                               or node.get("class", "").endswith("CheckBox")), None)
                if toggle is not None:
                    break
            current = screen.parents.get(current)
        y = (box(name_node)[1] + cbox[3]) // 2
        x = left + round(width * 0.927)
        visual_target = (x - 1, y - 1, x + 1, y + 1)
        if toggle is not None and inside(box(toggle), area):
            checked = toggle.get("checked")
            chosen = checked == "true" if checked in ("true", "false") else None
            target = box(toggle)
        else:
            chosen = None
            # The picker checkbox is aligned to the right of the region name and object count.
            target = visual_target
        key = normal(name)
        if key in rows:
            raise ValueError(f"В выборе региона показано несколько строк «{name}» с одинаковым названием.")
        rows[key] = RegionRow(name, chosen, target, count_of(display_text(counter)), box(name_node), visual_target)
    if not rows:
        raise ValueError("В выборе региона не распознаны строки с названиями и счётчиками объектов.")
    return PickerView(rows, area, box(apply), width)


def read_picker(phone):
    for attempt in range(8):
        try:
            return picker_view(phone.screen())
        except ValueError:
            if attempt == 7:
                raise
            time.sleep(0.35)


def open_picker(phone, view):
    phone.tap(view.open_picker, 0.7)
    try:
        return read_picker(phone)
    except ValueError:
        screen = phone.screen()
        if screen.in_picker():
            return read_picker(phone)
        current = warehouse_view(screen, expected=normal(view.region))
        if region_keys(current.region) != region_keys(view.region):
            raise
        phone.tap(current.open_picker, 0.7)
        return read_picker(phone)


def leave_picker(phone, screen):
    title = screen.find("выбор региона", "выбор регионов")
    if title is None:
        return screen
    left, top, right, bottom = screen.area
    y = (box(title)[1] + box(title)[3]) // 2
    leading = [node for node in screen.nodes if node.get("clickable") == "true"
               and box(node)[2] < left + (right - left) * 0.22 and box(node)[1] <= y <= box(node)[3]]
    x = left + round((right - left) * 0.07)
    target = box(leading[0]) if leading else (x - 1, y - 1, x + 1, y + 1)
    phone.tap(target, 0.65)
    updated = phone.screen()
    if updated.in_picker():
        phone.back()
        updated = phone.screen()
    if updated.in_picker():
        raise ValueError("Экран выбора региона остался открыт после нажатия стрелки «Назад».")
    return updated


def observed_rows(phone, picker, read_checks):
    if not read_checks or all(row.selected is not None for row in picker.rows.values()):
        return picker.rows
    frame = phone.checkbox_pixels()
    return {key: row if row.selected is not None else replace(
        row, selected=blue_checkbox(frame, row.visual_target, picker.width)
    ) for key, row in picker.rows.items()}


def list_regions(phone, picker, read_checks=False):
    # Start at the top even if Android restored a previous scroll position.
    stable = 0
    for _ in range(100):
        phone.scroll(picker.area, down=False)
        updated = read_picker(phone)
        stable = stable + 1 if tuple(updated.rows) == tuple(picker.rows) else 0
        picker = updated
        if stable == 2:
            break
    else:
        raise ValueError("Не удалось подтвердить начало списка регионов.")

    found = dict(observed_rows(phone, picker, read_checks))
    stable = 0
    for _ in range(100):
        phone.scroll(picker.area, down=True)
        updated = read_picker(phone)
        if not picker.rows.keys() & updated.rows.keys():
            raise ValueError("При подсчёте страниц списка регионов пропущен участок. Запусти сбор заново.")
        if any(key in found and found[key].advertised != row.advertised for key, row in updated.rows.items()):
            raise ValueError("Позиции в списке регионов изменились во время подсчёта. Запусти сбор заново.")
        stable = stable + 1 if tuple(updated.rows) == tuple(picker.rows) else 0
        found.update(observed_rows(phone, updated, read_checks))
        picker = updated
        if stable == 2:
            return found, picker
    raise ValueError("Не удалось подтвердить конец списка регионов.")


def find_region(phone, picker, region, order):
    direction = order[region] > min(order.get(key, len(order)) for key in picker.rows)
    stable = 0
    turned = False
    for _ in range(135):
        if region in picker.rows:
            return picker
        phone.scroll(picker.area, down=direction)
        updated = read_picker(phone)
        stable = stable + 1 if tuple(updated.rows) == tuple(picker.rows) else 0
        picker = updated
        if stable == 2:
            if turned:
                break
            turned, direction, stable = True, not direction, 0
    raise ValueError(f"В списке выбора не удалось снова найти «{region}».")


def toggle_region(phone, picker, region, selected, order):
    picker = find_region(phone, picker, region, order)
    row = picker.rows[region]

    def state(picker):
        current = picker.rows[region]
        if current.selected is not None:
            return current.selected
        return blue_checkbox(phone.checkbox_pixels(), current.visual_target, picker.width)

    if state(picker) is selected:
        return picker
    for target_attr in ("target", "name_target"):
        row = picker.rows[region]
        phone.tap(getattr(row, target_attr))
        picker = find_region(phone, read_picker(phone), region, order)
        if state(picker) is selected:
            return picker
    action = "поставилась" if selected else "снялась"
    raise ValueError(f"У региона «{row.name}» галочка не {action} после двух попыток.")


def region_keys(title):
    return {normal(part) for part in title.split(",") if part.strip()}


def wait_for_region(phone, region, known=None):
    confirmed = None
    observed = ""
    for _ in range(16):
        try:
            screen = phone.screen()
            view = warehouse_view(screen, expected=region)
        except ValueError as error:
            observed, confirmed = str(error), None
        else:
            observed = f"в шапке «{view.region}»"
            members = region_keys(view.region)
            if region in members and (known is None or members <= known.keys()):
                if (confirmed is not None and region_keys(confirmed.region) == members
                        and view.count is not None and view.count == confirmed.count and (view.cards or view.empty)):
                    return view
                confirmed = view
            else:
                confirmed = None
        time.sleep(0.45)
    if confirmed is not None:
        return confirmed
    raise ValueError(f"Не подтвердился выбор региона «{region}»: {observed}.")


MOSCOW_PAIR = {"москва", "московская область"}


def apply_region(phone, picker, region, selected, order, required_group=None):
    if required_group and region in selected and selected != required_group:
        for other in sorted(selected - required_group, key=order.get):
            picker = toggle_region(phone, picker, other, False, order)
        for member in sorted(required_group, key=order.get):
            picker = toggle_region(phone, picker, member, True, order)
        phone.tap(picker.apply, 0.9)
        return wait_for_region(phone, region, order)
    if region in selected:
        leave_picker(phone, phone.screen())
        return wait_for_region(phone, region, order)
    old = sorted(selected, key=order.get)
    for key in old[:-2]:
        picker = toggle_region(phone, picker, key, False, order)
    picker = toggle_region(phone, picker, region, True, order)
    for key in old[-2:]:
        picker = toggle_region(phone, picker, key, False, order)
    if old:
        picker = toggle_region(phone, picker, region, True, order)
    if required_group:
        for member in sorted(required_group - {region}, key=order.get):
            picker = toggle_region(phone, picker, member, True, order)
    phone.tap(picker.apply, 0.9)
    return wait_for_region(phone, region, order)


def scan_warehouses(phone, view, save, short_step=False):
    region = normal(view.region)
    reported = view.count
    problems = set()
    if reported is None:
        problems.add("не прочитан счётчик под названием региона")
    if view.empty and view.count in (None, 0) and not view.cards:
        return ("Требует проверки" if problems else "Пусто", reported, [],
                ", ".join(["Ничего не нашли", *sorted(problems)]))
    if not view.cards:
        raise WarehouseReadError("Регион открыт, но Android не отдал ни карточек, ни экрана «Ничего не нашли»")

    def inspect():
        for _ in range(3):
            current = warehouse_view(phone.screen(), expected=region)
            if region_keys(current.region) != region_keys(region):
                raise ValueError(f"Во время прокрутки вместо «{view.region}» открылся «{current.region}».")
            if reported is not None and current.count is not None and reported != current.count:
                problems.add("счётчик изменился при прокрутке")
            if current.cards:
                return current
            time.sleep(0.4)
        raise WarehouseReadError("Во время прокрутки Android перестал отдавать карточки")

    # Swiping downward once also handles a region that was already open partway through the list.
    for _ in range(1800):
        phone.scroll(view.area, down=False, fraction=0.82)
        updated = inspect()
        if updated.position() == view.position():
            view = updated
            break
        view = updated
    else:
        raise ValueError("Не удалось подтвердить начало списка складов.")

    names = set()
    catalog = {}
    observed_kinds = {}
    stable = 0
    gap = False
    for _ in range(1800):
        for name, kind, address, bounds in view.cards:
            names.add(name)
            if kind and not re.fullmatch(r"мини[\s-]+склад", normal(kind)):
                raise ValueError(f"В списке есть «{kind}». Проверь, что включён только фильтр «Мини-склады».")
            if kind:
                observed_kinds[name] = kind
            if address:
                # Keep different Ozon Job names at the same delivery address.
                catalog[(name, address)] = kind or catalog.get((name, address), "")
        for key in catalog:
            if not catalog[key] and key[0] in observed_kinds:
                catalog[key] = observed_kinds[key[0]]
        rows = [key for key, kind in catalog.items() if kind]
        save(rows)
        incomplete = any((not kind or not address) and name not in {n for n, _ in rows}
                         for name, kind, address, _ in view.cards)
        step = view.card_step() * (0.4 if incomplete else 0.65 if short_step else 1)
        phone.scroll(view.area, down=True, fraction=step)
        updated = inspect()
        if not {c[0] for c in view.cards} & {c[0] for c in updated.cards}:
            gap = True
        stable = stable + 1 if updated.position() == view.position() else 0
        view = updated
        if stable == 2:
            break
    else:
        problems.add("конец списка не подтверждён")
    unread = (names - {name for name, _ in rows}) | {name for (name, _), kind in catalog.items() if not kind}
    if unread:
        problems.add("неполные карточки: " + ", ".join(sorted(unread)))
    if reported is not None and len(rows) != reported:
        problems.add("число адресов отличается от счётчика приложения")
    if view.count is None:
        problems.add("не прочитан счётчик в конце списка")
    if gap and (reported is None or len(rows) != reported):
        problems.add("между двумя экранами списка нет пересечения")
    status = "Требует проверки" if problems else "Собран"
    return status, reported, rows, ", ".join(sorted(problems))


def csv_write(path, fields, entries):
    temporary = path.with_suffix(".csv.tmp")
    try:
        with temporary.open("w", newline="", encoding="utf-8-sig") as file:
            writer = csv.writer(file, delimiter=";")
            writer.writerow(fields)
            writer.writerows(entries)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


class Export:
    def __init__(self, folder, resume):
        self.folder = folder
        self.regions = {}
        self.catalog = {}
        if resume:
            with (self.folder / "regions.csv").open(encoding="utf-8-sig", newline="") as file:
                for row in list(csv.reader(file, delimiter=";"))[1:]:
                    if normal(row[0]) != "итого":
                        if row[1] in READY | {"Просмотрен без счётчика"} and row[2] == "":
                            row[1] = "Требует проверки"
                        self.regions[normal(row[0])] = (*row[:5], row[5] if len(row) > 5 else "")
            with (self.folder / "warehouses.csv").open(encoding="utf-8-sig", newline="") as file:
                for region, name, address in list(csv.reader(file, delimiter=";"))[1:]:
                    self.catalog.setdefault(region, []).append((name, address))
        else:
            self.folder.mkdir()

    def write(self):
        unique = {}
        for region, entries in self.catalog.items():
            for name, address in entries:
                unique.setdefault((name, address), region)
        csv_write(self.folder / "warehouses.csv", CATALOG_FIELDS,
                  ((region, name, address) for (name, address), region in unique.items()))
        rows = list(self.regions.values())
        counted = [int(row[5]) for row in rows if row[5] != ""]
        if counted and len(counted) == len(rows):
            ready = sum(row[1] in READY for row in rows)
            rows.append(("ИТОГО", f"Подтверждено {ready} из {len(rows)}", "",
                         len(unique), "", sum(counted)))
        csv_write(self.folder / "regions.csv", REGION_FIELDS, rows)

    def note(self, region, status, reported, rows, message=""):
        self.catalog[region] = rows
        members = region.split(", ")
        if region_keys(region) and self.regions and region_keys(region) <= self.regions.keys():
            members = [self.regions[k][0] for k in self.regions if k in region_keys(region)]
        for member in members:
            key = normal(member)
            old = self.regions.get(key, ("",) * len(REGION_FIELDS))
            grouped = len(members) > 1
            note = f"Общая выдача «{region}», адресов: {len(rows)}. {message}".strip() if grouped else message
            self.regions[key] = (member, status, "" if reported is None else reported,
                                 "" if grouped and rows else len(rows), note, old[5])
        self.write()


def collect_region(phone, export, view, region):
    baseline = export.folder / "moscow-before.csv"
    audit = region_keys(region) == MOSCOW_PAIR and baseline.is_file()
    if audit:
        region = next((name for name in export.catalog if region_keys(name) == MOSCOW_PAIR), region)
    prior = [(name, addr) for name, addr in export.catalog.get(region, [])
             if normal(name) not in CARD_BADGES]
    short_step = (not audit and view.count is not None and 0 < view.count <= 30
                  and any(export.regions.get(key, ("", ""))[1] == "Требует проверки"
                          for key in region_keys(region)))
    export.note(region, "В работе", view.count, prior)
    print(f"{region} — объектов под названием региона: "
          f"{view.count if view.count is not None else 'счётчик не прочитан'}.", flush=True)

    def partial(rows):
        available = list(dict.fromkeys(prior + rows))
        if export.catalog.get(region) != available:
            export.note(region, "В работе", view.count, available)

    try:
        status, reported, rows, message = scan_warehouses(phone, view, partial, short_step)
        if region_keys(region) in (MOSCOW_PAIR, {"ростовская область"}):
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
            csv_write(export.folder / f"warehouse-pass-{stamp}.csv",
                      (*CATALOG_FIELDS, "Счётчик Ozon Job"),
                      ((region, name, addr, reported) for name, addr in rows))
        message = (f"За этот проход прочитано {len(rows)} из {reported}. {message}".strip()
                   if reported is not None else message)
        if audit:
            with baseline.open(encoding="utf-8-sig", newline="") as file:
                before = {(name, addr) for name, addr in list(csv.reader(file, delimiter=";"))[1:]
                          if normal(name) not in CARD_BADGES}
            seen = set(rows)
            missing = before - seen
            csv_write(export.folder / "moscow-check.csv", ("Название склада", "Адрес", "Сверка"),
                      ((name, addr, "Не встретился" if (name, addr) in missing else
                        "Новый в выгрузке" if (name, addr) not in before else "Повторно найден")
                       for name, addr in sorted(before | seen)))
            message = (f"Повторно найдено {len(before & seen)} из {len(before)}, "
                       f"новых {len(seen - before)}, не встретилось {len(missing)}. " + message).strip()
            if missing or reported is None:
                status = "Требует проверки"
            rows = list(dict.fromkeys(prior + sorted(before) + rows))
    except WarehouseReadError as error:
        status, reported, rows, message = "Требует проверки", view.count, export.catalog.get(region, prior), str(error)
    except (RuntimeError, ValueError, ET.ParseError, subprocess.TimeoutExpired) as error:
        export.note(region, "Ошибка", view.count, export.catalog.get(region, prior), str(error))
        raise
    if status == "Требует проверки":
        rows = list(dict.fromkeys(prior + rows))
    export.note(region, status, reported, rows, message)
    print(f"{region} — {status.lower()}, адресов: {len(rows)}."
          + (f" {message}." if message else ""), flush=True)


def collect(phone, export, current, limit):
    screen = leave_picker(phone, phone.screen())
    view = warehouse_view(screen)
    if current:
        collect_region(phone, export, view, view.region)
        return

    saved_inventory = bool(export.regions) and all(row[5] != "" for row in export.regions.values())
    picker = None
    if saved_inventory:
        discovered = {key: RegionRow(row[0], None, (), int(row[5])) for key, row in export.regions.items()}
    else:
        discovered, picker = list_regions(phone, open_picker(phone, view))
    order = {key: index for index, key in enumerate(discovered)}
    if export.regions and export.regions.keys() != discovered.keys():
        raise ValueError("Список регионов изменился с прошлого запуска. Запусти новый сбор без --resume.")
    for key, row in discovered.items():
        saved = export.regions.get(key, (row.name, "Ожидает", "", 0, "", ""))
        export.regions[key] = (*saved[:5], row.advertised)
    export.write()
    total = sum(row.advertised for row in discovered.values())
    print(f"Регионов: {len(discovered)}. Объектов по счётчикам в меню выбора: {total}."
          + (" По сохранённой ведомости." if saved_inventory else ""), flush=True)

    selected = {normal(name) for name in view.region.split(",")}
    if not selected <= discovered.keys():
        checked, picker = list_regions(phone, picker or open_picker(phone, view), read_checks=True)
        if checked.keys() != discovered.keys():
            raise ValueError("Список регионов отличается от ведомости. Запусти новый сбор без --resume.")
        selected = {key for key, row in checked.items() if row.selected}

    processed = 0
    visited = set()
    audit_pending = (export.folder / "moscow-before.csv").is_file() and any(
        key in export.regions and export.regions[key][1] not in READY for key in MOSCOW_PAIR
    )
    queue = sorted(discovered.items(), key=lambda item: (
        not (audit_pending and item[0] in MOSCOW_PAIR), export.regions[item[0]][1] != "Ожидает"
    ))
    for key, row in queue:
        if key in visited or export.regions[key][1] in READY:
            continue
        print(f"[{order[key] + 1}/{len(discovered)}] {row.name}", flush=True)
        logging.info("Начат регион %s", row.name)
        required_group = MOSCOW_PAIR if audit_pending and key in MOSCOW_PAIR else None
        if (key in region_keys(view.region) and region_keys(view.region) <= discovered.keys()
                and (not required_group or region_keys(view.region) == required_group)):
            if picker is not None:
                leave_picker(phone, phone.screen())
                picker = None
            view = wait_for_region(phone, key, order)
            selected = region_keys(view.region)
            if required_group and selected != required_group:
                raise ValueError(f"Для сверки нужна общая выдача Москвы и области. Открыто «{view.region}».")
            collect_region(phone, export, view, view.region)
            visited.update(selected)
        else:
            try:
                if picker is None:
                    screen = phone.screen()
                    picker = (read_picker(phone) if screen.in_picker() else
                              open_picker(phone, warehouse_view(screen, expected=normal(view.region))))
                view = apply_region(phone, picker, key, selected, order, required_group)
                if required_group and region_keys(view.region) != required_group:
                    raise ValueError(f"Для сверки нужна общая выдача Москвы и области. Открыто «{view.region}».")
            except ValueError as error:
                export.note(row.name, "Ошибка выбора", None, export.catalog.get(row.name, []), str(error))
                print(f"{row.name} — {error}", flush=True)
                view = warehouse_view(leave_picker(phone, phone.screen()))
                selected = {normal(name) for name in view.region.split(",")}
                if not selected <= discovered.keys():
                    checked, picker = list_regions(phone, open_picker(phone, view), read_checks=True)
                    selected = {name for name, option in checked.items() if option.selected}
                else:
                    picker = None
            except (RuntimeError, ET.ParseError, subprocess.TimeoutExpired) as error:
                export.note(row.name, "Ошибка выбора", None, export.catalog.get(row.name, []), str(error))
                raise
            else:
                picker, selected = None, region_keys(view.region)
                collect_region(phone, export, view, view.region)
                visited.update(selected)
        processed += 1
        logging.info("Регион %s: %s", row.name, export.regions[key][1])
        if limit is not None and processed >= limit:
            break
    confirmed = sum(row[1] in READY for row in export.regions.values())
    empty = sum(row[1] == "Пусто" for row in export.regions.values())
    if picker is not None:
        leave_picker(phone, phone.screen())
    print(f"Подтверждено регионов: {confirmed} из {len(discovered)}. Пустых: {empty}.", flush=True)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Сбор мини-складов Ozon Job по регионам.")
    parser.add_argument("--fast", action="store_true", help="Читать экран через постоянное подключение uiautomator2.")
    parser.add_argument("--adb", type=Path, default=Path(r"C:\platform-tools\adb.exe"))
    parser.add_argument("--current", action="store_true", help="Собрать только текущую выдачу без выбора регионов.")
    parser.add_argument("--limit", type=int, help="Обработать указанное число регионов для пробы.")
    parser.add_argument("--resume", type=Path, help="Продолжить сбор из указанной папки с regions.csv.")
    args = parser.parse_args()
    if args.limit is not None and (args.limit < 1 or args.current):
        parser.error("--limit требует положительное число и режим обхода регионов.")
    if args.current and args.resume:
        parser.error("--resume используется при обходе регионов.")
    folder = args.resume or Path(__file__).resolve().with_name(f"ozon-catalog-{datetime.now():%Y%m%d-%H%M%S}")
    try:
        phone = Phone(args.adb, args.fast)
        export = Export(folder, bool(args.resume))
        logging.basicConfig(filename=folder / "run.log", encoding="utf-8", level=logging.INFO,
                            format="%(asctime)s %(message)s")
        logging.info("Запуск сборщика")
        collect(phone, export, args.current, args.limit)
        logging.info("Обход завершён")
    except KeyboardInterrupt:
        logging.info("Остановлено с клавиатуры")
        print("Сбор остановлен. Записанные данные сохранены.", flush=True)
    except (OSError, RuntimeError, ValueError, ET.ParseError, subprocess.TimeoutExpired) as error:
        logging.exception("Сбор прерван")
        print(f"Сбор прерван. {error}", file=sys.stderr)
        return 1
    finally:
        if (folder / "regions.csv").is_file():
            print(f"Папка с каталогом и ведомостью: {folder.resolve()}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
