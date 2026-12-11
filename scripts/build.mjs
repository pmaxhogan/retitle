/**
 * `npm run build`. Cloudflare Workers Builds runs this on every push to main and
 * deploys the result; it does not wait for GitHub Actions. So when it runs there
 * (WORKERS_CI=1) the whole gate runs first: a failing check fails the build and
 * the live Worker stays on the last good commit. Everywhere else it is a dry run.
 */
import { spawnSync } from "node:child_process";

const run = (cmd, args) => spawnSync(cmd, args, { stdio: "inherit" }).status ?? 1;

if (process.env.WORKERS_CI === "1") {
  console.log("build: Workers Builds detected, running the full gate before anything can deploy");
  const gate = run("npm", ["run", "check"]);
  if (gate !== 0) {
    console.error("build: the gate failed, so there is nothing to deploy");
    process.exit(gate);
  }
}
process.exit(run("npx", ["wrangler", "deploy", "--dry-run", "--outdir", "dist"]));
