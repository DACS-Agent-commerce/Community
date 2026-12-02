#!/usr/bin/env python3
"""Offline checks for the documented Markdown subset in docs/learn."""

import argparse
import html
from html.parser import HTMLParser
import os
from pathlib import Path
import re
import subprocess
import sys
import unicodedata
from urllib.parse import unquote, urlsplit


HERE = Path(__file__).resolve().parent
STANDARD = "/DACS-Agent-commerce/DACS-Standard"


def read_pin(path):
    pin = path.read_text(encoding="utf-8").strip()
    if not re.fullmatch(r"[0-9a-f]{40}", pin):
        raise ValueError("STANDARD_PIN must contain one full lowercase commit SHA")
    return pin


def git(repo, *args):
    # Forward only named runtime variables, not authentication/configuration
    # overrides. Older Git versions may ignore GIT_NO_LAZY_FETCH, so refuse
    # promisor repositories before asking for any object as well.
    git_env = {name: os.environ[name] for name in ("PATH", "SYSTEMROOT", "WINDIR", "TMPDIR", "TMP", "TEMP") if name in os.environ}
    git_env["GIT_NO_LAZY_FETCH"] = "1"
    command = ["git", "-C", str(repo), "--no-replace-objects"]
    promisor = subprocess.run(
        [*command, "config", "--type=bool", "--get-regexp", r"^remote\..*\.promisor$"],
        capture_output=True, check=False, env=git_env,
    )
    if promisor.returncode not in (0, 1):
        raise ValueError("pinned Standard object unavailable: cannot read promisor configuration")
    if any(line.endswith(b" true") for line in promisor.stdout.splitlines()):
        raise ValueError("promisor Standard repository unsupported; prepare a complete pinned checkout")
    result = subprocess.run(
        [*command, *args],
        capture_output=True, check=False, env=git_env,
    )
    if result.returncode:
        raise ValueError("pinned Standard object unavailable: " + " ".join(args))
    return result.stdout


def without_blocks(text, *, reject_indented_links=False):
    """Keep line numbers while removing comments, fences and indented code."""
    text = re.sub(r"<!--[\s\S]*?-->", lambda m: re.sub(r"[^\n]", " ", m[0]), text)
    lines, fence = [], None
    for number, line in enumerate(text.splitlines(), 1):
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if marker and marker[1][0] == "`" and "`" in marker[2]:
            marker = None
        if fence:
            if marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence) and not marker[2].strip():
                fence = None
            lines.append("")
        elif marker:
            fence = marker[1]
            lines.append("")
        else:
            if reject_indented_links and line.startswith(("    ", "\t")) and re.search(r"\[[^\]]+\]|\]\s*[\[(]|<?https?://|<(?:a|img)\b[^>]*(?:href|src)\s*=", line, re.I):
                raise ValueError(f"line {number}: indented link syntax unsupported; use a fenced block for code or unindent the link")
            lines.append("" if line.startswith(("    ", "\t")) else line)
    return "\n".join(lines)


