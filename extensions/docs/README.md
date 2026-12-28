# swamp-training

A practice repo for [swamp](https://github.com/swamp-club/swamp). It has two parts:

1. **Chef cookbook change flow** (the real one): a test-first workflow for changing a Chef cookbook, from success criteria through to a GitLab merge request. See [Chef cookbook workflows](#chef-cookbook-workflows).
2. **Training examples**: three small workflows, each showing one swamp idea. They run on your own machine against a toy Terraform file with no cloud accounts and no providers to download, so nothing real can break. See [NOTES.md](NOTES.md) for commands and exercises.

## The two building blocks

**Models** (newer swamp versions call them **behaviors**; `swamp model ...` and `swamp behavior ...` both work) are single, named units of work with typed methods. Each one wraps one shell command and can be run on its own. Swamp saves the result (output and exit code) so other steps can read it later.

**Workflows** chain models together into a flow of steps. They can run in order or in parallel, wait for a human, check results, or run on a schedule.

## Chef cookbook workflows

The change flow is test-first and runs against EC2 with Test Kitchen. Tests are InSpec integration tests, never unit tests. Cookbooks live in their own repos, so each run is given a `cookbookPath`. The rules that AI assistants follow are in [`.kiro/steering/chef-cookbook.md`](.kiro/steering/chef-cookbook.md).

Two workflows, not one, because the change itself gets written between them:

| Workflow | What it does |
|---|---|
| `@reethikarr/chef-red` | Converges the unchanged cookbook, then runs the new InSpec test and asserts it **fails**. The EC2 instance is left running. |
| `@reethikarr/chef-green` | Converges the change and asserts the tests **pass**. Then bumps the version, prepends `CHANGELOG.md`, regenerates the lockfiles in `policies/` with the configured `lockCommand`, and commits. It **stops for approval** before pushing and opening the merge request. The EC2 instance is always destroyed at the end. |

The flow for a task such as "install the aws cli":

1. Get the success criteria from the task (a Redmine issue, pasted in) and confirm them.
2. Write the InSpec control under `test/integration/`.
3. `swamp workflow run @reethikarr/chef-red --input cookbookPath=<path>`. The test must fail.
4. Write the change in the cookbook.
5. Pick the semver level (new tool is `minor`, fix is `patch`, breaking is `major`), then run `@reethikarr/chef-green`.
6. Review the commit with `git -C <path> show`, then approve and resume.

```bash
swamp workflow run @reethikarr/chef-green \
  --input cookbookPath=<path> --input bump=minor \
  --input 'changes=["Install aws cli"]' \
  --input branch=<branch> --input gitlabProject=<group/cookbook> \
  --input mrTitle="<title>"

swamp workflow approve @reethikarr/chef-green approve-mr
swamp workflow resume @reethikarr/chef-green
```

If a run is abandoned after `@reethikarr/chef-red`, run `kitchen destroy` in the cookbook so the EC2 instance does not keep costing money. If a step fails, check `swamp report get @swamp/workflow-summary --workflow <name> --json` before retrying.

The model behind both workflows is `chef-cookbook` (`extensions/models/chef_cookbook.ts`, type `@reethikarr/chef-cookbook`). Its methods are `converge`, `verify`, `destroy`, `lockPolicy`, `release`, `commit` and `push`. After approval, the workflow pushes the branch with `push`, then opens the merge request with the `gitlab` model's `create_merge_request`.

### Connected services

| Model | Extension | Purpose |
|---|---|---|
| `gitlab` | `@webframp/gitlab` | Your GitLab host. Keep the host and token in a swamp vault and reference them with `vault.get`. |
| `redmine` | `@webframp/redmine` | Optional. Keep the host and key in a swamp vault. |

Store secrets with `swamp vault put <vault> <key>`. Never paste them into chat or put them in files.

## Using it with AI tools

The repo is set up for both Claude Code and kiro-cli (`swamp repo upgrade --tool claude --tool kiro`). Start kiro with `kiro-cli chat --agent swamp`. The kiro agent can only run `swamp` commands, so run the `git show` review and any `kitchen destroy` yourself.

`CLAUDE.md` has a block managed by swamp, which `swamp repo upgrade` rewrites. The Chef rules live outside that block, in the `.kiro/steering/` file, so an upgrade cannot remove them.

## Training models (`models/command/shell/`)

All of these are `command/shell` models: small, single-purpose shell commands.

| Model | What it does |
|---|---|
| `tf-init` | Runs `terraform init` to prepare the Terraform folder. |
| `tf-plan` | Runs `terraform plan` and saves the plan to a file, so that exact plan can be applied later. |
| `tf-apply` | Applies the saved plan. |
| `tf-plan-drift` | Runs `terraform plan` without saving it. It only checks whether anything has changed. |
| `check-terraform` | Compares the installed Terraform version with the pinned one (1.14.7). |
| `check-devbox` | Compares the installed devbox version with the pinned one (0.18.0). |
| `check-chef` | Compares the installed Chef Workstation version with the pinned one (26.2.1). |
| `notify-send` | A placeholder notifier that just prints a message. It can later be swapped for Slack or Teams. |

## Training workflows (`workflows/`)

### `tf-deploy`: plan, approve, apply
Runs `init`, then `plan`, and then **stops and waits for a person to approve**. Only after approval does it apply. If you reject, nothing changes.
*Shows:* manual approval gates, pausing and resuming a run.

### `devbox-doctor`: weekday toolchain check
Runs every weekday at 9am. It checks the Terraform, devbox and Chef versions in parallel, then reports pass or fail for each. A wrong version still gets reported instead of stopping the run.
*Shows:* scheduled runs, parallel steps, assertions.

### `tf-drift`: drift check with alerts
Runs every 30 minutes. It checks whether the real infrastructure differs from the Terraform file and, if so, calls the `notify` workflow. If nothing has changed, it sends nothing.
*Shows:* guards (a guard that is true *skips* the step) and calling one workflow from another.

### `notify`: reusable alert
A small workflow that takes a `message` and a `severity` (`info`, `warn` or `critical`) and sends the alert through `notify-send`. `tf-drift` calls it, and any other workflow can too.
*Shows:* workflow inputs and reuse.

## The Terraform sandbox (`terraform/main.tf`)

One toy resource (`terraform_data`) that stores a message. Nothing real is created. Change the `message` variable to cause drift on purpose and see the workflows react.

## Quick start

```bash
swamp workflow validate tf-deploy   # check a workflow is valid
swamp workflow run tf-deploy        # run it (pauses at the approval gate)
swamp workflow run devbox-doctor    # check tool versions
swamp workflow run tf-drift         # check for drift
```

## Other files

- `CLAUDE.md`: rules for how AI assistants should work in this repo.
- `.kiro/`: the kiro-cli agent, steering rules (including the shared Chef rules) and hooks.
- `extensions/models/chef_cookbook.ts`: the `chef-cookbook` model.
- `vaults/`: vault definitions only. Secret values are stored encrypted outside git.
- `NOTES.md`: walkthroughs and "try this" exercises for each training workflow.
- `.swamp.yaml`, `.swamp/`: swamp's own config and stored run data.

## Security

The behavior spawns subprocesses with `Deno.Command`, never through a shell:

| Program | Used by | Arguments |
|---|---|---|
| `kitchen` | `converge`, `verify`, `destroy` | Fixed subcommand plus the `suite` regex. |
| `chef` (or your `lockCommand`) | `lockPolicy` | Split on whitespace from the `lockCommand` argument you set. Treat it as trusted configuration. |
| `git` | `commit`, `push` | Fixed subcommands. Branch names are validated (no leading `-`, no `..`). |

Guards in the code:

- Branch names are checked before every `git` call, so a value such as `--receive-pack=...` is rejected.
- `changelogFile` must stay inside the cookbook checkout. `..` and absolute paths are rejected.
- `commit` refuses to stage files that look like secrets: env files, private keys, keystores, credentials and Terraform state.
- Nothing in the extension holds a credential. Git uses your own configured credentials.
