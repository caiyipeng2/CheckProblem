#!/usr/bin/env python
"""Extract text from M1 link-document attachments.

Output is a small JSON envelope; the caller never sees raw exception text or
file contents beyond the requested rows/pages. xlsx needs openpyxl and pdf needs
pypdf; either missing is reported as a fixed code instead of a traceback.
"""

import argparse
import json
from pathlib import Path

MAX_ROWS = 200
MAX_COLS = 30
MAX_TEXT = 50_000


def write(path, payload):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def extract_xlsx(path):
    try:
        import openpyxl
    except Exception:
        return {"ok": False, "code": "ASSET_PARSER_MISSING"}
    try:
        workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
        sheet = workbook.active
        rows = []
        truncated = False
        for index, row in enumerate(sheet.iter_rows(values_only=True), 1):
            if index > MAX_ROWS:
                truncated = True
                break
            if len(row) > MAX_COLS:
                truncated = True
            rows.append(["" if value is None else str(value) for value in row[:MAX_COLS]])
        workbook.close()
        return {"ok": True, "kind": "sheet", "rows": rows, "truncated": truncated}
    except Exception:
        return {"ok": False, "code": "ASSET_PARSE_FAILED"}


def extract_pdf(path):
    try:
        from pypdf import PdfReader
    except Exception:
        return {"ok": False, "code": "ASSET_PARSER_MISSING"}
    try:
        reader = PdfReader(path)
        parts = []
        total = 0
        truncated = False
        for page in reader.pages:
            text = page.extract_text() or ""
            parts.append(text)
            total += len(text)
            if total > MAX_TEXT:
                truncated = True
                break
        return {
            "ok": True,
            "kind": "text",
            "text": "\n".join(parts)[:MAX_TEXT],
            "truncated": truncated,
        }
    except Exception:
        return {"ok": False, "code": "ASSET_PARSE_FAILED"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("file")
    parser.add_argument("--kind", required=True, choices=["xlsx", "pdf"])
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    if args.kind == "xlsx":
        result = extract_xlsx(args.file)
    else:
        result = extract_pdf(args.file)

    write(args.output, result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
