import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer, json } from "node:stream/consumers";
import test from "node:test";
import { installPlugins } from "../lib/plugins.ts";

// Stand in for the cache service so @actions/cache creates and extracts real archives.
async function startCache(t) {
  const entries = [];
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, process.env.ACTIONS_CACHE_URL);
    if (pathname.endsWith("/cache")) {
      const id = entries.findIndex(({ key, version }) =>
        key === searchParams.get("keys") && version === searchParams.get("version")
      );
      if (id === -1) return res.writeHead(204).end();
      return res.end(JSON.stringify({
        cacheKey: entries[id].key,
        archiveLocation: `${process.env.ACTIONS_CACHE_URL}${id}`,
      }));
    }
    if (pathname.endsWith("/caches")) {
      return res.end(JSON.stringify({ cacheId: entries.push(await json(req)) }));
    }
    if (req.method === "GET") return res.end(entries[pathname.slice(1)].data);
    if (req.method === "PATCH") {
      const cacheId = Number(pathname.split("/").at(-1));
      entries[cacheId - 1].data = await buffer(req);
    }
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  delete process.env.ACTIONS_CACHE_SERVICE_V2;
  delete process.env.ACTIONS_CACHE_MODE;
  delete process.env.ACTIONS_RUNTIME_TOKEN;
  process.env.ACTIONS_CACHE_URL = `http://127.0.0.1:${server.address().port}/`;
}

test("reuses installed plugins on fresh runners until their manifests change", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "krew-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await startCache(t);
  process.env.RUNNER_TEMP = join(dir, "temp");
  process.env.RUNNER_TOOL_CACHE = join(dir, "first-cache");

  async function setup(name, version) {
    const root = join(dir, name);
    const index = join(root, "index", "default", "plugins");
    await mkdir(index, { recursive: true });
    await writeFile(join(index, "aws-auth.yaml"), "version: v1");
    await writeFile(join(index, "grep.yaml"), `version: ${version}`);
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "kubectl-krew"), `#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir installing
echo "$2" >> installs
mkdir -p "store/$2/v1" receipts
cp "index/default/plugins/$2.yaml" receipts/
echo data > "store/$2/v1/data"
exe="$PWD/store/$2/v1/plugin"
echo '#!/bin/sh' > "$exe"
if [ "$2" = grep ]; then
  echo 'exit 1' >> "$exe"
else
  echo 'echo v1' >> "$exe"
fi
chmod +x "$exe"
ln -s "$exe" "bin/kubectl-$(echo "$2" | tr - _)"
rmdir installing
`, { mode: 0o755 });
    return root;
  }

  const first = await setup("first", "v1");
  const versions = await installPlugins(first, ["aws-auth", "grep"]);
  assert.deepEqual(versions, [{ "aws-auth": "v1\n" }, { grep: "unknown" }]);
  assert.equal(await readFile(join(first, "installs"), "utf8"), "aws-auth\ngrep\n");
  await rm(first, { recursive: true });
  await rm(process.env.RUNNER_TEMP, { recursive: true });

  process.env.RUNNER_TOOL_CACHE = join(dir, "second-cache");
  const second = await setup("second", "v1");
  await rm(join(second, "bin", "kubectl-krew"));
  assert.deepEqual(await installPlugins(second, ["aws-auth", "grep"]), versions);
  assert.equal(
    await readFile(join(second, "receipts", "grep.yaml"), "utf8"),
    "version: v1"
  );
  assert.equal(
    await readFile(join(second, "store", "grep", "v1", "data"), "utf8"),
    "data\n"
  );
  assert.equal(
    await realpath(join(second, "bin", "kubectl-aws_auth")),
    await realpath(join(second, "store", "aws-auth", "v1", "plugin"))
  );

  // Without the installer a miss must still fail.
  const failed = await setup("failed", "v2");
  await rm(join(failed, "bin", "kubectl-krew"));
  await assert.rejects(installPlugins(failed, ["grep"]), { code: "ENOENT" });

  // The restored tool cache also works without the Actions service.
  delete process.env.ACTIONS_CACHE_URL;
  const third = await setup("third", "v2");
  const mixed = await installPlugins(third, ["grep", "aws-auth"]);
  assert.deepEqual(mixed, [{ grep: "unknown" }, { "aws-auth": "v1\n" }]);
  assert.equal(await readFile(join(third, "installs"), "utf8"), "grep\n");
});
