// Graph-wide invariant: every node must carry a filePath that is repo-relative,
// forward-slashed, and resolvable. Synthetic nodes are exempt only when they are
// explicitly namespaced as external packages ([npm]/, [pip]/, [mvn]/, [mod]/,
// [crate]/) — those are not files.
//
// Regression: navigation/event ghost nodes used to be emitted with the literal
// "[route]" (or "") as their filePath.

import fs from "fs";
import os from "os";
import path from "path";
import { runInlineExtractor } from "../runner.js";
import type { CodeNode } from "../../types.js";

function createRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "devlens-pathinv-"));
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

const NEXT_PKG = JSON.stringify({
  name: "fixture",
  dependencies: { next: "15.0.0", react: "19.0.0", "react-dom": "19.0.0" },
});

const NAMESPACED = ["[npm]/", "[pip]/", "[mvn]/", "[mod]/", "[crate]/"];

function isNamespacedExternal(n: CodeNode): boolean {
  return n.type === "THIRD_PARTY" && NAMESPACED.some((ns) => n.filePath.startsWith(ns));
}

function badPaths(nodes: CodeNode[], repoPath: string): CodeNode[] {
  return nodes.filter((n) => {
    if (isNamespacedExternal(n)) return false;
    const fp = n.filePath;
    if (!fp) return true;
    if (path.isAbsolute(fp)) return true;
    if (fp.includes("\\")) return true;
    return !fs.existsSync(path.join(repoPath, fp));
  });
}

describe("every node has a resolvable relative filePath", () => {
  it("navigation ghosts are anchored at the callsite file", async () => {
    const repoPath = createRepo({
      "package.json": NEXT_PKG,
      "src/app/page.tsx": `
        import Link from "next/link";
        import { useRouter } from "next/navigation";

        export default function Page() {
          const router = useRouter();
          return (
            <div>
              <Link href="https://discord.gg/abc">External</Link>
              <button onClick={() => router.push("/404")}>Missing</button>
              <button onClick={() => router.replace("/not-found")}>Oops</button>
            </div>
          );
        }
      `,
    });

    const result = await runInlineExtractor({ repoPath, options: {} });
    const bad = badPaths(result.nodes, repoPath);

    expect(bad).toEqual([]);
    expect(JSON.stringify(result.nodes)).not.toContain('"filePath":"[route]"');

    // The unresolved target is still represented, anchored at the page itself.
    const ghost = result.nodes.find((n) => n.id === "[route]::/404");
    expect(ghost?.filePath).toBe("src/app/page.tsx");

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("event ghost nodes are anchored at the emitting file", async () => {
    const repoPath = createRepo({
      "package.json": NEXT_PKG,
      "src/lib/events.ts": `
        export function notify() {
          window.dispatchEvent(new CustomEvent("payment-complete"));
        }
      `,
    });

    const result = await runInlineExtractor({ repoPath, options: {} });
    const ghost = result.nodes.find((n) => n.type === "GHOST");

    expect(ghost?.filePath).toBe("src/lib/events.ts");
    expect(badPaths(result.nodes, repoPath)).toEqual([]);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("route, file and code nodes all resolve", async () => {
    const repoPath = createRepo({
      "package.json": NEXT_PKG,
      "src/app/layout.tsx": `export default function L({ children }: any) { return children; }`,
      "src/app/page.tsx": `export default function Home() { return null; }`,
      "src/app/not-found.tsx": `export default function NotFound() { return null; }`,
      "src/lib/format.ts": `
        export function fmt(value: number): string {
          return String(value);
        }
      `,
    });

    const result = await runInlineExtractor({ repoPath, options: {} });
    const bad = badPaths(result.nodes, repoPath);

    expect(bad.map((n) => `${n.type}:${n.id}:${JSON.stringify(n.filePath)}`)).toEqual([]);
    expect(result.nodes.some((n) => n.metadata.routeNodeType === "NOT_FOUND")).toBe(true);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });

  it("third-party nodes stay explicitly namespaced, never bare paths", async () => {
    const repoPath = createRepo({
      "package.json": JSON.stringify({ name: "x", dependencies: { react: "^19.0.0" } }),
      "src/app/page.tsx": `
        import React from "react";
        export default function Home() { return <div />; }
      `,
    });

    const result = await runInlineExtractor({
      repoPath,
      options: { includeThirdPartyLibs: ["react"] },
    });

    const thirdParty = result.nodes.filter((n) => n.type === "THIRD_PARTY");
    for (const n of thirdParty) expect(n.filePath.startsWith("[npm]/")).toBe(true);
    expect(badPaths(result.nodes, repoPath)).toEqual([]);

    fs.rmSync(repoPath, { recursive: true, force: true });
  });
});