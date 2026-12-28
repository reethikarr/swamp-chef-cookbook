/**
 * @reethikarr/chef-cookbook — a swamp behavior type for the test-first Chef
 * cookbook change flow.
 *
 * Each method wraps a single Test Kitchen / Chef / git command and records its
 * result (exit code and output tail) as swamp data so a workflow `assert` can
 * decide whether a non-zero exit is expected (red) or fatal (green). The model
 * backs the `@reethikarr/chef-red` and `@reethikarr/chef-green` workflows.
 *
 * Methods:
 * - `converge` / `verify` / `destroy` — Test Kitchen lifecycle against EC2.
 * - `lockPolicy` — regenerate `policies/` lockfiles via the configured `lockCommand`.
 * - `release` — bump the semver in `metadata.rb` and prepend a CHANGELOG entry.
 * - `commit` / `push` — branch, commit and push the release for the GitLab MR.
 *
 * @module
 */
import { z } from "npm:zod@4";

const GlobalArgsSchema = z.object({
  cookbookPath: z.string().describe(
    "Absolute path to the cookbook checkout (contains metadata.rb and .kitchen.yml)",
  ),
  suite: z.string().default("all").describe(
    "Test Kitchen instance regex, e.g. 'default-ubuntu-2204' or 'all'",
  ),
  lockCommand: z.string().default("chef install").describe(
    "Command lockPolicy runs from cookbookPath to regenerate policy lockfiles, e.g. 'chef install'. Split on whitespace and run without a shell",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const RunSchema = z.object({
  action: z.string(),
  command: z.string(),
  cookbookPath: z.string(),
  exitCode: z.number(),
  success: z.boolean(),
  durationMs: z.number(),
  output: z.string().describe("Last 200 lines of combined stdout/stderr"),
});

const ReleaseSchema = z.object({
  cookbook: z.string(),
  previousVersion: z.string(),
  version: z.string(),
  level: z.string(),
  changelogFile: z.string(),
});

interface Context {
  globalArgs: GlobalArgs;
  logger: { info(msg: string, ...args: unknown[]): void };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

async function run(
  context: Context,
  action: string,
  command: string,
  args: string[],
): Promise<z.infer<typeof RunSchema>> {
  const started = Date.now();
  const display = [command, ...args].join(" ");
  context.logger.info(`$ ${display} (cwd: ${context.globalArgs.cookbookPath})`);
  // swamp-quality-ignore deno-command
  const out = await new Deno.Command(command, {
    args,
    cwd: context.globalArgs.cookbookPath,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  const combined = dec.decode(out.stdout) + dec.decode(out.stderr);
  for (const line of combined.split("\n")) {
    if (line.length > 0) context.logger.info(line);
  }
  return {
    action,
    command: display,
    cookbookPath: context.globalArgs.cookbookPath,
    exitCode: out.code,
    success: out.success,
    durationMs: Date.now() - started,
    output: combined.split("\n").slice(-200).join("\n"),
  };
}

// Kitchen/chef steps record their exit code instead of throwing, so a workflow
// assert can decide whether a non-zero exit is expected (red) or fatal (green).
async function recorded(
  context: Context,
  action: string,
  command: string,
  args: string[],
) {
  const result = await run(context, action, command, args);
  const handle = await context.writeResource("run", action, result);
  return { dataHandles: [handle] };
}

// Preconditions must hold or the step is meaningless, so these throw.
async function strict(
  context: Context,
  action: string,
  command: string,
  args: string[],
) {
  const result = await run(context, action, command, args);
  if (!result.success) {
    throw new Error(
      `${result.command} failed (exit ${result.exitCode}): ${result.output}`,
    );
  }
  return result;
}

const NoArgs = z.object({});

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

/**
 * Validate a branch name before it reaches git.
 *
 * Rejects a leading `-` (git would read it as an option), `..`, a trailing
 * `/` or `.lock`, and anything outside letters, digits, `.`, `_`, `/`, `-`.
 *
 * @throws if the name is unsafe.
 */
export function assertSafeBranch(branch: string): string {
  if (
    !BRANCH.test(branch) || branch.includes("..") || branch.endsWith("/") ||
    branch.endsWith(".lock")
  ) {
    throw new Error(`Unsafe branch name: ${JSON.stringify(branch)}`);
  }
  return branch;
}

/**
 * Validate a file path that must stay inside the cookbook checkout.
 *
 * @throws if the path is empty, absolute, or climbs out with `..`.
 */
export function assertSafeRelativePath(path: string): string {
  const parts = path.split("/");
  let depth = 0;
  for (const part of parts) {
    if (part === "..") depth--;
    else if (part !== "." && part !== "") depth++;
    if (depth < 0) break;
  }
  if (path === "" || path.startsWith("/") || depth < 1) {
    throw new Error(`Unsafe path: ${JSON.stringify(path)}`);
  }
  return path;
}

const SENSITIVE = [
  /(^|\/)\.env(\.|$)/,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|tfvars)$/,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)/,
  /credentials/i,
  /\.tfstate/,
];

/**
 * Return the paths that look like secrets (env files, private keys,
 * keystores, credentials, Terraform state). `commit` refuses to stage them.
 */
export function findSensitivePaths(paths: string[]): string[] {
  return paths.filter((p) => SENSITIVE.some((re) => re.test(p)));
}

/**
 * Split a configured command into a program and its arguments.
 *
 * Splits on whitespace and is run without a shell, so no quoting or
 * metacharacter is interpreted.
 *
 * @throws if the command is empty.
 */
export function parseCommand(command: string): [string, string[]] {
  const parts = command.trim().split(/\s+/).filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error("Command is empty");
  return [parts[0], parts.slice(1)];
}

/** The semver bump level applied by {@link bumpMetadataVersion}. */
export type BumpLevel = "major" | "minor" | "patch";

/**
 * Compute the next semver for a `bump` level from a `major.minor.patch` string.
 *
 * `major` resets minor/patch, `minor` resets patch, `patch` increments patch.
 *
 * @throws if `current` is not a `N.N.N` semver string.
 */
export function nextSemver(current: string, level: BumpLevel): string {
  const m = current.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) throw new Error(`Not a semver string: ${current}`);
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return level === "major"
    ? `${maj + 1}.0.0`
    : level === "minor"
    ? `${maj}.${min + 1}.0`
    : `${maj}.${min}.${pat + 1}`;
}

/**
 * Rewrite the `version` line in `metadata.rb` contents, returning the new text
 * along with the cookbook name and the previous/next versions.
 *
 * @throws if no `version 'N.N.N'` line is present.
 */
export function bumpMetadataVersion(
  meta: string,
  level: BumpLevel,
): { meta: string; name: string; previous: string; next: string } {
  const m = meta.match(/^(\s*version\s+['"])(\d+)\.(\d+)\.(\d+)(['"])/m);
  if (!m) throw new Error("No semver 'version' line found in metadata");
  const previous = `${Number(m[2])}.${Number(m[3])}.${Number(m[4])}`;
  const next = nextSemver(previous, level);
  const name = meta.match(/^\s*name\s+['"]([^'"]+)['"]/m)?.[1] ?? "cookbook";
  return {
    meta: meta.replace(m[0], `${m[1]}${next}${m[5]}`),
    name,
    previous,
    next,
  };
}

/**
 * Prepend a dated changelog section for `version` above the first existing
 * `## ` heading (or append it when the changelog has no sections yet).
 */
export function prependChangelog(
  changelog: string,
  version: string,
  changes: string[],
  today: string,
): string {
  const section = `## ${version} - ${today}\n\n${
    changes.map((x) => `- ${x}`).join("\n")
  }\n\n`;
  const idx = changelog.search(/^## /m);
  return idx === -1
    ? changelog.trimEnd() + "\n\n" + section
    : changelog.slice(0, idx) + section + changelog.slice(idx);
}

/**
 * The `@reethikarr/chef-cookbook` behavior type definition.
 *
 * Exposes the global arguments (`cookbookPath`, `suite`), the `run` and
 * `release` data specs, and the `converge`, `verify`, `destroy`, `lockPolicy`,
 * `release`, `commit` and `push` methods consumed by the chef-red / chef-green
 * workflows.
 */
export const model = {
  type: "@reethikarr/chef-cookbook",
  version: "2026.10.22.3",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.10.22.3",
      description:
        "Version bump, no globalArguments schema change (idempotent commit branch step)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    run: {
      description: "Result of a kitchen/chef command",
      schema: RunSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    release: {
      description: "Version bump and changelog entry applied to the cookbook",
      schema: ReleaseSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    converge: {
      description: "kitchen converge against the prod-like instance(s)",
      arguments: NoArgs,
      execute: (_a: unknown, c: Context) =>
        recorded(c, "converge", "kitchen", ["converge", c.globalArgs.suite]),
    },
    verify: {
      description: "kitchen verify (InSpec/Cinc Auditor integration tests)",
      arguments: NoArgs,
      execute: (_a: unknown, c: Context) =>
        recorded(c, "verify", "kitchen", ["verify", c.globalArgs.suite]),
    },
    destroy: {
      description: "kitchen destroy the EC2 test instance(s)",
      arguments: NoArgs,
      execute: (_a: unknown, c: Context) =>
        recorded(c, "destroy", "kitchen", ["destroy", c.globalArgs.suite]),
    },
    lockPolicy: {
      description:
        "Regenerate the lockfiles in the cookbook's policies/ directory by running the configured lockCommand from cookbookPath.",
      arguments: NoArgs,
      execute: (_a: unknown, c: Context) => {
        const [program, args] = parseCommand(c.globalArgs.lockCommand);
        return recorded(c, "lock", program, args);
      },
    },
    release: {
      description:
        "Bump the semver version in metadata.rb and prepend a CHANGELOG entry",
      arguments: z.object({
        level: z.enum(["major", "minor", "patch"]),
        changes: z.array(z.string()).min(1).describe("Changelog bullet points"),
        changelogFile: z.string().default("CHANGELOG.md"),
      }),
      execute: async (
        args: {
          level: "major" | "minor" | "patch";
          changes: string[];
          changelogFile: string;
        },
        c: Context,
      ) => {
        const root = c.globalArgs.cookbookPath;
        const metaPath = `${root}/metadata.rb`;
        const metaText = await Deno.readTextFile(metaPath);
        const { meta, name, previous, next } = bumpMetadataVersion(
          metaText,
          args.level,
        );
        await Deno.writeTextFile(metaPath, meta);

        const today = new Date().toISOString().slice(0, 10);
        const clPath = `${root}/${assertSafeRelativePath(args.changelogFile)}`;
        let cl: string;
        try {
          cl = await Deno.readTextFile(clPath);
        } catch {
          cl = `# ${name} CHANGELOG\n\n`;
        }
        await Deno.writeTextFile(
          clPath,
          prependChangelog(cl, next, args.changes, today),
        );

        const handle = await c.writeResource("release", "release", {
          cookbook: name,
          previousVersion: previous,
          version: next,
          level: args.level,
          changelogFile: args.changelogFile,
        });
        return { dataHandles: [handle] };
      },
    },
    commit: {
      description:
        "Create a branch and commit all cookbook changes. Refuses if any changed file looks like a secret (env file, private key, keystore, credentials, Terraform state)",
      arguments: z.object({
        branch: z.string().min(1),
        message: z.string().min(1),
      }),
      execute: async (
        args: { branch: string; message: string },
        c: Context,
      ) => {
        // Idempotent on re-run: create the branch, or switch to it if it
        // already exists (a plain `checkout -b` fails on the second run).
        const created = await run(c, "branch", "git", [
          "checkout",
          "-b",
          assertSafeBranch(args.branch),
        ]);
        if (!created.success) {
          await strict(c, "branch", "git", [
            "checkout",
            assertSafeBranch(args.branch),
          ]);
        }
        // swamp-quality-ignore deno-command: documented in README, run without a shell
        const status = await new Deno.Command("git", {
          args: ["status", "--porcelain", "-uall"],
          cwd: c.globalArgs.cookbookPath,
          stdout: "piped",
        }).output();
        const changed = new TextDecoder().decode(status.stdout)
          .split("\n").filter((l) => l.length > 3).map((l) => l.slice(3));
        const risky = findSensitivePaths(changed);
        if (risky.length > 0) {
          throw new Error(
            `Refusing to stage files that look like secrets: ${
              risky.join(", ")
            }. Remove them or add them to .gitignore.`,
          );
        }
        await strict(c, "add", "git", ["add", "-A"]);
        const result = await strict(c, "commit", "git", [
          "commit",
          "-m",
          args.message,
        ]);
        const handle = await c.writeResource("run", "commit", result);
        return { dataHandles: [handle] };
      },
    },
    push: {
      description:
        "Push the release branch to origin. The merge request itself is opened by the gitlab model (@webframp/gitlab create_merge_request), which needs the branch to exist on the remote.",
      arguments: z.object({
        branch: z.string().min(1),
      }),
      execute: async (args: { branch: string }, c: Context) => {
        const result = await strict(c, "push", "git", [
          "push",
          "-u",
          "origin",
          assertSafeBranch(args.branch),
        ]);
        const handle = await c.writeResource("run", "push", result);
        return { dataHandles: [handle] };
      },
    },
  },
};
