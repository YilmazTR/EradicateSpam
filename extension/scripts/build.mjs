import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// `--store` leaves out the development key, because the Chrome Web Store assigns its own.
const store = process.argv.includes("--store");
const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, store ? "dist-store" : "dist");
if (existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));

const google = process.env.GOOGLE_CLIENT_ID?.trim() ?? "";
const microsoft = process.env.MICROSOFT_CLIENT_ID?.trim() ?? "";
if (google && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(google)) {
  throw new Error("GOOGLE_CLIENT_ID should end in .apps.googleusercontent.com");
}
if (microsoft && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(microsoft)) {
  throw new Error("MICROSOFT_CLIENT_ID should be an Application (client) ID such as 00000000-0000-0000-0000-000000000000");
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(path.join(root, "static"), out, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: { background: "src/background/main.ts", app: "src/ui/app.tsx", popup: "src/ui/popup.tsx" },
  outdir: out,
  bundle: true,
  format: "esm",
  target: "chrome123",
  jsx: "automatic",
  jsxImportSource: "preact",
  define: {
    "process.env.GOOGLE_CLIENT_ID": JSON.stringify(google),
    "process.env.MICROSOFT_CLIENT_ID": JSON.stringify(microsoft),
  },
});

const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const key = process.env.EXTENSION_KEY?.trim() || (await readFile(path.join(root, "scripts/dev-key.txt"), "utf8")).trim();
const id = [...createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32)]
  .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
  .join("");
const services = [
  "https://gmail.googleapis.com",
  "https://oauth2.googleapis.com",
  "https://graph.microsoft.com",
  "https://login.microsoftonline.com",
];
const icons = { 16: "icons/icon16.png", 48: "icons/icon48.png", 128: "icons/icon128.png" };
const manifest = {
  manifest_version: 3,
  name: "EradicateSpam",
  version,
  description: "Move unwanted email to Spam or Trash with rules you control, for Gmail and Outlook.com. Every move can be reviewed.",
  minimum_chrome_version: "123",
  ...(store ? {} : { key }),
  icons,
  action: { default_popup: "popup.html", default_icon: icons },
  background: { service_worker: "background.js", type: "module" },
  permissions: ["identity", "storage", "alarms"],
  optional_permissions: ["notifications"],
  optional_host_permissions: services.map((s) => `${s}/*`),
  ...(google ? { oauth2: { client_id: google, scopes: ["https://www.googleapis.com/auth/gmail.modify"] } } : {}),
  content_security_policy: {
    extension_pages:
      `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self' ${services.join(" ")}; ` +
      "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  },
};
await writeFile(path.join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`Built ${path.relative(process.cwd(), out) || out}`);
console.log(`  Gmail:   ${google ? "set up" : "not set up (no GOOGLE_CLIENT_ID)"}`);
console.log(`  Outlook: ${microsoft ? "set up" : "not set up (no MICROSOFT_CLIENT_ID)"}`);
if (!store) {
  console.log(`  Extension ID:       ${id}`);
  console.log(`  Microsoft redirect: https://${id}.chromiumapp.org/outlook`);
}
