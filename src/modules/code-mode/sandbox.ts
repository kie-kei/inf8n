import { spawn } from "node:child_process";
import { opendirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ApiError } from "../../shared/validation.ts";

export function launch(dataDir: string, entry: "runner" | "probe") {
  const entryPath = fileURLToPath(new URL("./"+entry+".ts", import.meta.url));
  const dir = realpathSync(dataDir);
  const options = { cwd: "/", env: {}, stdio: ["pipe", "pipe", "ignore"] as ["pipe", "pipe", "ignore"] };
  const args = ["--max-old-space-size=96", entryPath, dir];
  if (process.platform === "linux") {
    const stat = statSync(dir);
    if (process.getuid!() !== 0 || stat.uid !== 0 || (stat.mode & 0o077)) {
      throw new ApiError(503, "RUNNER_UNAVAILABLE");
    }
    return spawn(process.execPath, args, { ...options, uid: 65534, gid: 65534 });
  }
  if (process.platform === "darwin") {
    const profile = "(version 1)(allow default)(deny file-read* file-write* (subpath (param \"DATA\")))";
    return spawn("/usr/bin/sandbox-exec", [
      "-D", "DATA=" + dir, "-p", profile, process.execPath, ...args,
    ], options);
  }
  throw new ApiError(503, "RUNNER_UNAVAILABLE");
}

export function checkIsolation() {
  // macOS adds this locale hint even with an empty spawn environment.
  if (process.platform === "darwin") delete process.env.__CF_USER_TEXT_ENCODING;
  if (Object.keys(process.env).length) process.exit(1);
  if (process.platform === "linux") {
    const status = readFileSync("/proc/self/status", "utf8");
    const caps = status.match(/^Cap(?:Eff|Inh|Prm|Amb):\s*\w+$/gm);
    if (process.getuid!() !== 65534 || process.getgid!() !== 65534 ||
        process.getgroups!().some(id => id !== 65534) ||
        caps?.length !== 4 || caps.some(line => !line.endsWith("0000000000000000"))) process.exit(1);
  } else if (process.platform !== "darwin") process.exit(1);
  try {
    opendirSync(process.argv[2]!).closeSync();
    process.exit(1);
  } catch (e) {
    if (!["EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) process.exit(1);
  }
}
