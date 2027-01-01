# 18 — Enable the v3.1 natural gas rule and correct approved records

This is done once per environment, after the release that carries migration
`20261231120000_natural_gas_v31` is live there with the capability `natural_gas_v31` off. The rule is
[D-20261230-05](../../docs/decisions/log/2026-12.md#d-20261230-05). The command's switches are in
[commands](../../docs/development/commands.md#correct-approved-natural-gas-figures-once-specification-v31).

**Each of steps 3, 4 and 7 needs the owner's own go-ahead for that environment.** An approval for QA
is none for production. Production follows QA, with its own release, lists, approval and files. **No
step is skipped because the first list is empty:** a record can be approved under the former rule
until the capability is on, so only the list of step 5 decides whether there is something to write.

| Step | QA | Production |
| --- | --- | --- |
| Before 1 | The release is served with the capability off | The same release, by [runbook 17](17-production-deploy.md) |
| 1, 2 | First list, handed over | The same, from production |
| 3 | `QA deploy` stopped until step 8 is done, owner Terraform release | Setting in a pull request, `Deploy Production` with the run ID of the served release |
| 4 | In the live API container | From the owner shell |
| 5 | Second list and the owner's approval of it | The same |
| 6, 7 | Only when the second list names a record | The same |
| 8 | Always | Always |

The names file and the reports of a customer's environment are private. Keep them in the owner's
private records, never in Git, a pull request, a log or a shared note.

## Prepare the shell

Open a **new** private Bash shell, without tracing or recording. Nothing below relies on a variable of
an earlier shell or rollout. You need Node 22, Docker on macOS, `az login` for step 3, the owner session
URL of the environment (`direct-url`: session pooler, port 5432) and, for step 4 in production, the
runtime URL (`database-url`). In both, replace only the path in `sslcert` with
`<absolute path of the checkout>/infra/certs/prod-ca-2021.crt`: every command below accepts that one.

Use a clean checkout of the **deployed** source SHA with no `.env` file, built before a secret is loaded:

```bash
set +x; umask 077; set -o noclobber; unset HISTFILE
unset DATABASE_URL DIRECT_URL ENABLED_CAPABILITIES
cd '<absolute path of the checkout>'
git status --short; git rev-parse HEAD          # nothing, then the deployed SHA
find . -name '.env*' -not -name '*.example' -not -path '*/node_modules/*'   # nothing: a command would take its URL from one
pnpm install --frozen-lockfile && pnpm --filter @tonyai/api... build
EVIDENCE_DIR='<absolute path of a new private directory>'; mkdir -m 700 "$EVIDENCE_DIR"
REPO=$PWD; cd apps/api; CLI=dist/activity-records/gas-recalculation.cli.js
run() { node "$@"; }
# What a report says, short: a refusal is written into the report, not to the screen.
summary() { node -e '
  const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  for (const [k, v] of Object.entries(r)) {
    if (k === "groups" || k === "reviewQueue") continue;
    console.log(k + ":", k !== "problems" && Array.isArray(v) ? v.length : v);
  }
  const reasons = {};
  for (const { reason } of [...(r.records ?? []), ...(r.reviewQueue?.uncomparable ?? [])]) if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
  if (r.records) console.log("reasons:", reasons);' "$1"; }
# Runs a command into a new report, numbered when repeated, and shows that one: report <name> <command>
report() { local name=$1 n=1 file code; shift
  while [ -e "$EVIDENCE_DIR/$name-$n.json" ]; do n=$((n + 1)); done; file=$EVIDENCE_DIR/$name-$n.json
  run "$@" > "$file"; code=$?; echo "report: $file"; summary "$file"; return $code; }
```

On macOS define `run` again, so that every command below runs in the Linux container that
[runbook 05](05-rotation.md#load-or-withdraw-from-the-owner-workstation) explains. It passes the secrets
by name:

```bash
docker pull node:22.23.3-bookworm
NODE_IMAGE=$(docker image inspect --format '{{index .RepoDigests 0}}' node:22.23.3-bookworm); echo "$NODE_IMAGE"
run() { docker run --rm -v "$REPO:$REPO:ro" -v "$EVIDENCE_DIR:$EVIDENCE_DIR" -w "$PWD" \
  -e DIRECT_URL -e DATABASE_URL -e ENABLED_CAPABILITIES "$NODE_IMAGE" node "$@"; }
```

Then load the owner URL. **Enter this line alone**, and the URL at its prompt. Pasted together with another
line, the prompt takes that line as its answer, and the URL is then typed at the open shell:

```bash
read -rs -p 'Owner session URL: ' DIRECT_URL; echo; export DIRECT_URL
```

**Check which environment it belongs to:**

```bash
run -e 'try { const u = new URL(process.env.DIRECT_URL); console.log(u.username, u.hostname) } catch { console.log("not a valid URL") }' | tee "$EVIDENCE_DIR/environment.txt"
```

The user must be `postgres.` and the project reference of **this** environment. QA and production may
share a host name, and production began as a copy of QA, so neither the host nor a record's ID tells them
apart. Use a new shell and a new evidence directory for the other environment.

**Coming back in a new shell**, after a stop or while an approval is awaited, repeat this section with four
differences: set `EVIDENCE_DIR` to the directory in use **without** `mkdir`; skip the install and the build
if the checkout is unchanged; once step 3 is done, run its `export ENABLED_CAPABILITIES` line; and type `LIST`,
`APPROVED_SHA256` and `APPROVED_COUNT` again where their step sets them. Check the environment again, into
`environment-2.txt`.

Every command below but those of step 4 on QA runs through `report`, which gives a repeated step a new file and shows the report just
written. **A refused run says so only there:** `mode: refused`, with the `problems` named. An error in place
of the summary means that there is no report.

The owner URL must allow more than one connection, because the write reads through a second one. The
first one holds its transaction open and idle meanwhile, and a list reads in one transaction too. Ask for
the session's limits, which the provider may set:

```bash
run -e 'const { PrismaClient } = require("@tonyai/db"); const db = new PrismaClient({ datasourceUrl: process.env.DIRECT_URL });
  db.$queryRaw`SELECT name, setting, unit FROM pg_settings WHERE name IN (${"statement_timeout"}, ${"idle_in_transaction_session_timeout"}, ${"transaction_timeout"})`
    .then(console.table, () => console.log("not read")).finally(() => db.$disconnect())'
```

Each has to be 0 (no limit) or at least two minutes, and `transaction_timeout` longer than a list takes.

## 1. List

```bash
report list-1-report $CLI --manifest-out="$EVIDENCE_DIR/list-1.json" --names-out="$EVIDENCE_DIR/names-1.csv" \
  && shasum -a 256 "$EVIDENCE_DIR/list-1.json"
```

It only reads. Check that `counts` names every group, and note `will_change`,
`willChangeByInput`, `corrected` and `datasets`. `corrected` counts the records that runs have corrected
in this environment so far, by the records' own history: before the first write it is 0.

| Group | Who settles it |
| --- | --- |
| `will_change` | This runbook, once the owner approves the list |
| `two_meanings_decided`, `billed_8250_decided` | The owner, record by record. No run changes them |
| `two_meanings_open` | Its author, with the invoice. The form asks |
| `billed_8250_open` | Only listed: the value may be right |
| `open_changes` | Step 4, or its author after a return. The figure may be equal: v3.1 names other inputs, so an approval would refuse the record as stale |
| `factor_differs` | Listed and left. Something beside the formula differs, or the stored figure is not the one the former rule gives (`note`); find out why first |
| `other_year`, `locked`, `closed_year`, `archived_organisation`, `legacy_or_uncalculated` | Listed and left |
| `unchanged` | Nothing to do |

## 2. Hand over

Give `names-1.csv` to the product manager privately, also when `will_change` is empty. Record the
SHA-256 of `list-1.json`. This list prepares the decision; the list of step 5 is the one that is approved.

## 3. Enable the capability

**QA.** Follow [runbook 11](11-qa-hosted.md#enabling-a-release-capability-on-hosted-qa), which names the
logins, variables, files and commands from a clean shell. Use a separate shell for it: the owner URL has
no place there. Leave `QA deploy` **disabled until step 8 is done**: a merge in between would move QA
away from the source this checkout holds.

**Production.** Set `enabled_capabilities` as in [runbook 17](17-production-deploy.md#change-a-setting),
and start that run with the run ID of the release production **already serves**: an empty run ID would
also ship what QA serves now, later migrations included. The summary of the last successful
`Deploy Production` run names it, as the QA deploy run its release came from. Start no other production
deploy until step 8 is done.

**Both.** In the shell that is logged in to Azure, read the live setting back. Then confirm that the
revision without the capability has no replica left, so nothing can approve under the former rule any
more. Keep both answers with the evidence:

```bash
az containerapp show -g <resource group> -n <API app> \
  --query "properties.template.containers[0].env[?name=='ENABLED_CAPABILITIES'].value" -o tsv
az containerapp revision list -g <resource group> -n <API app> --all \
  --query "[].{name:name,active:properties.active,replicas:properties.replicas}" -o table
```

The first prints `natural_gas_v31`. Only the new revision is active, and every other shows 0 replicas. Go
on only then. The commands check their own shell's setting, never the deployed API's, so set it in the
**owner shell** too, for QA and production alike:

```bash
export ENABLED_CAPABILITIES=natural_gas_v31
```

From here on, an
open record with two meanings is refused until its author chooses, and every deploy and rollback refuses
a release without the marker.

Do steps 4 to 8 soon after: until then an approved record keeps its old figure beside new ones.

## 4. Reprice open drafts

Run `draft-reprice` as in
[commands](../../docs/development/commands.md#reprice-open-records-after-a-rule-or-edition-change):
the dry run first, then the write.

**QA**, inside the live API container, which holds the runtime login and the capability. Run it from the
shell that is logged in to Azure, with the evidence directory's full path. This is the macOS form; on
Linux it is `script -c "<the az command>" <file>`:

```bash
script -q '<evidence directory>/reprice-dry-run.txt' az containerapp exec -g <resource group> -n <API app> \
  --command "node /app/apps/api/dist/activity-records/draft-reprice.cli.js"
```

**Production**, from the owner shell. Enter the first line alone, and the URL at its prompt:

```bash
read -rs -p 'Runtime URL: ' DATABASE_URL; echo; export DATABASE_URL
```

```bash
run -e 'try { const u = new URL(process.env.DATABASE_URL); console.log(u.username, u.hostname) } catch { console.log("not a valid URL") }'   # tonyai_runtime.<this project>
report reprice-dry-run dist/activity-records/draft-reprice.cli.js
```

**Check `"gasRule": "v3.1"` in the dry run before writing.** `v2.1` means the setting is missing: old
drafts then read `up_to_date`, and records already on the new rule are refused as `newer_gas_rule`. Then
write: on QA the same command with `--apply --allow-remote` after the file name inside `--command`, and a
new report name, `reprice.txt` here, since `script` writes over an existing file. In production:

```bash
report reprice dist/activity-records/draft-reprice.cli.js --apply --allow-remote
```

**Read from the report whether to repeat the write; do not rely on the exit code.** Repeat it while `busy`
or `write_unconfirmed` is the reason of any record:

- **Production:** the summary's `reasons` names one of them. It counts both lists of the report.
- **QA:** the recorded output is the command's own report, which has no `reasons`. Look in both of its
  lists, `records[].reason` and `reviewQueue.uncomparable[].reason`. This reads both, in any shell:

```bash
node -e '
  const text = require("node:fs").readFileSync(process.argv[1], "utf8").replace(/\r/g, "");
  const report = /\{\n  "mode"[^]*\n\}/.exec(text);
  if (!report) { console.log(text.slice(-500) + "\nno complete report: read the lines above, correct the command if they name a mistake, then repeat"); process.exit(1); }
  const r = JSON.parse(report[0]);
  const open = [...r.records, ...r.reviewQueue.uncomparable].filter((e) => e.reason === "busy" || e.reason === "write_unconfirmed");
  console.log(r.mode, r.gasRule, r.counts);
  if (r.mode !== "apply") console.log("a dry run: nothing was written");
  else console.log("repeat:", open.length ? "yes" : "no", open.map((e) => e.id + " " + e.reason));' '<evidence directory>/reprice.txt'
```

On QA give each repeat a new file name, here too; `report` numbers its files itself. Afterwards, in production:

```bash
unset DATABASE_URL
```

The report's `refused` records with `gas_input_confirmation_required` are
the ones that wait for their authors, and its exit code is then 2. A record of a closed year or a locked
period is `skipped`, and the run goes on with the others. `busy` means that this run did not write the record:
somebody held it, its period, its year or a table the prices are read from for more than 3 seconds, the
write took more than its 15 seconds, or the database stopped answering. A record in review that could not
be read for the same reasons is `busy` too, under `uncomparable`. `write_unconfirmed` means that its write
may stand: no answer came, and the look afterwards got none either. The run goes on with the next record
in both cases, and its exit code is 2.

**No record has a fixed time.** While no connection can be had, a record is given up at once or within about 15 seconds.
Once connected, its reads have 120 seconds in all and its write 15, but both are checked between statements
only, and the 3 seconds are for a lock alone: a statement already sent over a line that has gone slow or
silent can take longer, and the look after an unanswered write is a transaction of its own. The command
prints nothing before its report, so a slow run looks like one that hangs. It may be stopped: it leaves no
report then, and is repeated.

A repeat settles `busy` and `write_unconfirmed` and writes no record twice, also after a run that was stopped
or ended without a report. If a record stays `busy`, find the session that holds it, or run from nearer the database. Records in review that it reports
as stale are returned to their authors by their reviewers.

## 5. List again and approve

```bash
LIST=2          # the number of this list: 3, 4 and so on each time this step is repeated
LAST=1          # the number of the list handed over last
report "list-$LIST-report" $CLI --manifest-out="$EVIDENCE_DIR/list-$LIST.json" --names-out="$EVIDENCE_DIR/names-$LIST.csv" \
  && shasum -a 256 "$EVIDENCE_DIR/list-$LAST.json" "$EVIDENCE_DIR/list-$LIST.json"
```

It ends with two hashes, the earlier list's first. **The two file names must differ.** Without the hashes there is no new list: a number used before is
refused, for example. In a new shell, type both numbers again.

- **The two hashes are equal.** The records and figures are the same. The owner
  approves this file.
- **They differ.** Hand over its names file privately, and the owner approves the new list afresh. An
  earlier approval does not cover it.
- **`will_change` is 0.** There is nothing to write. Skip steps 6 and 7 and do step 8.

An approval names two things, in the owner's own note and not beside the file: the SHA-256 of
the list and the number of its records.

The former rule approves no new record any more, but **an approved one can still join the list**: when its
period is unlocked, its year reopened or its organisation restored, for example. The write then refuses
the whole file, because that record would change and is not in it. Ask the masterkeys to unlock and reopen
nothing for 2026 until step 8 is done. If it happened all the same, repeat this step.

## 6. Dry run

Type both values from the owner's note. **Check the file against them before each use, here and in step 7:**

```bash
LIST='<number of the approved list>'; APPROVED_SHA256='<from the approval>'; APPROVED_COUNT='<from the approval>'
printf '%s  %s\n' "$APPROVED_SHA256" "$EVIDENCE_DIR/list-$LIST.json" | shasum -a 256 -c - \
  && report "dry-run-$LIST" $CLI --manifest="$EVIDENCE_DIR/list-$LIST.json" --expected-count="$APPROVED_COUNT"
```

`OK` says only that this is the approved file. `FAILED` means that it is not: stop. `FAILED open or read`
means that `EVIDENCE_DIR` or `LIST` is wrong. **The dry run is good when the summary says `mode: dry_run`,
`expected` and `changed` equal to the approved count, and `alreadyDone: 0`.** With `mode: refused` the whole
file is refused: `problems` names every entry that does not match its record and every record missing from
the file. The table of step 7 says what comes next: a wrong count is typed again, and a record that does not
match needs step 5, for a new list with an approval of its own. Never edit the file.

Time this run. The write prices the same records again inside one transaction of at most 120 seconds, and
a longer one is undone whole. If the dry run takes more than a minute, stop and run it from nearer the
database.

## 7. Write

Take a quiet moment and check that today's database backup exists. Until it commits, the run holds the
records, their periods and the year, and an approval, a closing, a factor release or a dataset capture
that comes at the same time waits. It waits itself for a capture that is already under way, and for any
other writer of those records, at most 30 seconds for each lock. That limit holds on both connections the
run uses: the one that writes and the one that reads the prices, the history and the datasets. The
transaction is given up after 120 seconds and the lock it is waiting for then, so a run that commits nothing
ends within about three minutes while the database answers. The list and the dry run keep the same 30 seconds.

An approval, a closing or a capture that waits for the run may give up after 2 to 30 seconds with an error:
nothing is lost, and it works when it is tried again after the run. A capture waits in every organisation.
Load or withdraw no factor release meanwhile: a withdrawal gives up after a few seconds and has to be
repeated, and a long load makes the run give up instead. Neither leaves anything half written.

```bash
printf '%s  %s\n' "$APPROVED_SHA256" "$EVIDENCE_DIR/list-$LIST.json" | shasum -a 256 -c - \
  && report "apply-$LIST" $CLI --manifest="$EVIDENCE_DIR/list-$LIST.json" --expected-count="$APPROVED_COUNT" \
    --apply --operator='<role>' --allow-remote=<database-host>
```

`--operator` is a role, never a person. The run writes every record or none. **It is done when the summary
says `mode: apply` and `changed` equal to the approved count.** After a lost answer `alreadyDone` may hold
that count instead, with `changed: 0`: the earlier write stands. `mode: refused` means that this run
wrote nothing. What comes next depends on `problems`:

| Problem | Next |
| --- | --- |
| `another writer kept a lock that this command needs` | The same command again, with the same file. If it comes back, find the session that holds the lock. The list and the dry run say it too |
| The capability is off, the login is not the owner's, or the expected count is not that of the file | Correct the shell by its step ("Prepare the shell", step 3 or the approval), then step 6 with the same file |
| Any other | Step 5 |

**After a lost connection or an error without a report**, do not assume a rollback: the commit may stand, and
only the report after it may have failed. Repeat step 6 with the same file:

| Its answer | What happened | Next |
| --- | --- | --- |
| `alreadyDone` holds the approved count, `changed` is empty | The write stands | Step 8 |
| `changed` holds the approved count, `alreadyDone` is empty | Nothing was written | Step 7 again with the same file. If that fails again, stop: check the owner URL's connections and limits ("Prepare the shell") and the time of step 6 |
| Refused, and the only problems are records that "would change and is not in the file" | The file's own records are as it says, written or not. Another record has joined | Repeat step 5 |
| Refused for a record of the file | It changed since. The report names it | Find out why, then repeat step 5 |

A new list of step 5 settles it: it holds what is still to be written, whatever the lost run did, and
`corrected` says how many records stand corrected. Keep every approved file and its approval.
Writing the same file again is safe.

## 8. Final readback, in every environment

1. **The final list.** Run the list of step 5 once more, with the next `LIST` number, also when nothing
   was written. All of this must hold:
   - `will_change` is **0**. Any other number means that step 5 is still open.
   - `corrected` is the sum of the counts of every approved file whose write stands, over all attempts.
   - `datasets` is the complete list for step 9. It is read from the history of every corrected record, so
     it covers each file, a run whose answer was lost and a record that was locked or voided since. The
     `datasets` of a run's own report covers that file alone.
2. **The approved records that keep another figure.** Compare the groups with those of the list before it,
   and explain each difference: a void by the owner's decision, for example, takes a record out of its
   group. Then look at the approved and locked records of 2026 in `factor_differs`, `locked`, `closed_year` and
   `archived_organisation` whose two figures differ or whose new one is missing. They may still hold the
   former figure, and may join `will_change` when the reason goes. The owner records that they stay as they
   are, or settles them first and goes back to step 5. After step 10 they cannot be corrected any more.
3. After a write, open one record's history: it shows the old figure, the new figure and the reason, as a
   system step. Its approver and decision date are unchanged.
4. Run the [owner reconciliation check](05-rotation.md#owner-reconciliation-check). It reads the owner URL
   from `DATABASE_URL`, unlike this command, and starts at the root of the checkout:

   ```bash
   (cd "$REPO" && DATABASE_URL="$DIRECT_URL" run packages/db/scripts/runtime-role.mjs check)
   ```

5. Record that the environment is done: the date, the SHA-256 and count of every approved file and whether
   its write stands, the report of point 1 and the owner's statement of point 2.
6. On QA, enable `QA deploy` again.
7. **Always**, also after an empty list or a stop: clear the secrets and close the shell.

```bash
unset DIRECT_URL DATABASE_URL ENABLED_CAPABILITIES LIST LAST APPROVED_SHA256 APPROVED_COUNT
exit
```

The correction is not undone by turning the capability off. Each `recalculate` audit row holds the
whole former calculation.

## If the capability has to go off again

Approved figures stay. The former rule refuses std m³, meter indexes and reading dates, and finds an
open record with a billed value or gross energy stale. Saving such a record again would store the
former figure, so ask for no gas entry or repricing until the capability is on again. The form refuses
to save a record whose inputs it would drop. The manual deploy refuses to turn the capability off without
`--ack-disable-capability`, and that switch never lets in a release that cannot read the data.

From then on the live setting no longer says that such data exists. **Deploy no release without the
marker again**: go forward only. The manual deploy still refuses one while the served release has the
marker. `--ack-older-reader` is for an environment where the capability was never on.

## 9. Capture the datasets again

A dataset named under `datasets` in the final list of step 8.1 is not issued and holds an old figure of a
corrected record. Every write waits for a capture under way and holds back a new one, so that list misses
none. Earlier lists and the reports of single runs may miss one. The dataset itself is left as it is, and
stays in the list: its organisation's masterkey captures the year again and issues from the new one. An
issued report stays as issued.

A dataset that was issued before the write is not in the list. It can still be issued in another language
or template, with the former figure. Tell the masterkeys to capture 2026 again for every new report.

## 10. Remove the exception

The migration lets the owner's login change such a calculation, inside this command's transaction
only. A later migration removes that exception. **Merge it only when every environment that needs a
run has completed step 8.** An empty first list is no reason to leave it out. Repeat the
final list of steps 8.1 and 8.2 in every environment before the merge, and in production once more right before
the release that carries that migration: a record unlocked or reopened since would otherwise keep its
former figure for good. If `will_change` is not 0, neither merge nor release: stop `QA deploy` again (on
QA), prepare the shell as above and go back to step 5. Production is released by hand and applies all
pending migrations together, so a release that carried both migrations would remove the exception
before production's run. This runbook and the command go with it.

The capability itself is retired later still, in this order: every environment has it enabled; a
release drops the web's former form, while the API keeps sending `naturalGas`; each environment's
setting is cleared by the release that no longer reads it; only then does the name leave the closed
lists. An API that does not know a name it is given refuses to start. The widened parameter check and
the reading of older snapshots stay.
