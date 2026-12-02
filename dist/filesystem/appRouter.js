import fs from "fs";
import path from "path";
import { relativizeRoutes } from "./relativePaths.js";
// Converts a filesystem path to a URL path
// e.g. /users/[userId]/posts → /users/:userId/posts
function toUrlPath(relativePath) {
    return ("/" +
        relativePath
            .split(path.sep)
            .map((segment) => {
            if (segment.startsWith("[...") && segment.endsWith("]")) {
                // Catch-all: [...slug] → :slug*
                const param = segment.slice(4, -1);
                return `:${param}*`;
            }
            if (segment.startsWith("[") && segment.endsWith("]")) {
                // Dynamic: [userId] → :userId
                const param = segment.slice(1, -1);
                return `:${param}`;
            }
            if (segment.startsWith("(") && segment.endsWith(")")) {
                // Route group: (auth) → ignored in URL
                return null;
            }
            return segment;
        })
            .filter(Boolean)
            .join("/"));
}
// Extracts param names from a url path
// e.g. /users/:userId/posts/:postId → ["userId", "postId"]
function extractParams(urlPath) {
    const matches = urlPath.match(/:([a-zA-Z]+)\*?/g) || [];
    return matches.map((m) => m.replace(":", "").replace("*", ""));
}
// Determines the RouteNodeType from a filename. Mirrors the Next.js App Router
// routing files: layout, page, loading, not-found, error, global-error, route,
// template, default, plus the newer global-not-found. Every one is valid as
// .ts/.tsx/.js/.jsx except route handlers, which may not be JSX.
function getRouteNodeType(fileName) {
    const ext = path.extname(fileName);
    if (ext !== ".ts" && ext !== ".tsx" && ext !== ".js" && ext !== ".jsx")
        return null;
    switch (path.basename(fileName, ext)) {
        case "page": return "PAGE";
        case "layout": return "LAYOUT";
        case "template": return "TEMPLATE";
        case "default": return "DEFAULT";
        case "not-found": return "NOT_FOUND";
        case "global-not-found": return "GLOBAL_NOT_FOUND";
        case "loading": return "LOADING";
        case "error": return "ERROR";
        case "global-error": return "GLOBAL_ERROR";
        case "route": return ext === ".ts" || ext === ".js" ? "API_ROUTE" : null;
        default: return null;
    }
}
// Finds the closest layout file that wraps a given route
function findLayoutPath(filePath, appDir) {
    let dir = path.dirname(filePath);
    while (dir !== appDir && dir !== path.dirname(appDir)) {
        const layout = ["layout.tsx", "layout.ts", "layout.jsx", "layout.js"]
            .map((f) => path.join(dir, f))
            .find((f) => fs.existsSync(f));
        if (layout)
            return layout;
        dir = path.dirname(dir);
    }
    return undefined;
}
// Recursively walks the app directory and collects all route nodes
function walkAppDir(currentDir, appDir, nodes) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
            walkAppDir(fullPath, appDir, nodes);
            continue;
        }
        const nodeType = getRouteNodeType(entry.name);
        if (!nodeType)
            continue;
        // Get path relative to app directory
        const relativePath = path.relative(appDir, path.dirname(fullPath));
        const parentUrl = relativePath === "." ? "/" : toUrlPath(relativePath);
        // Only page and route define a URL. Every other routing file (layout aside —
        // its path is already recorded on the page) belongs to the segment but has no
        // URL of its own, so give it its own segment to keep it a distinct node.
        const ownsSegment = nodeType === "PAGE" || nodeType === "API_ROUTE" || nodeType === "LAYOUT";
        const urlPath = ownsSegment
            ? parentUrl
            : `${parentUrl === "/" ? "" : parentUrl}/${path.parse(entry.name).name}`;
        const params = extractParams(urlPath);
        const isDynamic = params.length > 0;
        const isCatchAll = urlPath.includes("*");
        const isGroupRoute = path
            .dirname(fullPath)
            .split(path.sep)
            .some((s) => s.startsWith("(") && s.endsWith(")"));
        const layoutPath = nodeType === "PAGE"
            ? findLayoutPath(fullPath, appDir)
            : undefined;
        nodes.push({
            type: nodeType,
            urlPath,
            filePath: fullPath,
            isDynamic,
            isCatchAll,
            isGroupRoute,
            layoutPath,
            params: params.length > 0 ? params : undefined,
        });
    }
}
export function analyzeAppRouter(repoPath) {
    let appDir = path.join(repoPath, "src/app");
    if (!fs.existsSync(appDir)) {
        appDir = path.join(repoPath, "app");
    }
    if (!fs.existsSync(appDir)) {
        throw new Error(`No app directory found at: ${appDir}`);
    }
    // Check for middleware at root level
    const nodes = [];
    const middlewarePath = ["middleware.ts", "middleware.js"]
        .map((f) => path.join(repoPath, f))
        .find((f) => fs.existsSync(f));
    if (middlewarePath) {
        nodes.push({
            type: "MIDDLEWARE",
            urlPath: "*",
            filePath: middlewarePath,
            isDynamic: false,
            isCatchAll: true,
            isGroupRoute: false,
        });
    }
    walkAppDir(appDir, appDir, nodes);
    return relativizeRoutes(nodes, repoPath);
}
