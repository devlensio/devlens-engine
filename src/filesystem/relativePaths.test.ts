import fs from "fs";
import os from "os";
import path from "path";
import type { BackendRouteNode, Framework, ProjectFingerprint, RouteNode } from "../types.js";
import { toRepoRelative, relativizeRoutes } from "./relativePaths.js";
import { analyzeFilesystem } from "./index.js";
import { routesToCodeNodes } from "../pipeline/index.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function createRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "devlens-relpath-test-"));
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

function fingerprint(framework: Framework, router: ProjectFingerprint["router"]): ProjectFingerprint {
  return {
    language: "typescript",
    projectType: "frontend",
    framework,
    router,
    stateManagement: ["context-only"],
    dataFetching: ["fetch"],
    databases: [],
    rawDependencies: {},
  };
}

const expectRelative = (value: string, repoPath: string) => {
  expect(path.isAbsolute(value)).toBe(false);
  expect(value).not.toContain(repoPath);
};

// ─── toRepoRelative ───────────────────────────────────────────────────────────

describe("toRepoRelative", () => {
  const repoPath = path.join(path.sep, "tmp", "devlens", "clones", "01a237b6-be4d-7000-be7e-47d81efef57a");

  it("strips the clone root from an absolute path", () => {
    expect(toRepoRelative(repoPath, path.join(repoPath, "src/app/page.tsx"))).toBe("src/app/page.tsx");
  });

  it("is idempotent on an already-relative path", () => {
    expect(toRepoRelative(repoPath, "src/app/page.tsx")).toBe("src/app/page.tsx");
  });

  it("keeps dynamic and group segments intact", () => {
    const abs = path.join(repoPath, "src/app/watchlist/[id]/page.jsx");
    expect(toRepoRelative(repoPath, abs)).toBe("src/app/watchlist/[id]/page.jsx");
  });

  it("normalises backslashes to forward slashes", () => {
    const windows = ["C:", "repo", "src", "app", "page.tsx"].join(path.sep);
    expect(toRepoRelative(["C:", "repo"].join(path.sep), windows)).not.toContain("\\");
  });

  it("returns a stable token for the repo root itself", () => {
    expect(toRepoRelative(repoPath, repoPath)).toBe(".");
  });

  it("returns the input unchanged when empty", () => {
    expect(toRepoRelative(repoPath, "")).toBe("");
  });
});

// ─── relativizeRoutes ─────────────────────────────────────────────────────────

describe("relativizeRoutes", () => {
  const repoPath = path.join(path.sep, "tmp", "repo");
  const abs = (p: string) => path.join(repoPath, p);

  const route = (over: Partial<RouteNode> = {}): RouteNode => ({
    type: "PAGE",
    urlPath: "/",
    filePath: abs("src/app/page.tsx"),
    isDynamic: false,
    isCatchAll: false,
    isGroupRoute: false,
    ...over,
  });

  it("rewrites filePath", () => {
    expect(relativizeRoutes([route()], repoPath)[0]!.filePath).toBe("src/app/page.tsx");
  });

  it("rewrites layoutPath when present", () => {
    const [out] = relativizeRoutes([route({ layoutPath: abs("src/app/layout.tsx") })], repoPath);
    expect(out!.layoutPath).toBe("src/app/layout.tsx");
  });

  it("does not add a layoutPath key to routes that have none", () => {
    const [out] = relativizeRoutes([route()], repoPath);
    expect("layoutPath" in out!).toBe(false);
  });

  it("does not mutate the input route", () => {
    const input = route({ layoutPath: abs("src/app/layout.tsx") });
    relativizeRoutes([input], repoPath);
    expect(path.isAbsolute(input.filePath)).toBe(true);
    expect(path.isAbsolute(input.layoutPath!)).toBe(true);
  });

  it("handles backend routes, which carry no layoutPath", () => {
    const backend: BackendRouteNode = {
      type: "BACKEND_ROUTE",
      urlPath: "/api/health",
      filePath: abs("src/server/router.ts"),
      httpMethod: "GET",
      framework: "bun",
      isDynamic: false,
    };
    expect(relativizeRoutes([backend], repoPath)[0]!.filePath).toBe("src/server/router.ts");
  });

  it("returns an empty array for empty input", () => {
    expect(relativizeRoutes([], repoPath)).toEqual([]);
  });
});

// ─── Scanner integration ──────────────────────────────────────────────────────
//
// Regression: every route producer used to emit absolute filesystem paths,
// which then reached commits.routes and the public graph response.

