import { watch, mkdirSync, readFileSync, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { ensureScheduledDaemon } from "./scheduled-daemon.mjs";
import { SpoolStore } from "./spool-store.mjs";
import { createMonitorControls } from "./monitor-controls.mjs";
import { watchFiles } from "./file-watch.mjs";

export function runMessageControls(root) {
  if (!["agents", ...["incoming", "in_progress", "completed", "failed"].map(queue => path.join("queues", queue))]
    .every(directory => existsSync(path.join(root, directory)))) return { stop: async () => {} };
  const controls = createMonitorControls(new SpoolStore(root));
  let stopped = false, scheduled;
  const running = new Set();
  const watchFailed = error => {
    watcher.close();
    console.error(`Message continuation watcher failed for ${root}:`, error);
  };
  const refresh = () => {
    if (stopped) return;
    try { watcher.sync(); } catch (error) { watchFailed(error); }
    const operation = controls.jobs().catch(error => {
      console.error(`Message continuation failed for ${root}:`, error);
    }).finally(() => { running.delete(operation); });
    running.add(operation);
  };
  const wake = () => {
    if (stopped || scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      refresh();
    }, 25);
  };
  const watcher = watchFiles(() => [
    path.join(root, "queues", "failed"),
    ...["requests", "manual", "native-resumes"].map(directory => path.join(root, "controls", directory)),
  ].map(directory => ({ path: directory, directory: true, accepts: file => path.extname(file) === ".json" })),
  wake, watchFailed, { persistent: true });
  const timer = setInterval(refresh, 1000);
  timer.unref();
  wake();
  return { stop: async () => {
    stopped = true; clearTimeout(scheduled); clearInterval(timer);
    watcher.close();
    await Promise.all(running);
    await controls.stop();
  } };
}

export function startMessageControls(root, { onError = () => {}, workerUrl = new URL("./message-controls-worker.mjs", import.meta.url) } = {}) {
  let worker, stopping = false, recovery, attempts = 0, closed = Promise.resolve();
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const launch = () => {
    const started = Date.now();
    const current = worker = new Worker(workerUrl, { workerData: root, stdout: true, stderr: true });
    current.stdout.pipe(process.stderr, { end: false });
    current.stderr.pipe(process.stderr, { end: false });
    current.once("message", message => {
      if (message === "ready") { readyResolve(); onError(null); }
    });
    closed = new Promise((resolve, reject) => {
      let failure;
      current.once("error", error => { failure = error; });
      current.once("exit", code => {
        if (worker === current) worker = undefined;
        if (stopping && code === 0) resolve();
        else reject(failure ?? new Error(`Message continuation worker exited (${code}) for ${root}`));
      });
    });
    closed.catch(error => {
      readyReject(error);
      if (stopping) return;
      console.error("Message continuation worker failed:", error);
      if (Date.now() - started >= 300000) attempts = 0;
      if (++attempts > 8) { onError(new Error(`Message continuation recovery blocked after repeated failures: ${error.message}`)); return; }
      const delay = Math.min(300000, 5000 * 2 ** (attempts - 1)) + Math.random() * 1000;
      onError(new Error(`Message continuation stopped; recovering in ${Math.ceil(delay / 1000)} seconds.`));
      recovery = setTimeout(() => { recovery = undefined; if (!stopping) launch(); }, delay);
    });
  };
  launch();
  return { ready, async stop() {
    if (!stopping) { stopping = true; clearTimeout(recovery); worker?.postMessage("stop"); }
    if (worker) await closed;
  } };
}

export async function startApplicationRunners(registry) {
  const projects = new Map(), failures = new Map();
  let stopping = false, shutdown, timer, chain = Promise.resolve();
  const stopProject = async (key, service) => {
    await service.messages.stop();
    projects.delete(key);
  };
  const sync = async () => {
    if (stopping) return;
    const data = existsSync(registry) ? JSON.parse(readFileSync(registry, "utf8")) : { version: 1, projects: [] };
    if (data.version !== 1 || !Array.isArray(data.projects)) throw new Error("Invalid runner project registry.");
    const registered = new Set(data.projects.map(project => project?.root));
    for (const root of failures.keys()) if (!registered.has(root)) failures.delete(root);
    const wanted = new Set();
    for (const project of data.projects) {
      try {
        if (typeof project.root !== "string" || !path.isAbsolute(project.root)) throw new Error("Invalid runner project directory.");
        const root = realpathSync.native(project.root), key = process.platform === "win32" ? root.toLowerCase() : root;
        wanted.add(key);
        if (!projects.has(key)) {
          const messages = startMessageControls(root);
          try { await messages.ready; }
          catch (error) { await messages.stop(); throw error; }
          projects.set(key, { messages });
        }
        await ensureScheduledDaemon(root);
        failures.delete(project.root);
      } catch (error) {
        const root = project?.root;
        if (failures.get(root) !== error.message) {
          failures.set(root, error.message);
          console.error(`Cannot start runners for project ${root ?? "(invalid)"}:`, error);
        }
      }
    }
    for (const [key, service] of projects) if (!wanted.has(key)) {
      await stopProject(key, service);
    }
  };
  const stop = () => shutdown ??= (async () => {
    stopping = true; clearTimeout(timer); clearInterval(reconcile); watcher.close();
    await chain;
    await Promise.all([...projects].map(([key, service]) => stopProject(key, service)));
  })();
  mkdirSync(path.dirname(registry), { recursive: true });
  const watcher = watch(path.dirname(registry), (_event, name) => {
    if (name && name.toString() !== path.basename(registry)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      chain = chain.then(sync).catch(error => { console.error("Application runner configuration failed:", error); });
    }, 50);
  });
  watcher.on("error", error => console.error("Runner project watcher failed:", error));
  const reconcile = setInterval(() => {
    chain = chain.then(sync).catch(error => console.error("Application runner reconciliation failed:", error));
  }, 30000);
  chain = sync();
  try { await chain; } catch (error) { chain = Promise.resolve(); await stop(); throw error; }
  return { stop };
}
