import assert from "node:assert/strict";
import test from "node:test";
import { resolveProjectLink } from "../src/lib/project-link.ts";

const project = "/data/projects/demo";
test("Chat links to a project note retain folders and decode the filename exactly once", () => {
  for (const prefix of ["", "./", "@", "/", project + "/"]) {
    assert.deepEqual(resolveProjectLink(prefix + "memory/ideas/A%20%231.md#section", project), {
      scope: "project", path: "ideas/A #1.md",
    });
  }
});
test("Markdown previews resolve sibling notes in their original scope", () => {
  for (const scope of ["project", "workspace", "environment"] as const) {
    assert.deepEqual(resolveProjectLink("../index.md", project, { scope, path: "ideas/plan.md" }), { scope, path: "index.md" });
  }
  assert.deepEqual(resolveProjectLink("../src/index.ts", project, { scope: "project", path: "plan.md" }), { root: project, path: "src/index.ts" });
});
test("Windows and attached roots resolve to the original root and a relative file", () => {
  assert.deepEqual(resolveProjectLink("/c:/Demo/memory/ideas.md", "C:\\Demo"), { scope: "project", path: "ideas.md" });
  assert.deepEqual(resolveProjectLink("/attached/src/index.ts#L3", project, undefined, ["/attached"]), { root: "/attached", path: "src/index.ts" });
});
test("Reject malformed paths and traversal outside the selected root", () => {
  for (const href of ["%00", "%xy", "../a.md", "%2e%2e/a", project + "-other/foo", "/other/file", "/memory/project/../secret.md"]) {
    assert.equal(resolveProjectLink(href, project), null);
  }
});
