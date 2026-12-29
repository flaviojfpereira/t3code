import { describe, expect, it } from "vite-plus/test";

import {
  isRootAgentsImportStub,
  parseMarkdownRuleHeadings,
  spliceMarkdownRule,
} from "./projectRuleMarkdown.ts";

describe("isRootAgentsImportStub", () => {
  it("matches only root CLAUDE.md containing @AGENTS.md", () => {
    expect(isRootAgentsImportStub("CLAUDE.md", "@AGENTS.md\n")).toBe(true);
    expect(isRootAgentsImportStub("CLAUDE.md", "\uFEFF  @AGENTS.md  \r\n")).toBe(true);
    expect(isRootAgentsImportStub(".claude/CLAUDE.md", "@AGENTS.md\n")).toBe(false);
    expect(isRootAgentsImportStub("CLAUDE.md", "@OTHER.md\n")).toBe(false);
    expect(isRootAgentsImportStub("CLAUDE.md", "@AGENTS.md\nExtra rule\n")).toBe(false);
    expect(isRootAgentsImportStub("AGENTS.md", "@AGENTS.md\n")).toBe(false);
  });
});

describe("parseMarkdownRuleHeadings and spliceMarkdownRule", () => {
  it("handles duplicate and nested headings, ignores fenced examples, and inserts before subsections", () => {
    const source = [
      "# Project",
      "",
      "## Verifying",
      "",
      "Run focused tests first.",
      "",
      "```md",
      "## Fake Heading Inside Fence",
      "### Also Fake",
      "```",
      "",
      "### Browser",
      "",
      "Use isolated state.",
      "",
      "## Setup",
      "",
      "First setup section.",
      "",
      "## Setup",
      "",
      "Second setup section.",
      "",
    ].join("\n");

    const headings = parseMarkdownRuleHeadings(source);
    expect(headings.map((h) => ({ breadcrumb: h.breadcrumb, line: h.line }))).toEqual([
      { breadcrumb: ["Project"], line: 1 },
      { breadcrumb: ["Project", "Verifying"], line: 3 },
      { breadcrumb: ["Project", "Verifying", "Browser"], line: 12 },
      { breadcrumb: ["Project", "Setup"], line: 16 },
      { breadcrumb: ["Project", "Setup"], line: 20 },
    ]);

    const verifying = headings[1]!;
    expect(verifying.nextHeading?.title).toBe("Browser");
    const splicedVerifying = spliceMarkdownRule(source, "- Run `vp run check:changed`.", {
      kind: "heading",
      headingId: verifying.id,
    });
    expect(splicedVerifying?.contents).toBe(
      [
        "# Project",
        "",
        "## Verifying",
        "",
        "Run focused tests first.",
        "",
        "```md",
        "## Fake Heading Inside Fence",
        "### Also Fake",
        "```",
        "",
        "- Run `vp run check:changed`.",
        "",
        "### Browser",
        "",
        "Use isolated state.",
        "",
        "## Setup",
        "",
        "First setup section.",
        "",
        "## Setup",
        "",
        "Second setup section.",
        "",
      ].join("\n"),
    );

    const secondSetup = headings[4]!;
    const splicedSecondSetup = spliceMarkdownRule(source, "- Second rule.", {
      kind: "heading",
      headingId: secondSetup.id,
    });
    expect(splicedSecondSetup?.contents).toContain("Second setup section.\n\n- Second rule.\n");
    expect(splicedSecondSetup?.contents).toContain("First setup section.\n\n## Setup\n");
  });

  it("preserves frontmatter, CRLF line endings, and unrelated bytes", () => {
    const source = [
      "---",
      "title: Rules",
      "owner: team",
      "---",
      "",
      "# Rules",
      "",
      "## Testing",
      "",
      "Keep tests fast.  ",
      "",
      "## Taste",
      "",
      "Keep diffs small.",
      "",
    ].join("\r\n");

    const headings = parseMarkdownRuleHeadings(source);
    expect(headings.map((h) => ({ title: h.title, line: h.line }))).toEqual([
      { title: "Rules", line: 6 },
      { title: "Testing", line: 8 },
      { title: "Taste", line: 12 },
    ]);

    const testing = headings[1]!;
    const spliced = spliceMarkdownRule(source, "- Avoid sleeps.\n- Prefer fakes.", {
      kind: "heading",
      headingId: testing.id,
    });
    expect(spliced?.eol).toBe("\r\n");
    expect(spliced?.contents).toBe(
      [
        "---",
        "title: Rules",
        "owner: team",
        "---",
        "",
        "# Rules",
        "",
        "## Testing",
        "",
        "Keep tests fast.  ",
        "",
        "- Avoid sleeps.",
        "- Prefer fakes.",
        "",
        "## Taste",
        "",
        "Keep diffs small.",
        "",
      ].join("\r\n"),
    );
  });

  it("appends cleanly at the end of empty and non-empty files and rejects blank rules", () => {
    expect(spliceMarkdownRule("# Rules\n", "   \n\t\n", { kind: "end" })).toBeNull();
    expect(spliceMarkdownRule("", "- Always run checks.", { kind: "end" })?.contents).toBe(
      "- Always run checks.\n",
    );
    expect(
      spliceMarkdownRule("# Rules\n\nExisting.\n\n\n", "- Added.", { kind: "end" })?.contents,
    ).toBe("# Rules\n\nExisting.\n\n\n- Added.\n");
  });

  it("produces boundary preview lines showing preceding content and following subsection", () => {
    const before = "## Parent\n\nDirect note.\n\n### Child\n\nChild note.\n";
    const [parent] = parseMarkdownRuleHeadings(before);
    const spliced = spliceMarkdownRule(before, "- Direct rule.", {
      kind: "heading",
      headingId: parent!.id,
    });
    const diff = spliced!.previewLines;
    expect(diff.some((line) => line.kind === "context" && line.text === "Direct note.")).toBe(true);
    expect(diff.some((line) => line.kind === "add" && line.text === "- Direct rule.")).toBe(true);
    expect(diff.some((line) => line.kind === "context" && line.text === "### Child")).toBe(true);
  });
});
