"""Offline fixture derivation. Pass the pinned workbook on the command line."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
from xml.etree import ElementTree
from zipfile import ZipFile

workbook = Path(sys.argv[1])
with ZipFile(workbook) as archive:
    sheet = ElementTree.fromstring(archive.read("xl/worksheets/sheet1.xml"))
    rows = [["".join(cell.itertext()) for cell in row] for row in sheet.find("{*}sheetData")]
assert rows.pop(0) == ["SA2_CODE", "SA2_NAME", "EARNERS", "MEDIAN_INCOME", "MEAN_INCOME"]
assert len(rows) == 2450 and len({r[0] for r in rows}) == len(rows)
states = ["New South Wales", "Victoria", "Queensland", "South Australia",
          "Western Australia", "Tasmania", "Northern Territory", "Australian Capital Territory"]
records = []
for code, _, earners, median, _ in rows:
    assert 1 <= int(code[0]) <= 8 and code.isnumeric()
    records.append([int(code[0]), *[None if x == "np" else int(x) for x in (earners, median)]])
db = sqlite3.connect(":memory:")
db.execute("CREATE TABLE source(state TEXT, earners INTEGER, median INTEGER)")
db.executemany("INSERT INTO source VALUES (?, ?, ?)", [(states[s-1], e, m) for s, e, m in records])
expected = {}
for name, expr in [("regions", "count(*)"), ("earners", "sum(earners)"), ("product", "sum(earners*median)")]:
    result = db.execute(f"SELECT state, {expr} FROM source GROUP BY state ORDER BY state")
    expected[name] = [[k, str(v), 1] for k, v in result]
fixture = dict(source="Australian Bureau of Statistics, Personal Income in Australia 2022-23",
               url="https://www.abs.gov.au/statistics/labour/earnings-and-working-conditions/personal-income-australia/2022-23",
               license="https://creativecommons.org/licenses/by/4.0/",
               workbook="https://github.com/benchflow-ai/skillsbench/blob/c4fd665ad7221c9071263668fd77adf6ad3703d7/tasks/sales-pivot-analysis/environment/income.xlsx",
               sha256=hashlib.sha256(workbook.read_bytes()).hexdigest(),
               modifications="Retained first SA2 digit, earners and median. Replaced np with null. Added state names and SQLite aggregates.",
               states=states, expected=expected, records=records)
Path(__file__).with_name("skillsbench-income.json").write_text(json.dumps(fixture, separators=(",", ":")) + "\n")
