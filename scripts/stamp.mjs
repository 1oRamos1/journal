// Gives every script and stylesheet of the app a new "?v=" on each release, so the
// phone (which keeps files for a while) loads the new version right away.
// Run before committing: npm run stamp
import fs from "fs";

const version = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
const files = ["index.html", ...fs.readdirSync(".").filter((f) => f.endsWith(".js"))];
for (const f of files) {
  const before = fs.readFileSync(f, "utf8");
  const after = before
    .replace(/((?:from |import\(|src=|href=)["']\.?\/?[\w/.-]+\.(?:m?js|css))(?:\?v=\w+)?(["'])/g, `$1?v=${version}$2`)
    .replace(/(export const APP_VERSION = ")\w*(")/, `$1${version}$2`);
  if (after !== before) fs.writeFileSync(f, after);
}
console.log("version", version);
