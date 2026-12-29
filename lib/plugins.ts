import { execFile } from "child_process";
import { hash } from "crypto";
import { constants, existsSync } from "fs";
import { access, cp, mkdir, mkdtemp, readFile, readlink, rm, symlink } from "fs/promises";
import { arch, platform, tmpdir } from "os";
import { join, relative, resolve } from "path";
import { promisify } from "util";
import * as cache from "@actions/cache";
import * as core from "@actions/core";
import * as tc from "@actions/tool-cache";

const run = promisify(execFile);

// Tool-cache requires a semver for lookups. Version the layout separately
// from the plugin, whose manifest determines the cache key.
const cacheVersion = "1.0.0";

async function cacheKey(root: string, plugin: string) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(plugin)) {
    return;
  }

  const manifest = join(root, "index", "default", "plugins", `${plugin}.yaml`);
  if (existsSync(manifest)) {
    const digest = hash("sha256", await readFile(manifest));
    return `krew-${platform()}-${plugin}-${digest}`;
  }
}

async function copyPlugin(from: string, to: string, plugin: string, bin: string) {
  const store = join("store", plugin);
  const receipt = join("receipts", `${plugin}.yaml`);
  const link = join("bin", bin);
  // Krew creates an absolute link. Rebase it so the cache works in another home.
  const target = resolve(from, "bin", await readlink(join(from, link)));
  const executable = relative(join(from, store), target);
  if (executable.startsWith("..") || !existsSync(join(from, receipt))) {
    throw new Error(`Incomplete installation of ${plugin}`);
  }

  await access(target, constants.X_OK);
  await cp(join(from, store), join(to, store), {
    recursive: true,
    verbatimSymlinks: true,
  });
  await mkdir(join(to, "bin"), { recursive: true });
  await symlink(join("..", store, executable), join(to, link));
  await cp(join(from, receipt), join(to, receipt));
}

function actionsCache(key: string) {
  // Actions includes the archive paths in its cache version. Use a stable
  // staging path independent of the runner's tool cache and Krew home.
  if (process.env.RUNNER_TEMP && cache.isFeatureAvailable()) {
    const id = `${key}-${arch()}-${cacheVersion}`;
    return { id, path: join(process.env.RUNNER_TEMP, id) };
  }
}

async function restorePlugin(key: string) {
  const local = tc.find(key, cacheVersion);
  if (local) return local;

  const remote = actionsCache(key);
  if (!remote) return;
  try {
    if (await cache.restoreCache([remote.path], remote.id) === remote.id) {
      return await tc.cacheDir(remote.path, key, cacheVersion);
    }
  } finally {
    await rm(remote.path, { recursive: true, force: true });
  }
}

async function cachePlugin(root: string, plugin: string, bin: string, key: string) {
  const remote = actionsCache(key);
  const stage = remote?.path ?? await mkdtemp(join(tmpdir(), "krew-"));
  try {
    await copyPlugin(root, stage, plugin, bin);
    await tc.cacheDir(stage, key, cacheVersion);
    if (remote) await cache.saveCache([stage], remote.id);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function installPlugin(root: string, plugin: string, bin: string) {
  let key: string | undefined;
  try {
    key = await cacheKey(root, plugin);
    if (key) {
      const cached = await restorePlugin(key);
      if (cached) {
        await copyPlugin(cached, root, plugin, bin);
        core.info(`Restored plugin ${plugin} from cache`);
        return;
      }
    }
  } catch (e) {
    core.warning(`Could not restore ${plugin} from cache: ${e}`);
  }

  core.info(`Attempting to install plugin: ${plugin}…`);
  await run(join(root, "bin", "kubectl-krew"), ["install", plugin]);
  if (key) {
    try {
      await cachePlugin(root, plugin, bin, key);
    } catch (e) {
      core.warning(`Could not cache ${plugin}: ${e}`);
    }
  }
}

export async function installPlugins(root: string, plugins: string[]) {
  // Parallel installs will not work, so we do have to await within the loop.
  const installed: Record<string, string>[] = [];
  for (const plugin of plugins) {
    const bin = `kubectl-${plugin.replaceAll("-", "_")}`;
    const executable = join(root, "bin", bin);
    const receipt = join(root, "receipts", `${plugin}.yaml`);
    if (!existsSync(receipt) || !existsSync(executable)) {
      await installPlugin(root, plugin, bin);
    }

    try {
      const { stdout } = await run(executable, ["version"]);
      core.debug(stdout);
      installed.push({ [plugin]: stdout });
    } catch {
      installed.push({ [plugin]: "unknown" });
    }
  }
  return installed;
}
