# Learn link checks

This non-normative tool checks Markdown under `docs/learn/` recursively. It
does not check the meaning of the documentation or claim DACS conformance.
It uses Python 3.9+ and Git, with no Python packages or network calls.

```sh
python3 -m unittest discover -s tools/docs-links/tests -v
python3 tools/docs-links/check_links.py --standard-repo /path/to/DACS-Standard
```

Prepare the Standard checkout separately. `STANDARD_PIN` records the full
commit used by the Learn URLs; it is deliberately separate from the MCP
server's `tools/dacs-spec-mcp/SPEC_PIN`. The checker reads `git show SHA:path`
and `git cat-file` at that exact commit, regardless of the checkout's HEAD.
Missing objects fail; the checker disables Git's lazy fetching and refuses
promisor/partial repositories before object access, including on Git versions
that ignore the lazy-fetch control. Use a complete pinned checkout. CI checks out the pin
before running the tool. A pin update requires updating the Learn URLs and
making that commit available locally, then rerunning both commands.

## Supported forms

| Form | Handling |
| --- | --- |
| `[label](target)` and `![label](target)` | Single-line links/images, including nested brackets in labels, inline code in labels, balanced parentheses in paths, angle-wrapped destinations and optional quoted titles. Image destinations inside link labels (badges) are also checked, at the enclosing source line; their references reuse the document's definitions |
| `[label][ref]`, `[ref][]`, `[ref]` | Full, collapsed and defined shortcut reference links; single-line definitions, case/whitespace-insensitive labels; undefined full/collapsed references fail |
| `<https://…>`, `<mailto:…>` and bare `http://…` / `https://…` | Angle autolinks and bare HTTP(S) URLs outside code/link syntax; bare terminal prose punctuation and excess closing parentheses are excluded |
| `./page.md`, `../path/file.tsx`, `/repo/path`, `#heading` | Resolve from the source directory (or repository root for `/`), with percent-decoded paths/fragments and Markdown backslash escapes |
| A directory target, including the Learn index's Directory link | Must contain `README.md`; a fragment applies to that README |
| Markdown `#fragment` | ATX and Setext heading slugs, lowercase with punctuation removed and spaces changed to hyphens; preserve letters, numbers, `-` and `_`; duplicate slugs gain `-1`, `-2`, etc. Inline emphasis/code formatting and HTML tags are removed, entities decoded |
| `<a id="fragment"></a>` / `<a name="fragment"></a>` | Explicit HTML anchors, matched exactly |
| Standard `/blob/FULL_SHA/path.md#heading` | Require canonical HTTPS GitHub URL, the exact `STANDARD_PIN`, an existing Markdown blob and an existing heading/explicit anchor at that commit |
| Standard `/tree/FULL_SHA[/directory]` | Require the pin and an existing Git tree; no fragment |
| Standard repository root, issues, pulls, releases, commits and other non-content GitHub routes | Count as external navigation, without checking availability. Blob/tree routes still require the pin. Standard `raw`/`blame` routes on github.com and the raw-content host are refused, including at the pinned revision |

Fenced code, inline code and HTML comments are ignored as link sources.
Inline code requires equal-length backtick runs within a single paragraph;
code spans can cross a nonblank line, but cannot swallow another paragraph.
Backticks in a backtick fence's info text prevent it from opening a fence.
Indented lines without link-like syntax are treated as code. Indented lines
containing bracket/link syntax, URLs or HTML links fail with a line number:
use fenced blocks for code samples or unindent the link. This deliberately
refuses nested list links instead of silently skipping them.
Code blocks/comments do not create headings. Plain undefined shortcut
brackets are prose. External non-Standard destinations are counted and skipped,
so this is not an external-site availability check. Recognized bare Standard
URLs follow the same pin and anchor checks as inline and angle links.

This is a bounded Markdown subset, not a CommonMark renderer. Multiline link
syntax, Markdown inside HTML blocks, footnotes and reference-style images
with multiline definitions are outside its supported syntax; use the table's
forms in Learn pages. Single-line HTML `href`/`src` links, queries on checked links, and
fragments on non-Markdown files explicitly fail. GitHub source-line fragments
are outside this tool's heading-anchor support. New syntax needs a fixture and
an implementation change before use.

Multiline labels are refused within their paragraph, with their opening line
reported. An unmatched prose bracket does not consume a later paragraph, and
a label followed by parenthesized prose on the next line is not an inline link.
Within link labels only image destinations are recursively checked; ordinary
nested links are outside this subset. Heading support excludes front matter,
multiline Setext headings and headings in blockquotes/HTML. Slugs with unusual
Unicode characters may differ from GitHub; source-line and case-insensitive
fragment matching are not provided. Multiline HTML tags are not parsed. Only the canonical GitHub content host and
the explicitly refused raw-content host are recognized as Standard content;
external redirecting host aliases are not followed.

## CI scope

The `docs-links` job in `lint.yml` keeps that workflow's existing all-PR and
`main`/`phase0-completion` push triggers. This covers `docs/**`, checker/pin or
workflow edits, and changes/deletions to any relative target elsewhere in the
repository. There is no docs-only path filter that could miss a removed code
target. ESLint and all Directory checks retain their existing jobs and triggers.
