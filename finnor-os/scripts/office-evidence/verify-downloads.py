"""Read the authenticated downloads and compare all native parts independently."""
import hashlib
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree as XML
from zipfile import ZipFile

CHANGED = {
    "xlsx": {"xl/worksheets/sheet1.xml", "xl/workbook.xml"},
    "docx": {"word/document.xml"},
    "pptx": {"ppt/slides/slide1.xml"},
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def hashes(path):
    with ZipFile(path) as archive:
        entries = [name for name in archive.namelist() if not name.endswith("/")]
        assert len(set(entries)) == len(entries)
        result = {}
        for name in entries:
            sha = hashlib.sha256()
            with archive.open(name) as part:
                while data := part.read(65536):
                    sha.update(data)
            result[name] = sha.hexdigest()
    return result


def download(origin, token, doc, version, path):
    url = f"{origin}/api/documents/{doc}?" + urlencode({"versionId": version})
    sha, size = hashlib.sha256(), 0
    with urlopen(Request(url, headers={"authorization": "Bearer " + token}), timeout=15) as response:
        assert response.status == 200
        assert "attachment;" in response.headers["Content-Disposition"]
        assert response.headers["Cache-Control"] == "private, no-store"
        with path.open("xb") as file:
            while data := response.read(65536):
                size += len(data)
                assert size <= 10485760
                sha.update(data)
                file.write(data)
    return {"sha256": sha.hexdigest(), "bytes": size}


def xml_root(archive, part):
    with archive.open(part) as stream:
        return XML.parse(stream).getroot()


def compare_sheet(before, after, part, address, value):
    roots = [xml_root(archive, part) for archive in (before, after)]
    cells = [root.findall(".//{*}sheetData/{*}row/{*}c") for root in roots]
    assert [cell.attrib["r"] for cell in cells[0]] == [cell.attrib["r"] for cell in cells[1]]
    targets = [[cell for cell in group if cell.attrib["r"] == address] for group in cells]
    assert all(len(group) == 1 for group in targets)
    left, right = (group[0] for group in targets)
    assert left.attrib == right.attrib
    assert right.find("{*}v").text == value
    right.find("{*}v").text = left.find("{*}v").text
    assert XML.tostring(roots[0]) == XML.tostring(roots[1])
    workbooks = [xml_root(archive, "xl/workbook.xml") for archive in (before, after)]
    calculation = workbooks[1].find("{*}calcPr")
    assert calculation.attrib == {"calcId": "0", "fullCalcOnLoad": "1", "forceFullCalc": "1"}
    for book in workbooks:
        node = book.find("{*}calcPr")
        if node is not None:
            book.remove(node)
    assert XML.tostring(workbooks[0]) == XML.tostring(workbooks[1])
    return len(cells[0])


def compare_text(before, after, part, original, replacement):
    roots = [xml_root(archive, part) for archive in (before, after)]
    slots = [root.findall(".//{*}t") for root in roots]
    first = [slot for slot in slots[0] if slot.text == original]
    last = [slot for slot in slots[1] if slot.text == replacement]
    assert len(first) == len(last) == 1
    last[0].text = original
    # This also checks styles, shape/paragraph IDs, links and opaque siblings.
    assert XML.tostring(roots[0]) == XML.tostring(roots[1])


def main():
    data = json.load(sys.stdin)
    origin = data["origin"]
    assert urlsplit(origin).hostname == "127.0.0.1"
    directory = Path(data["out"])
    def verify(job):
        start = time.monotonic()
        kind = job["format"]
        original = directory / f"original.{kind}"
        edited = directory / f"edited.{kind}"
        original_id, edited_id = job["original"], job["edited"]
        original_bytes = download(origin, data["token"], job["documentId"], original_id, original)
        edited_bytes = download(origin, data["token"], job["documentId"], edited_id, edited)
        assert original_bytes["sha256"] == job["inputSha256"]
        assert edited_bytes["sha256"] == job["outputSha256"]
        native_before, native_after = hashes(original), hashes(edited)
        assert native_before.keys() == native_after.keys()
        changes = {key for key, value in native_before.items() if native_after[key] != value}
        assert changes == CHANGED[kind], changes
        with ZipFile(original) as before, ZipFile(edited) as after:
            if kind == "xlsx":
                count = compare_sheet(before, after, job["part"], "A100", job["replacement"])
            else:
                compare_text(before, after, job["part"], job["oldText"], job["replacement"])
                count = None
        return kind, {
            "original": original_bytes, "edited": edited_bytes, "changedParts": sorted(changes),
            "partDigestsBefore": native_before, "partDigestsAfter": native_after,
            "exactWorksheetCells": count, "durationMs": (time.monotonic() - start) * 1000,
        }
    with ThreadPoolExecutor(max_workers=3) as workers:
        result = dict(workers.map(verify, data["artifacts"]))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