describe("route scanners emit repo-relative paths", () => {
  it("app router — nested page, layout and middleware", () => {
    const repoPath = createRepo({
      "src/app/page.tsx": "export default function Home() { return null; }",
      "src/app/watchlist/[id]/page.jsx": "export default function Watchlist() { return null; }",
      "src/app/watchlist/layout.tsx": "export default function L({ children }) { return children; }",
      "middleware.ts": "export function middleware() {}",
    });

    const routes = analyzeFilesystem(repoPath, fingerprint("nextjs", "app"));
    expect(routes.length).toBeGreaterThan(0);

    for (const route of routes) {
      expectRelative(route.filePath, repoPath);
      if ("layoutPath" in route && route.layoutPath) expectRelative(route.layoutPath, repoPath);
    }

    expect(JSON.stringify(routes)).not.toContain(repoPath);
    const watchlist = routes.find((r): r is RouteNode => r.urlPath === "/watchlist/:id");
    expect(watchlist?.filePath).toBe("src/app/watchlist/[id]/page.jsx");

    const home = routes.find((r): r is RouteNode => r.urlPath === "/");
    expect(home?.layoutPath).toBeUndefined();

    const middleware = routes.find((r): r is RouteNode => r.type === "MIDDLEWARE");
    expect(middleware?.filePath).toBe("middleware.ts");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("app router — page reports its nearest layout as relative", () => {
    const repoPath = createRepo({
      "src/app/dashboard/layout.tsx": "export default function L({ children }) { return children; }",
      "src/app/dashboard/page.tsx": "export default function P() { return null; }",
    });

    const routes = analyzeFilesystem(repoPath, fingerprint("nextjs", "app"));
    const page = routes.find((r): r is RouteNode => r.type === "PAGE");
    expect(page?.layoutPath).toBe("src/app/dashboard/layout.tsx");
    expect(JSON.stringify(routes)).not.toContain(repoPath);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("pages router", () => {
    const repoPath = createRepo({
      "src/pages/index.tsx": "export default function Home() { return null; }",
      "src/pages/users/[userId].tsx": "export default function User() { return null; }",
      "middleware.ts": "export function middleware() {}",
    });

    const routes = analyzeFilesystem(repoPath, fingerprint("nextjs", "pages"));
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) expectRelative(route.filePath, repoPath);
    expect(JSON.stringify(routes)).not.toContain(repoPath);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("backend routes (express)", () => {
    const repoPath = createRepo({
      "src/server/index.ts": `
        import express from "express";
        const app = express();
        app.get("/ping", (req, res) => res.json({ ok: true }));
      `,
    });

    const routes = analyzeFilesystem(repoPath, fingerprint("express", "none"));
    expect(routes).toHaveLength(1);
    expect(routes[0]!.filePath).toBe("src/server/index.ts");
    expect(JSON.stringify(routes)).not.toContain(repoPath);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("backend routes (hono)", () => {
    const repoPath = createRepo({
      "src/server/index.ts": `
        import { Hono } from "hono";
        import { getUser } from "./handlers.js";
        const app = new Hono();
        app.get("/users/:id", getUser);
      `,
    });

    const routes = analyzeFilesystem(repoPath, fingerprint("hono", "none"));
    expect(routes).toHaveLength(1);
    expect(routes[0]!.filePath).toBe("src/server/index.ts");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("react router routes", () => {
    const repoPath = createRepo({
      "src/router.tsx": `
        import { createBrowserRouter } from "react-router-dom";
        export const router = createBrowserRouter([
          { path: "/dashboard", element: <Dashboard /> },
        ]);
      `,
    });

    const routes = analyzeFilesystem(repoPath, fingerprint("react", "react-router"));
    const dashboard = routes.find((r): r is RouteNode => r.urlPath === "/dashboard");
    expect(dashboard?.filePath).toBe("src/router.tsx");
    expect(JSON.stringify(routes)).not.toContain(repoPath);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });
});

// ─── routesToCodeNodes idempotency ────────────────────────────────────────────
//
// The scanner fix and routesToCodeNodes both relativise. If the latter still used
// a bare path.relative(), an already-relative path would be re-resolved against
// cwd and every route node id would become a "../../" traversal.

describe("routesToCodeNodes", () => {
  it("keeps paths the scanners already relativised", () => {
    const repoPath = createRepo({
      "src/app/page.tsx": "export default function Home() { return null; }",
    });

    const routes = analyzeFilesystem(repoPath, fingerprint("nextjs", "app"));
    const [node] = routesToCodeNodes(routes, repoPath);

    expect(node?.filePath).toBe("src/app/page.tsx");
    expect(node?.id).toBe("src/app/page.tsx::/");
    expect(node?.parentFile).toBe("file::src/app/page.tsx");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("still relativises a route that arrives absolute", () => {
    const repoPath = createRepo({});
    const routes: RouteNode[] = [
      {
        type: "PAGE",
        urlPath: "/",
        filePath: path.join(repoPath, "src/app/page.tsx"),
        isDynamic: false,
        isCatchAll: false,
        isGroupRoute: false,
      },
    ];

    const [node] = routesToCodeNodes(routes, repoPath);
    expect(node?.filePath).toBe("src/app/page.tsx");
    expect(node?.id).toBe("src/app/page.tsx::/");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });
});
