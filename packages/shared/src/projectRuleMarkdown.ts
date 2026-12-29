import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { maskMarkdownFrontmatter } from "./markdownFrontmatter.ts";

export const PROJECT_RULE_CANDIDATE_PATHS = [
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "GEMINI.md",
  ".github/copilot-instructions.md",
] as const;

export type ProjectRuleCandidatePath = (typeof PROJECT_RULE_CANDIDATE_PATHS)[number];

export interface MarkdownRuleHeading {
  readonly id: string;
  readonly title: string;
  readonly breadcrumb: ReadonlyArray<string>;
  readonly line: number;
  readonly nextHeading: {
    readonly title: string;
    readonly line: number;
    readonly lineStartOffset: number;
  } | null;
}

export type MarkdownRulePlacement =
  | { readonly kind: "end" }
  | { readonly kind: "heading"; readonly headingId: string };

export interface RuleDiffLine {
  readonly kind: "context" | "add";
  readonly lineNumber: number;
  readonly text: string;
}

const markdownParser = unified().use(remarkParse);

export function isRootAgentsImportStub(relativePath: string, contents: string): boolean {
  return relativePath === "CLAUDE.md" && contents.replace(/^\uFEFF/, "").trim() === "@AGENTS.md";
}

function headingText(node: Nodes): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "image") return node.alt ?? "";
  return "children" in node ? node.children.map(headingText).join("") : "";
}

export function parseMarkdownRuleHeadings(source: string): MarkdownRuleHeading[] {
  const stack: Array<{ depth: number; title: string }> = [];
  const headings = markdownParser
    .parse(maskMarkdownFrontmatter(source))
    .children.flatMap((node) => {
      if (node.type !== "heading" || node.position?.start.offset === undefined) return [];
      const { offset, line, column } = node.position.start;
      const title = headingText(node).replace(/\s+/g, " ").trim();
      while (stack.length && stack[stack.length - 1]!.depth >= node.depth) stack.pop();
      stack.push({ depth: node.depth, title });
      return [
        {
          id: String(offset),
          title,
          line,
          lineStartOffset: offset - column + 1,
          breadcrumb: stack.map((item) => item.title),
        },
      ];
    });
  return headings.map((heading, index) => ({
    ...heading,
    nextHeading: headings[index + 1] ?? null,
  }));
}

export function spliceMarkdownRule(
  source: string,
  ruleText: string,
  placement: MarkdownRulePlacement,
  headings?: ReadonlyArray<MarkdownRuleHeading>,
) {
  if (!ruleText.trim()) return null;
  const heading =
    placement.kind === "heading"
      ? (headings ?? parseMarkdownRuleHeadings(source)).find((h) => h.id === placement.headingId)
      : null;
  if (heading === undefined) return null;
  const eol = source.match(/\r?\n/)?.[0] ?? "\n";
  const rule = ruleText
    .trimEnd()
    .replace(/^(?:[ \t]*\r?\n)+/, "")
    .replace(/\r\n?|\n/g, eol);
  const boundary = heading?.nextHeading?.lineStartOffset ?? source.length;
  const before = source.slice(0, boundary);
  const after = source.slice(boundary);
  const separator =
    !before || before.endsWith(eol + eol) ? "" : before.endsWith(eol) ? eol : eol + eol;
  const inserted = separator + rule + eol + (after ? eol : "");
  const contents = before + inserted + after;

  // Native previews need only the lines around this insertion.
  const lines = contents.split(eol);
  const start = before ? before.split(eol).length - Number(before.endsWith(eol)) : 0;
  const end =
    boundary + inserted.length === contents.length
      ? lines.length - 1
      : lines.length - after.split(eol).length;
  const from = Math.max(0, start - 3);
  const previewLines = lines
    .slice(from, Math.min(lines.length - Number(contents.endsWith(eol)), end + 3))
    .map((text, index): RuleDiffLine => ({
      text,
      lineNumber: from + index + 1,
      kind: from + index >= start && from + index < end ? "add" : "context",
    }));
  return { contents, eol, heading, previewLines };
}