class ExplicitAnchors(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.anchors = set()

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            self.anchors.update(v for k, v in attrs if k in ("id", "name") and v)


def anchors(text):
    text = without_blocks(text)
    explicit = ExplicitAnchors()
    explicit.feed(text)
    found, used = set(explicit.anchors), set()
    lines = text.splitlines()
    for i, line in enumerate(lines):
        atx = re.match(r"^ {0,3}#{1,6}(?:[ \t]+(.*)|$)", line)
        setext = i + 1 < len(lines) and re.fullmatch(r" {0,3}(?:=+|-+)\s*", lines[i + 1])
        if atx:
            heading = re.sub(r"[ \t]+#+[ \t]*$", "", atx[1] or "").strip()
        elif setext and line.strip() and not re.match(r"\s*(?:[-*+] |\d+[.)] |[>#])", line):
            heading = line.strip()
        else:
            continue
        heading = re.sub(r"!?\[([^\]]+)\]\([^)]*\)", r"\1", heading)
        heading = html.unescape(re.sub(r"<[^>]*>", "", heading))
        heading = re.sub(r"\\([!\"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])", r"\1", heading)
        # Formatting delimiters do not contribute to a rendered heading.
        heading = re.sub(r"(`+|\*+|~~)", "", heading)
        heading = re.sub(r"(?<!\w)_+|_+(?!\w)", "", heading)
        slug = "".join(c for c in heading.lower() if c in "-_" or not unicodedata.category(c).startswith(("P", "S")))
        slug = slug.replace(" ", "-")
        candidate, suffix = slug, 0
        while candidate in used:
            suffix += 1
            candidate = f"{slug}-{suffix}"
        used.add(candidate)
        found.add(candidate)
    return found


def destination(value):
    """One destination, optionally followed by a quoted Markdown title."""
    match = re.fullmatch(r'''\s*(?:<([^<>\n]+)>|(\S+?))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*''', value)
    if not match:
        raise ValueError("unsupported or malformed Markdown destination")
    return html.unescape(re.sub(r"\\([!\"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])", r"\1", match[1] or match[2]))


def paragraphs(text):
    start = 0
    for boundary in re.finditer(r"\n[ \t]*\n", text):
        yield start, text[start:boundary.start()]
        start = boundary.end()
    yield start, text[start:]


def escaped(text, position):
    prefix = text[:position]
    return (len(prefix) - len(prefix.rstrip("\\"))) % 2 == 1


def without_inline_code(text):
    """Mask equal-length code delimiters within one paragraph, keeping lines."""
    masked = list(text)
    for offset, paragraph in paragraphs(text):
        runs = list(re.finditer(r"`+", paragraph))
        i = 0
        while i < len(runs):
            opening = runs[i]
            if escaped(paragraph, opening.start()):
                i += 1
                continue
            closing = next((j for j in range(i + 1, len(runs)) if len(runs[j][0]) == len(opening[0])), None)
            if closing is None:
                i += 1
                continue
            for position in range(offset + opening.start(), offset + runs[closing].end()):
                if masked[position] != "\n":
                    masked[position] = " "
            i = closing + 1
    return "".join(masked)


def reject_multiline_links(text):
    for offset, paragraph in paragraphs(text):
        i = 0
        while i < len(paragraph):
            if paragraph[i] == "\\":
                i += 2
                continue
            if paragraph[i] != "[":
                i += 1
                continue
            start, end, depth = i, i + 1, 1
            while end < len(paragraph) and depth:
                if paragraph[end] == "\\":
                    end += 2
                    continue
                depth += (paragraph[end] == "[") - (paragraph[end] == "]")
                end += 1
            if not depth and "\n" in paragraph[start:end] and end < len(paragraph) and paragraph[end] in "([":
                number = text.count("\n", 0, offset + start) + 1
                raise ValueError(f"line {number}: multiline links unsupported; keep each link on one line")
            i += 1


def label_key(label):
    return " ".join(label.split()).casefold()


def links(text):
    """Yield (line, destination); ordinary undefined shortcut brackets are prose."""
    text = without_blocks(text, reject_indented_links=True)
    text = without_inline_code(text)
    reject_multiline_links(text)
    definitions = {}
    lines = text.splitlines()
    for i, line in enumerate(lines):
        definition = re.match(r"^ {0,3}\[([^\]]+)\]:\s*(.+)$", line)
        if definition:
            key = label_key(definition[1])
            definitions.setdefault(key, destination(definition[2]))
            lines[i] = ""
    for number, line in enumerate(lines, 1):
        yield from inline_links(line, number, definitions)


def inline_links(line, number, definitions, *, images_only=False):
    if re.search(r"<(?:a\b[^>]*\bhref|img\b[^>]*\bsrc)\s*=", line, re.I):
        raise ValueError(f"line {number}: HTML links/images unsupported; use Markdown")
    i = 0
    while i < len(line):
        if line[i] == "\\":
            i += 2
            continue
        bare = re.match(r"https?://[^\s<>\"'`]+", line[i:], re.I)
        if bare and (i == 0 or not line[i - 1].isalnum()):
            url = bare[0].rstrip(".,;:!?")
            while url.endswith(")") and url.count(")") > url.count("("):
                url = url[:-1]
            if not images_only:
                yield number, html.unescape(url)
            i += len(bare[0])
            continue
        if line[i] == "<":
            end = line.find(">", i + 1)
            if end >= 0 and re.match(r"(?:https?://|mailto:)", line[i + 1:end], re.I):
                if not images_only:
                    yield number, html.unescape(line[i + 1:end])
                i = end + 1
                continue
        if line[i] != "[":
            i += 1
            continue
        start, depth = i + 1, 1
        i += 1
        while i < len(line) and depth:
            if line[i] == "\\":
                i += 2
                continue
            depth += (line[i] == "[") - (line[i] == "]")
            i += 1
        if depth:
            i = start
            continue
        label = line[start:i - 1]
        image = start >= 2 and line[start - 2] == "!" and not escaped(line, start - 2)
        if not image:
            yield from inline_links(label, number, definitions, images_only=True)
        if images_only and not image:
            continue
        if i < len(line) and line[i] == "(":
            start, depth, angle, quote = i + 1, 1, False, None
            i += 1
            while i < len(line) and depth:
                char = line[i]
                if char == "\\":
                    i += 2
                    continue
                if quote:
                    if char == quote:
                        quote = None
                elif char == "<":
                    angle = True
                elif char == ">":
                    angle = False
                elif not angle:
                    if char in "\"'" and i > start and line[i - 1].isspace():
                        quote = char
                    else:
                        depth += (char == "(") - (char == ")")
                i += 1
            if depth:
                raise ValueError(f"line {number}: unterminated inline link")
            yield number, destination(line[start:i - 1])
        elif i < len(line) and line[i] == "[":
            end = line.find("]", i + 1)
            if end < 0:
                raise ValueError(f"line {number}: unterminated reference link")
            key = label_key(line[i + 1:end] or label)
            if key not in definitions:
                raise ValueError(f"line {number}: undefined reference {key!r}")
            yield number, definitions[key]
            i = end + 1
        elif label_key(label) in definitions:
            yield number, definitions[label_key(label)]


def decode(value):
    if re.search(r"%(?![0-9a-fA-F]{2})", value):
        raise ValueError("invalid percent encoding")
    return unquote(value, errors="strict")


def check(root, standard_repo, pin):
    root = root.resolve()
    if git(standard_repo, "rev-parse", "--verify", pin + "^{commit}").decode().strip() != pin:
        raise ValueError("Standard pin is not a commit")
    pages = sorted((root / "docs/learn").rglob("*.md"))
    if not pages:
        raise ValueError("no Markdown files selected under docs/learn")
    counts = dict(pages=len(pages), relative=0, standard=0, external=0)
    errors, cache = [], {}
    for page in pages:
        try:
            for line, url in links(page.read_text(encoding="utf-8")):
                try:
                    parts = urlsplit(url)
                    is_standard = (parts.hostname or "").lower() in ("github.com", "raw.githubusercontent.com") and parts.path.lower().startswith(STANDARD.lower() + "/")
                    if parts.path.lower() == STANDARD.lower():
                        is_standard = (parts.hostname or "").lower() == "github.com"
                    if is_standard and (parts.hostname or "").lower() == "github.com":
                        route_kind = parts.path[len(STANDARD):].strip("/").split("/", 1)[0].lower()
                        if route_kind not in ("blob", "tree", "raw", "blame"):
                            counts["external"] += 1
                            continue
                    if is_standard:
                        counts["standard"] += 1
                        prefix = STANDARD + "/"
                        route = parts.path[len(prefix):].split("/", 2)
                        if parts.scheme != "https" or parts.netloc != "github.com" or len(route) < 2 or route[0] not in ("blob", "tree") or route[1] != pin:
                            raise ValueError("Standard link must use https://github.com" + prefix + "{blob,tree}/" + pin)
                        if parts.query:
                            raise ValueError("queries unsupported on checked links")
                        path = decode(route[2]) if len(route) == 3 else ""
                        if path and any(p in ("", ".", "..") for p in path.rstrip("/").split("/")):
                            raise ValueError("Standard path must be repository-relative without dot segments")
                        obj = pin + (":" + path.rstrip("/") if path else "^{tree}")
                        kind = git(standard_repo, "cat-file", "-t", obj).decode().strip()
                        if route[0] == "tree":
                            if kind != "tree" or parts.fragment:
                                raise ValueError("Standard tree links require a directory and no fragment")
                            continue
                        if kind != "blob" or not path.endswith(".md"):
                            raise ValueError("Standard blob links require a Markdown file")
                        key = (pin, path)
                        if key not in cache:
                            cache[key] = git(standard_repo, "show", pin + ":" + path).decode("utf-8")
                        target, content = path, cache[key]
                    elif parts.scheme or parts.netloc:
                        counts["external"] += 1
                        continue
                    else:
                        counts["relative"] += 1
                        if parts.query:
                            raise ValueError("queries unsupported on checked links")
                        path = decode(parts.path)
                        target = ((root / path.lstrip("/")) if path.startswith("/") else (page.parent / path if path else page)).resolve()
                        if not target.is_relative_to(root):
                            raise ValueError("relative target is outside the repository")
                        if target.is_dir():
                            target = target / "README.md"
                        if not target.is_file():
                            raise ValueError("missing repository file: " + str(target.relative_to(root)))
                        content = None
                        if parts.fragment:
                            if target.suffix != ".md":
                                raise ValueError("fragments supported only on Markdown files")
                            content = target.read_text(encoding="utf-8")
                    if parts.fragment and decode(parts.fragment) not in anchors(content):
                        raise ValueError(f"missing anchor #{decode(parts.fragment)} in {target}")
                except (ValueError, UnicodeError) as error:
                    errors.append(f"{page.relative_to(root)}:{line}: {url}: {error}")
        except (ValueError, UnicodeError) as error:
            errors.append(f"{page.relative_to(root)}: {error}")
    return counts, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=HERE.parent.parent)
    parser.add_argument("--standard-repo", type=Path)
    parser.add_argument("--print-standard-pin", action="store_true", help="emit sha=... for CI checkout")
    args = parser.parse_args()
    try:
        pin = read_pin(HERE / "STANDARD_PIN")
        if args.print_standard_pin:
            print("sha=" + pin)
            return 0
        if args.standard_repo is None:
            parser.error("--standard-repo is required (prepare the pinned checkout separately)")
        counts, errors = check(args.root, args.standard_repo, pin)
        for error in errors:
            print(error, file=sys.stderr)
        print("docs-links: " + ", ".join(f"{k}={v}" for k, v in counts.items()) + f", errors={len(errors)}, Standard={pin}")
        return int(bool(errors))
    except (OSError, ValueError, UnicodeError) as error:
        print(f"docs-links: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
