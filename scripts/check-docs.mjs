import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const errors = [];

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function fail(message) {
  errors.push(message);
}

const vision = read("docs/VISION.md");
const openDecisions = read("docs/OPEN-DECISIONS.md");
const definitions = new Set();
for (const match of vision.matchAll(/^\| (V-[A-Z0-9-]+) \|/gm)) {
  const id = match[1];
  if (definitions.has(id)) fail(`VISION: duplicate ID ${id}`);
  definitions.add(id);
}

const coverageDocs = [
  "docs/architecture.md",
  "docs/domain-model.md",
  "docs/event-model.md",
  "docs/permissions.md",
  "docs/control-api.md",
  "docs/context-control.md",
  "docs/plan.md",
  "docs/subagents.md",
  "docs/provider-runtime.md",
  "docs/agent-loop.md",
  "docs/design/phase-0-harness_v5.md",
];

for (const relativePath of coverageDocs) {
  if (!read(relativePath).includes("## VISION coverage")) {
    fail(`${relativePath}: missing VISION coverage section`);
  }
}

for (const fileName of fs.readdirSync(path.join(root, "docs/adr"))) {
  if (!/^\d{4}-.+\.md$/.test(fileName)) continue;
  const relativePath = path.join("docs/adr", fileName);
  if (!read(relativePath).includes("**VISION landing:**")) {
    fail(`${relativePath}: missing VISION landing`);
  }
}

const odSections = openDecisions.split(/^## /m).slice(1);
for (const section of odSections) {
  const heading = section.split("\n", 1)[0];
  if (!section.includes("**VISION landing:**")) {
    fail(`OPEN-DECISIONS section ${heading}: missing VISION landing`);
  }
}

const anchors = new Set(
  [...openDecisions.matchAll(/<a id="([^"]+)"><\/a>/g)].map(
    (match) => match[1],
  ),
);
for (const anchor of vision.matchAll(/\]\(\.\/OPEN-DECISIONS\.md#([^\)]+)\)/g)) {
  if (!anchors.has(anchor[1])) {
    fail(`VISION: missing OPEN-DECISIONS anchor #${anchor[1]}`);
  }
}

const markdownFiles = ["AGENTS.md", "CLAUDE.md", "README.md", "CONTEXT.md"];
function walk(directory) {
  for (const entry of fs.readdirSync(path.join(root, directory), {
    withFileTypes: true,
  })) {
    const relativePath = path.join(directory, entry.name);
    if (["waste", "deprecated", "archive", "old", "backup", "test"].includes(entry.name)) {
      continue;
    }
    if (entry.isDirectory()) walk(relativePath);
    else if (entry.isFile() && entry.name.endsWith(".md")) markdownFiles.push(relativePath);
  }
}
walk("docs");

const referencedIds = new Set();
for (const relativePath of markdownFiles) {
  const contents = read(relativePath);
  for (const match of contents.matchAll(/`(V-[^`]+)`/g)) {
    const id = match[1];
    if (!/^V-[A-Z0-9-]+$/.test(id)) {
      fail(`${relativePath}: invalid VISION ID reference \`${id}\``);
      continue;
    }
    referencedIds.add(id);
  }
}
for (const id of referencedIds) {
  if (!definitions.has(id)) fail(`${id}: reference has no VISION definition`);
}

if (read("docs/retro/docs-content-audit_v1.md").includes("~")) {
  fail("docs/retro/docs-content-audit_v1.md: contains half-width ~");
}

if (errors.length > 0) {
  console.error(errors.map((error) => `✗ ${error}`).join("\n"));
  process.exitCode = 1;
} else {
  console.log(`docs:check passed (${definitions.size} VISION IDs, ${coverageDocs.length} coverage docs)`);
}
