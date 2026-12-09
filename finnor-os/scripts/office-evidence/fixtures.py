"""Freeze the Office inputs once. Both sides consume the same archive bytes."""
import hashlib
import json
import random
import re
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

CORPUS = Path(__file__).resolve().parents[2] / "tests/artifact-corpus"
SOURCES = {
    "xlsx": "office-formulas.xlsx",
    "docx": "investment-memo.docx",
    "pptx": "office-presentation.pptx",
}


def dense_cells():
    # The #272 workload used 25,600 dense cells. Retain the native formula
    # fixture's existing coordinates and add 800 disjoint rows of 32 cells.
    columns = [chr(65 + i) for i in range(26)] + ["A" + chr(65 + i) for i in range(6)]
    return "".join(
        f'<row r="{row}">' +
        "".join(f'<c r="{column}{row}"><v>{row * 32 + i}</v></c>'
                for i, column in enumerate(columns)) +
        "</row>"
        for row in range(100, 900)
    ).encode()


def main(out):
    out.mkdir(mode=0o700)
    manifest = {}
    for index, (kind, name) in enumerate(SOURCES.items()):
        original = CORPUS / name
        path = out / f"input.{kind}"
        generator = random.Random(272 + index)
        with ZipFile(original) as source, ZipFile(path, "w", ZIP_DEFLATED) as target:
            for info in source.infolist():
                data = source.read(info)
                if kind == "xlsx" and info.filename == "xl/worksheets/sheet1.xml":
                    assert data.count(b"</sheetData>") == 1
                    data = data.replace(b"</sheetData>", dense_cells() + b"</sheetData>")
                    data = re.sub(rb'<dimension ref="[^"]+"\s*/>', b'<dimension ref="A1:AF899"/>', data)
                if info.filename == "[Content_Types].xml" and b'Extension="bin"' not in data:
                    assert data.count(b"</Types>") == 1
                    data = data.replace(
                        b"</Types>",
                        b'<Default Extension="bin" ContentType="application/octet-stream"/></Types>',
                    )
                target.writestr(info, data)
            # Valid opaque parts with real expanded size, below the existing
            # 1,000:1 ratio and archive limits. No external relationships.
            for number in range(4):
                block = generator.randbytes(16_384)
                info = ZipInfo(f"customXml/opaque-{number}.bin")
                target.writestr(info, block * 512, compress_type=ZIP_DEFLATED)
        with ZipFile(path) as fixture:
            manifest[kind] = {
                "source": name,
                "sourceSha256": hashlib.sha256(original.read_bytes()).hexdigest(),
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "archiveBytes": path.stat().st_size,
                "expandedBytes": sum(info.file_size for info in fixture.infolist()),
                "parts": len(fixture.infolist()),
            }
    (out / "inputs.json").write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
