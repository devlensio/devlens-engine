import fs from "fs";
import os from "os";
import path from "path";
import type { RouteNode } from "../types.js";
import { analyzeAppRouter } from "./appRouter.js";

function createRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "devlens-approuter-test-"));
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

const stub = (name: string) => `export default function ${name}() { return null; }`;

describe("analyzeAppRouter boundary files", () => {
  it("gives not-found/error/loading their own URL segment", () => {
    const repoPath = createRepo({
      "src/app/page.jsx": stub("Home"),
      "src/app/not-found.jsx": stub("NotFound"),
      "src/app/error.jsx": stub("Error"),
      "src/app/loading.jsx": stub("Loading"),
    });

    const routes = analyzeAppRouter(repoPath);
    const byType = (t: string) => routes.find((r) => r.type === (t as RouteNode["type"]));

    expect(byType("PAGE")?.urlPath).toBe("/");
    expect(byType("NOT_FOUND")?.urlPath).toBe("/not-found");
    expect(byType("ERROR")?.urlPath).toBe("/error");
    expect(byType("LOADING")?.urlPath).toBe("/loading");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("nests a boundary under its parent segment", () => {
    const repoPath = createRepo({
      "src/app/anime/[id]/page.jsx": stub("Detail"),
      "src/app/anime/[id]/error.jsx": stub("DetailError"),
      "src/app/anime/[id]/not-found.jsx": stub("DetailMissing"),
    });

    const routes = analyzeAppRouter(repoPath);
    const url = (t: string) => routes.find((r) => r.type === (t as RouteNode["type"]))?.urlPath;

    expect(url("PAGE")).toBe("/anime/:id");
    expect(url("ERROR")).toBe("/anime/:id/error");
    expect(url("NOT_FOUND")).toBe("/anime/:id/not-found");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("no longer collides with the page at the same path", () => {
    const repoPath = createRepo({
      "src/app/page.jsx": stub("Home"),
      "src/app/not-found.jsx": stub("NotFound"),
      "src/app/about/page.jsx": stub("About"),
      "src/app/about/loading.jsx": stub("AboutLoading"),
    });

    const routes = analyzeAppRouter(repoPath);
    const seen = new Map<string, string>();
    for (const r of routes) {
      const clash = seen.get(r.urlPath);
      expect(clash).toBeUndefined();
      seen.set(r.urlPath, r.filePath);
    }

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("recognises every Next.js app-router routing file", () => {
    const repoPath = createRepo({
      "src/app/page.jsx": stub("Home"),
      "src/app/layout.jsx": stub("Layout"),
      "src/app/template.jsx": stub("Template"),
      "src/app/loading.jsx": stub("Loading"),
      "src/app/error.jsx": stub("Error"),
      "src/app/global-error.jsx": stub("GlobalError"),
      "src/app/not-found.jsx": stub("NotFound"),
      "src/app/global-not-found.jsx": stub("GlobalNotFound"),
      "src/app/default.jsx": stub("Default"),
      "src/app/feed/route.js": "export function GET() { return new Response('ok'); }",
    });

    const routes = analyzeAppRouter(repoPath);
    const typeOf = (file: string) => routes.find((r) => r.filePath === file)?.type;

    expect(typeOf("src/app/page.jsx")).toBe("PAGE");
    expect(typeOf("src/app/layout.jsx")).toBe("LAYOUT");
    expect(typeOf("src/app/template.jsx")).toBe("TEMPLATE");
    expect(typeOf("src/app/loading.jsx")).toBe("LOADING");
    expect(typeOf("src/app/error.jsx")).toBe("ERROR");
    expect(typeOf("src/app/global-error.jsx")).toBe("GLOBAL_ERROR");
    expect(typeOf("src/app/not-found.jsx")).toBe("NOT_FOUND");
    expect(typeOf("src/app/global-not-found.jsx")).toBe("GLOBAL_NOT_FOUND");
    expect(typeOf("src/app/default.jsx")).toBe("DEFAULT");
    expect(typeOf("src/app/feed/route.js")).toBe("API_ROUTE");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("rejects route handlers written as JSX", () => {
    const repoPath = createRepo({
      "src/app/feed/route.jsx": "export default function R() { return null; }",
    });

    expect(analyzeAppRouter(repoPath)).toHaveLength(0);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("gives wrapper files their own segment so none collide", () => {
    const repoPath = createRepo({
      "src/app/page.jsx": stub("Home"),
      "src/app/template.jsx": stub("Template"),
      "src/app/default.jsx": stub("Default"),
      "src/app/global-error.jsx": stub("GlobalError"),
    });

    const routes = analyzeAppRouter(repoPath);
    const urls = new Map(routes.map((r) => [r.type, r.urlPath]));

    expect(urls.get("PAGE")).toBe("/");
    expect(urls.get("TEMPLATE")).toBe("/template");
    expect(urls.get("DEFAULT")).toBe("/default");
    expect(urls.get("GLOBAL_ERROR")).toBe("/global-error");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("keeps page routes untouched", () => {
    const repoPath = createRepo({
      "src/app/page.jsx": stub("Home"),
      "src/app/watchlist/[id]/page.jsx": stub("Watchlist"),
    });

    const routes = analyzeAppRouter(repoPath);
    const watchlist = routes.find((r) => r.filePath === "src/app/watchlist/[id]/page.jsx");

    expect(watchlist?.urlPath).toBe("/watchlist/:id");
    expect(watchlist?.isDynamic).toBe(true);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });
});