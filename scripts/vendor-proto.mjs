// Run from a package directory after `tsc`: copies the generated protocol code that the
// package's dist/ imports into dist/proto/, and points those imports at the copies. The
// published package then needs no @spool/proto, which is private to this repository.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import process from "node:process";

const dist = join(process.cwd(), "dist");
const prefix = "@spool/proto/spool/v1/";
const require = createRequire(join(process.cwd(), "package.json"));
const pattern = /(["'])@spool\/proto\/spool\/v1\/([a-z_]+)\1/g;

const used = new Set();
for (const entry of readdirSync(dist, { recursive: true })) {
  const file = join(dist, entry);
  if (!/\.(js|d\.ts)$/.test(file) || file.startsWith(join(dist, "proto") + sep)) continue;
  const text = readFileSync(file, "utf8");
  if (!text.includes(prefix)) continue;
  const rewritten = text.replace(pattern, (_, quote, name) => {
    used.add(name);
    let path = relative(dirname(file), join(dist, "proto", `${name}.js`))
      .split(sep)
      .join("/");
    if (!path.startsWith(".")) path = `./${path}`;
    return `${quote}${path}${quote}`;
  });
  if (rewritten.includes("@spool/proto")) throw new Error(`${entry} still imports @spool/proto`);
  writeFileSync(file, rewritten);
}

mkdirSync(join(dist, "proto"), { recursive: true });
for (const name of used) {
  const generated = dirname(require.resolve(`${prefix}${name}`));
  for (const ext of [".js", ".d.ts"]) {
    copyFileSync(join(generated, name + ext), join(dist, "proto", name + ext));
  }
}
process.stdout.write(`vendored ${[...used].sort().join(", ") || "nothing"} into dist/proto\n`);
