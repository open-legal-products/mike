"""Stage a LAB 2.0 task's matter files for Mike: flatten the folder tree into the
filename, and turn each .eml (which Mike cannot ingest) into a .docx holding its
headers, body and attachment list. Usage: python3 -I stage.py <task-dir> <out-dir>"""
import email, html, pathlib, shutil, subprocess, sys
from email import policy

src = pathlib.Path(sys.argv[1]) / "documents"
out = pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)

def flat(p: pathlib.Path, suffix: str) -> str:
    rel = p.relative_to(src)
    parts = list(rel.parent.parts) + [rel.stem + suffix]
    return " - ".join(parts)

def body_text(m):
    part = m.get_body(preferencelist=("plain", "html"))
    if part is None: return ""
    text = part.get_content()
    if part.get_content_type() == "text/html":
        import re
        text = re.sub(r"<[^>]+>", "", text)
    return text

for p in sorted(src.rglob("*")):
    if not p.is_file(): continue
    if p.suffix.lower() != ".eml":
        shutil.copy(p, out / flat(p, p.suffix)); continue
    m = email.message_from_bytes(p.read_bytes(), policy=policy.default)
    rows = [f"<p><b>{h}:</b> {html.escape(str(m[h]))}</p>" for h in ("From", "To", "Cc", "Date", "Subject") if m[h]]
    atts = [a.get_filename() for a in m.iter_attachments() if a.get_filename()]
    if atts: rows.append("<p><b>Attachments:</b> " + html.escape("; ".join(atts)) + "</p>")
    paras = "".join(f"<p>{html.escape(l)}</p>" for l in body_text(m).splitlines())
    tmp = out / (p.stem + ".html")
    tmp.write_text(f"<html><body><p><i>Email file: {html.escape(p.name)}</i></p>{''.join(rows)}<hr/>{paras}</body></html>", encoding="utf-8")
    dst = out / flat(p, " (email).docx")
    subprocess.run(["textutil", "-convert", "docx", "-inputencoding", "UTF-8", str(tmp), "-output", str(dst)], check=True)
    tmp.unlink()
print(len(list(out.iterdir())), "files staged in", out)
