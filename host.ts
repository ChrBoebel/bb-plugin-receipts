import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./lib/host-contract";
import { machineKey } from "./lib/plugin-data";
import { collapseSessionBuckets, UsageScanner } from "./lib/scan";

let scanner: UsageScanner | undefined;
let machine: Promise<string> | undefined;

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async readUsage(input, context) {
      const key = await (machine ??= machineKey());
      if (key === input.excludeMachineKey) return { machineKey: key, summary: null };
      scanner ??= new UsageScanner({ dataDir: context.experimental_paths.dataDir });
      context.signal.throwIfAborted();
      const { summary } = await scanner.readSummary(input);
      context.signal.throwIfAborted();
      // Source paths do not participate in server-side accounting.
      const sources = summary.sources.filter((source) => source.provider !== "cursor")
        .map((source) => ({ ...source, path: "" }));
      const paths = input.projectPaths ? new Set(input.projectPaths) : null;
      const buckets = paths ? summary.buckets.filter((bucket) => paths.has(bucket.projectPath))
        : input.includeSessions ? summary.buckets : collapseSessionBuckets(summary.buckets);
      return { machineKey: key, summary: { ...summary, buckets, sources } };
    },
  },
  dispose: () => scanner?.flush(),
});
