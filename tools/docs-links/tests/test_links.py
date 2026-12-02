import contextlib
import importlib.util
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("check_links", HERE.parent / "check_links.py")
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


class LinkChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workspace = tempfile.TemporaryDirectory(prefix="community-docs-links-")
        cls.base = Path(cls.workspace.name)
        cls.standard = cls.base / "standard"
        cls.standard.mkdir()
        cls.run_git("init", "--quiet")
        (cls.standard / "spec").mkdir()
        cls.source = cls.standard / "spec/TEST.md"
        cls.source.write_text((HERE / "fixtures/standard.md").read_text(encoding="utf-8"), encoding="utf-8")
        (cls.standard / "spec/data.txt").write_text("# Not a Markdown file\n", encoding="utf-8")
        cls.run_git("add", ".")
        cls.run_git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Pinned fixture")
        cls.pin = cls.run_git("rev-parse", "HEAD").strip()
        # Current HEAD and worktree deliberately lack the pinned anchor.
        cls.source.write_text("# Changed heading\n", encoding="utf-8")
        cls.run_git("add", ".")
        cls.run_git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Renamed heading")

    @classmethod
    def tearDownClass(cls):
        cls.workspace.cleanup()

    @classmethod
    def run_git(cls, *args):
        return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", "-C", str(cls.standard), *args], text=True, stderr=subprocess.PIPE)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=self.base)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.learn = self.root / "docs/learn"
        self.learn.mkdir(parents=True)
        self.target = (HERE / "fixtures/target.md").read_text(encoding="utf-8")
        for path, content in {
            "docs/learn/target.md": self.target,
            "docs/learn/a file(1).md": self.target,
            "docs/learn/image.png": "fixture",
            "reference-implementations/dacs-directory/README.md": "# Directory\n",
            "reference-implementations/dacs-directory/app/llms.txt/route.ts": "export {};\n",
            "AGENTS.md": "# Agents\n",
        }.items():
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(content, encoding="utf-8")

    def check_text(self, text):
        (self.learn / "page.md").write_text(text.replace("@PIN@", self.pin), encoding="utf-8")
        return checker.check(self.root, self.standard, self.pin)

    def check_fixture(self, name):
        return self.check_text((HERE / "fixtures" / name).read_text(encoding="utf-8"))

    def standard_link(self, suffix):
        return "[Standard](https://github.com/DACS-Agent-commerce/DACS-Standard/" + suffix + ")"

    def assert_rejected(self, text, reason):
        _, errors = self.check_text(text)
        self.assertTrue(errors)
        self.assertIn(reason, "\n".join(errors))

    def test_valid_fixture_matches_learn_link_forms(self):
        counts, errors = self.check_fixture("valid.md")
        self.assertEqual(errors, [])
        self.assertEqual(counts["pages"], 3)
        self.assertEqual(counts["standard"], 5)
        self.assertEqual(counts["relative"], 13)

    def test_missing_repository_file_fixture(self):
        _, errors = self.check_fixture("missing-file.md")
        self.assertEqual(len(errors), 1)
        self.assertIn("docs/learn/page.md:3:", errors[0])
        self.assertIn("missing repository file", errors[0])

    def test_missing_standard_anchor_fixture(self):
        _, errors = self.check_fixture("missing-anchor.md")
        self.assertEqual(len(errors), 1)
        self.assertIn("missing anchor #renamed-section", errors[0])

    def test_bare_moving_standard_url_rejected(self):
        self.assert_rejected("See https://github.com/DACS-Agent-commerce/DACS-Standard/blob/next/spec/TEST.md#634-service-listing for details.", "must use")

    def test_bare_pinned_standard_missing_anchor_rejected(self):
        self.assert_rejected("See https://github.com/DACS-Agent-commerce/DACS-Standard/blob/@PIN@/spec/TEST.md#gone for details.", "missing anchor #gone")

    def test_bare_external_url_is_counted(self):
        counts, errors = self.check_text("See https://example.invalid/path. More text.")
        self.assertEqual(errors, [])
        self.assertEqual(counts["external"], 1)

    def test_bare_pinned_standard_with_prose_punctuation_passes(self):
        counts, errors = self.check_text("See (https://github.com/DACS-Agent-commerce/DACS-Standard/blob/@PIN@/spec/TEST.md#634-service-listing).")
        self.assertEqual(errors, [])
        self.assertEqual(counts["standard"], 1)

    def test_indented_nested_list_link_rejected(self):
        self.assert_rejected("- parent\n    - child [broken](./gone.md)", "line 2: indented link syntax")

    def test_indented_list_paragraph_rejected(self):
        self.assert_rejected("1. step\n\n    See [broken](./gone.md).", "line 3: indented link syntax")

    def test_indented_code_without_link_syntax_still_ignored(self):
        self.assertEqual(self.check_text("    plain code\n\tmore code\n")[1], [])

    def test_indented_code_does_not_create_a_setext_anchor(self):
        self.assert_rejected("[bad](#plain-code)\n\n    Plain code\n---\n", "missing anchor #plain-code")

    def test_indented_reference_and_bare_urls_rejected(self):
        for text in ("    [ref]: ./gone.md", "\t[ref]", "    <https://example.invalid>", "    https://example.invalid"):
            with self.subTest(text=text):
                self.assert_rejected(text, "line 1: indented link syntax")

    def test_reads_pinned_objects_despite_later_head_and_dirty_worktree(self):
        self.assertNotEqual(self.pin, self.run_git("rev-parse", "HEAD").strip())
        self.source.write_text("# Uncommitted heading\n", encoding="utf-8")
        _, errors = self.check_text(self.standard_link("blob/@PIN@/spec/TEST.md#634-service-listing"))
        self.assertEqual(errors, [])

    def test_head_only_anchor_does_not_pass_for_old_pin(self):
        self.assert_rejected(self.standard_link("blob/@PIN@/spec/TEST.md#changed-heading"), "missing anchor")

    def test_moving_standard_branch_rejected(self):
        self.assert_rejected(self.standard_link("blob/next/spec/TEST.md#changed-heading"), "must use")

    def test_different_full_commit_rejected(self):
        head = self.run_git("rev-parse", "HEAD").strip()
        self.assert_rejected(self.standard_link("blob/" + head + "/spec/TEST.md"), "must use")

    def test_missing_standard_file_rejected(self):
        self.assert_rejected(self.standard_link("blob/@PIN@/spec/gone.md"), "object unavailable")

    def test_missing_standard_tree_rejected(self):
        self.assert_rejected(self.standard_link("tree/@PIN@/gone"), "object unavailable")

    def test_tree_link_cannot_name_blob_or_anchor(self):
        self.assert_rejected(self.standard_link("tree/@PIN@/spec/TEST.md"), "require a directory")
        self.assert_rejected(self.standard_link("tree/@PIN@#heading"), "no fragment")

    def test_blob_link_cannot_name_tree_or_non_markdown_file(self):
        self.assert_rejected(self.standard_link("blob/@PIN@/spec"), "blob links require a Markdown file")
        self.assert_rejected(self.standard_link("blob/@PIN@/spec/data.txt"), "blob links require a Markdown file")

    def test_http_standard_url_rejected(self):
        self.assert_rejected(self.standard_link("blob/@PIN@/spec/TEST.md").replace("https://", "http://"), "must use")

    def test_raw_standard_url_is_not_silently_skipped(self):
        self.assert_rejected("<https://raw.githubusercontent.com/DACS-Agent-commerce/DACS-Standard/@PIN@/spec/TEST.md>", "must use")

    def test_standard_raw_and_blame_views_are_refused(self):
        root = "https://github.com/DACS-Agent-commerce/DACS-Standard/"
        for route in ("raw", "blame", "RAW", "BlAmE"):
            for revision in ("next", "@PIN@"):
                url = root + route + "/" + revision + "/spec/TEST.md"
                for text in ("[view](" + url + ")", "See " + url + " now.", "<" + url + ">"):
                    with self.subTest(route=route, revision=revision, text=text):
                        counts, errors = self.check_text(text)
                        self.assertEqual(len(errors), 1)
                        self.assertIn("Standard link must use", errors[0])
                        self.assertEqual(counts["standard"], 1)
                        self.assertEqual(counts["external"], 0)

    def test_local_missing_anchor(self):
        self.assert_rejected("[local](./target.md#missing)", "missing anchor")

    def test_same_document_anchor_and_percent_decoding(self):
        _, errors = self.check_text("# Café heading\n\n[self](#caf%C3%A9-heading) [file](./a%20file(1).md#relative-target)")
        self.assertEqual(errors, [])

    def test_directory_requires_readme(self):
        (self.root / "empty").mkdir()
        self.assert_rejected("[empty](/empty/)", "missing repository file: empty/README.md")

    def test_path_cannot_resolve_outside_root(self):
        self.assert_rejected("[outside](../../../absent.md)", "outside the repository")

    def test_explicit_and_setext_standard_anchors(self):
        _, errors = self.check_text(self.standard_link("blob/@PIN@/spec/TEST.md#explicit-target") + "\n" + self.standard_link("blob/@PIN@/spec/TEST.md#setext-heading"))
        self.assertEqual(errors, [])

    def test_code_and_comments_are_not_anchors(self):
        self.assert_rejected(self.standard_link("blob/@PIN@/spec/TEST.md#not-an-anchor"), "missing anchor")
        self.assertEqual(checker.anchors("<!--\n# Hidden\n-->\n    # Indented\n~~~md\n# Fenced\n~~~\n# Visible"), {"visible"})

    def test_duplicate_slug_collisions(self):
        self.assertEqual(checker.anchors("# A\n# A-1\n# A\n# A"), {"a", "a-1", "a-2", "a-3"})

    def test_heading_markup_punctuation_and_closing_hashes(self):
        self.assertEqual(checker.anchors("# Close ###\n# Ends with hash#\n# _Italic_ and snake_case\n# A &amp; B: Café"), {"close", "ends-with-hash", "italic-and-snake_case", "a--b-café"})

    def test_inline_quoted_title_and_escaped_parentheses(self):
        _, errors = self.check_text("[label](./a%20file\\(1\\).md 'title (with parentheses)')")
        self.assertEqual(errors, [])

    def test_undefined_full_reference_rejected(self):
        self.assert_rejected("[label][missing]", "undefined reference")

    def test_unmatched_prose_bracket_does_not_hide_a_link(self):
        self.assert_rejected("An opening [ in prose, then [broken](./gone.md)", "missing repository file")

    def test_html_link_rejected_explicitly(self):
        self.assert_rejected('<a href="target.md">label</a>', "HTML links/images unsupported")

    def test_query_and_source_line_fragments_rejected(self):
        self.assert_rejected("[query](./target.md?raw=1)", "queries unsupported")
        self.assert_rejected("[code](../../AGENTS.md#L1)", "missing anchor")
        self.assert_rejected("[code](../../reference-implementations/dacs-directory/app/llms.txt/route.ts#L1)", "only on Markdown")

    def test_malformed_links_and_encoding_fail(self):
        self.assert_rejected("[broken](./target.md", "unterminated inline link")
        self.assert_rejected("[broken](./bad%path)", "invalid percent encoding")

    def test_multiline_links_fail_explicitly(self):
        self.assert_rejected("[label\ncontinued](./gone.md)", "multiline links unsupported")

    def test_stray_backticks_in_separate_paragraphs_do_not_hide_links(self):
        self.assert_rejected("The ` character.\n\n[broken](./gone.md)\n\nAnother ` here.", "missing repository file")

    def test_one_line_triple_backtick_span_is_not_a_fence(self):
        self.assert_rejected("``` not a fence ``` text\n\n[broken](./gone.md)", "missing repository file")

    def test_inline_code_delimiters_require_equal_run_lengths(self):
        self.assert_rejected("A ` literal then `` [broken](./gone.md) text.", "missing repository file")
        for text in ("`[code](./gone.md)`", "``one ` [code](./gone.md)``", "`multi\nline [code](./gone.md)`"):
            with self.subTest(text=text):
                self.assertEqual(self.check_text(text)[1], [])

    def test_missing_badge_image_uses_enclosing_link_source_line(self):
        _, errors = self.check_text("# Page\n\n[![badge](./gone.png)](./target.md)")
        self.assertEqual(len(errors), 1)
        self.assertIn("docs/learn/page.md:3:", errors[0])
        self.assertIn("gone.png", errors[0])

    def test_valid_local_badge_checks_both_destinations_once(self):
        counts, errors = self.check_text("[![badge](./image.png)](./target.md)")
        self.assertEqual(errors, [])
        self.assertEqual(counts["relative"], 2)

    def test_external_badge_counts_both_destinations_once(self):
        counts, errors = self.check_text("[![badge](https://img.example.invalid/b.svg)](https://docs.example.invalid)")
        self.assertEqual(errors, [])
        self.assertEqual(counts["external"], 2)

    def test_badge_reference_reuses_document_definitions(self):
        counts, errors = self.check_text("[![badge][icon]](./target.md)\n\n[icon]: ./image.png")
        self.assertEqual(errors, [])
        self.assertEqual(counts["relative"], 2)

    def test_plain_url_in_link_label_is_not_an_additional_link(self):
        counts, errors = self.check_text("[https://github.com/DACS-Agent-commerce/DACS-Standard/blob/next/spec/TEST.md](./target.md)")
        self.assertEqual(errors, [])
        self.assertEqual(counts["relative"], 1)
        self.assertEqual(counts["standard"], 0)

    def test_prose_brackets_do_not_become_multiline_links(self):
        for separator in ("\n", "\n\n"):
            with self.subTest(separator=separator):
                counts, errors = self.check_text("The interval [0, 1) is half-open." + separator + "[ok](./target.md)")
                self.assertEqual(errors, [])
                self.assertEqual(counts["relative"], 1)
        self.assertEqual(self.check_text("See the note [RFC]\n(which is informative).")[1], [])

    def test_multiline_link_error_reports_opening_line(self):
        self.assert_rejected("# Title\n\n[real\nlabel](./target.md)", "line 3: multiline links unsupported")

    def test_standard_navigation_is_external_but_content_stays_pinned(self):
        root = "https://github.com/DACS-Agent-commerce/DACS-Standard"
        text = " ".join("[nav](" + root + route + ")" for route in ("", "/", "/issues/1#comment", "/pull/2", "/releases/tag/v0.4", "/commits/next"))
        counts, errors = self.check_text(text)
        self.assertEqual(errors, [])
        self.assertEqual(counts["external"], 6)
        self.assertEqual(counts["standard"], 0)
        self.assert_rejected(self.standard_link("tree/next/spec"), "must use")
        self.assert_rejected(self.standard_link("BLOB/next/spec/TEST.md"), "must use")

    def test_target_deletion_is_detected_without_a_docs_edit(self):
        text = "[Directory](../../reference-implementations/dacs-directory)"
        self.assertEqual(self.check_text(text)[1], [])
        (self.root / "reference-implementations/dacs-directory/README.md").unlink()
        self.assert_rejected(text, "missing repository file")

    def test_external_sites_are_counted_without_fetch(self):
        counts, errors = self.check_text("[external](https://example.invalid/path) <mailto:person@example.invalid>")
        self.assertEqual(errors, [])
        self.assertEqual(counts["external"], 2)

    def test_empty_selection_fails(self):
        with tempfile.TemporaryDirectory(dir=self.base) as empty:
            with self.assertRaisesRegex(ValueError, "no Markdown files selected"):
                checker.check(Path(empty), self.standard, self.pin)

    def test_missing_pinned_objects_fail_without_fetch(self):
        with self.assertRaisesRegex(ValueError, "object unavailable"):
            checker.check(self.root, self.standard, "0" * 40)

    def test_partial_clone_fails_without_fetching_missing_blobs(self):
        self.run_git("config", "uploadpack.allowFilter", "true")
        partial = self.root / "partial-standard"
        subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "clone", "--filter=blob:none", "--no-checkout", self.standard.as_uri(), str(partial)], check=True, capture_output=True)
        def missing():
            output = subprocess.check_output(["git", "-C", str(partial), "rev-list", "--objects", "--all", "--missing=print"], text=True)
            return {line for line in output.splitlines() if line.startswith("?")}
        before = missing()
        self.assertTrue(before, "fixture must actually omit blobs")
        with self.assertRaisesRegex(ValueError, "promisor Standard repository unsupported"):
            checker.check(self.root, partial, self.pin)
        self.assertEqual(missing(), before)

    def call_main(self, text, standard=None):
        (self.learn / "page.md").write_text(text, encoding="utf-8")
        (self.root / "STANDARD_PIN").write_text(self.pin + "\n", encoding="utf-8")
        argv = ["check_links.py", "--root", str(self.root), "--standard-repo", str(standard or self.standard)]
        with patch.object(checker, "HERE", self.root), patch("sys.argv", argv), contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err:
            result = checker.main()
        return result, out.getvalue(), err.getvalue()

    def test_main_broken_link_returns_one_and_reports_stderr(self):
        result, out, err = self.call_main("[broken](./gone.md)")
        self.assertEqual(result, 1)
        self.assertIn("errors=1", out)
        self.assertIn("missing repository file", err)

    def test_main_clean_root_returns_zero(self):
        result, out, err = self.call_main("[valid](./target.md)")
        self.assertEqual(result, 0)
        self.assertIn("errors=0", out)
        self.assertEqual(err, "")

    def test_main_missing_pin_returns_one(self):
        empty = self.root / "empty-standard"
        subprocess.run(["git", "init", "--quiet", str(empty)], check=True, capture_output=True)
        result, _, err = self.call_main("[valid](./target.md)", empty)
        self.assertEqual(result, 1)
        self.assertIn("pinned Standard object unavailable", err)

    def test_pin_validation_and_ci_output(self):
        pinfile = self.root / "pin"
        pinfile.write_text("next\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "full lowercase commit SHA"):
            checker.read_pin(pinfile)
        with patch("sys.argv", ["check_links.py", "--print-standard-pin"]), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(checker.main(), 0)
        self.assertEqual(output.getvalue(), "sha=" + checker.read_pin(HERE.parent / "STANDARD_PIN") + "\n")


if __name__ == "__main__":
    unittest.main()
