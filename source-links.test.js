const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const html = fs.readFileSync(require("node:path").join(__dirname, "feed-generator.html"), "utf8");
const code = html.slice(html.indexOf("    function publishedUrlForSource("), html.indexOf("    function sourceIntervalLabel("));

function context(sources, workspaces, feeds) {
  const state = {
    projectSources: sources, sourceWorkspaces: workspaces, currentProject: { id: "project-a" }, runtimeMode: "internal",
    activeSourceId: "", appState: {}, sourceWorkspacesStorageKey: "workspaces",
    localStorage: { setItem() {} }, saveProjectSources() {}, renderGeneratedLink() {},
    renderSourceWorkspace() {}, renderProjectSources() {}, scheduleProjectStateSync() {},
    normalizeFeedUrl: value => String(value || "").replace(/\/$/, ""),
    feedSlugFromUrl: value => String(value).split("/").pop().replace(/\.php$/, ""),
    fetch: async () => ({ ok: true, json: async () => ({ feeds }) })
  };
  vm.createContext(state);
  vm.runInContext(code, state);
  return state;
}

test("uses the link saved in the corresponding source workspace", () => {
  const source = { id: "one" };
  const app = context([source], { one: { generatedLink: "https://example.test/f/one.php" } }, []);
  assert.equal(app.publishedUrlForSource(source), "https://example.test/f/one.php");
});

test("recovers only an unambiguous published feed from the same project and source", async () => {
  const sources = [{ id: "one", url: "https://example.test/source.xml" }, { id: "two", url: "https://example.test/ambiguous.xml" }];
  const app = context(sources, { one: {} }, [
    { projectId: "project-a", sourceUrl: sources[0].url, url: "https://example.test/f/one.php", slug: "one" },
    { projectId: "project-b", sourceUrl: sources[0].url, url: "https://example.test/f/other.php", slug: "other" },
    { projectId: "project-a", sourceUrl: sources[1].url, url: "https://example.test/f/two.php", slug: "two" },
    { projectId: "project-a", sourceUrl: sources[1].url, url: "https://example.test/f/three.php", slug: "three" }
  ]);
  await app.restoreSourcePublishedLinks();
  assert.equal(sources[0].publishedUrl, "https://example.test/f/one.php");
  assert.equal(app.sourceWorkspaces.one.generatedLink, sources[0].publishedUrl);
  assert.equal(sources[1].publishedUrl, undefined);
});
