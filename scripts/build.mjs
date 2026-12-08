/** Build concept-glossary community plugin into dist/ with 0-external-dependency assert. */
import { build } from "esbuild";
import { copyFile, lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, "dist");

const ALLOWED_NODE_BUILTINS = new Set(["node:fs", "node:path", "node:crypto"]);

function assertZeroExternalDeps(metafile, label) {
	if (!metafile || !metafile.inputs) throw new Error(`[${label}] missing esbuild metafile`);
	const srcRoot = path.resolve(root, "src");
	for (const inputPath of Object.keys(metafile.inputs)) {
		const resolved = path.resolve(root, inputPath);
		const rel = path.relative(srcRoot, resolved);
		if (rel.startsWith("..") || path.isAbsolute(rel)) {
			throw new Error(`[${label}] Refusing external or out-of-src bundle input: ${inputPath}`);
		}
	}
	for (const output of Object.values(metafile.outputs ?? {})) {
		for (const imp of output.imports ?? []) {
			if (!imp.external) continue;
			if (label === "backend" && ALLOWED_NODE_BUILTINS.has(imp.path)) continue;
			throw new Error(`[${label}] Refusing external runtime import: ${imp.path}`);
		}
	}
}

try {
	if ((await lstat(out)).isSymbolicLink()) {
		throw new Error("Refusing to build into a symlinked dist directory.");
	}
	try {
		await lstat(path.join(out, "data"));
		throw new Error("Refusing to build over plugin data directory (dist/data).");
	} catch (error) {
		if (error && error.code !== "ENOENT") throw error;
	}
} catch (error) {
	if (error && error.code !== "ENOENT") throw error;
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const [frontendResult, backendResult] = await Promise.all([
	build({
		entryPoints: [path.join(root, "src/main.ts")],
		outfile: path.join(out, "main.js"),
		bundle: true,
		format: "esm",
		platform: "browser",
		target: "es2022",
		metafile: true,
		sourcemap: false,
	}),
	build({
		entryPoints: [path.join(root, "src/backend.ts")],
		outfile: path.join(out, "backend.cjs"),
		bundle: true,
		format: "cjs",
		platform: "node",
		target: "node22",
		metafile: true,
		sourcemap: false,
	}),
	copyFile(path.join(root, "manifest.json"), path.join(out, "manifest.json")),
	copyFile(path.join(root, "src/styles.css"), path.join(out, "styles.css")),
	copyFile(path.join(root, "LICENSE"), path.join(out, "LICENSE")),
]);

assertZeroExternalDeps(frontendResult.metafile, "frontend");
assertZeroExternalDeps(backendResult.metafile, "backend");

console.log(`[concept-glossary] Built ${out} (0 external runtime deps verified)`);
