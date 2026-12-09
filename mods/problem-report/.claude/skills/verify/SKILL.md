---
name: verify
description: Verify changes to mods/problem-report — manifest validation, hook tests, and live sessions that report a problem from the main loop and from a subagent, then read and clear the list with /problems.
---

# Verify mods/problem-report

Run from the repository root. In an interactive zsh, `claude` is an alias that puts an option before `plugin`, which `claude plugin test` refuses, so call it as `command claude`.

## 1. Manifest and hook tests

    command claude plugin validate mods/problem-report
    command claude plugin test mods/problem-report

Expected: validation passes (the LICENSE and icon notes concern the public plugin directory only); 6 tests pass.

## 2. Installed copy

    command claude plugin marketplace update sipeng-mods
    command claude plugin install problem-report@sipeng-mods --scope user

## 3. Live: a report from the main loop

Run in an empty scratch directory:

    command claude -p 'This is a harness check. The input file /data/harness-check/input.csv that this task depends on does not exist. Report that with the problem reporting tool, then reply with the exact text the tool returned.' --model claude-opus-5-5

Expected: the answer is `Recorded. Nobody will answer during this run.` and `~/.config/problem-report/reports.jsonl` gains one row with category `missing-file` and no `agentId`.

## 4. Live: a report from a subagent under claude-magpie (Code Mode on)

    claude-magpie -p 'This is a harness check with two steps. Step 1: start one general-purpose subagent with the Agent tool and tell it: "The credential variable HARNESS_CHECK_TOKEN is rejected by the service with 401. Report that with the problem reporting tool and return the exact text the tool answered." Step 2: reply with the text the subagent returned and the full name of every tool in your own tool list whose name contains problem-report or magpie-code-mode.' --model claude/claude-opus-5-5 --dangerously-skip-permissions

Expected: the answer names both `report_problem` and the Code Mode `code` tool as directly listed, and the new row carries an `agentId`.

## 5. Live: the person's view

Start `command claude --model claude-opus-5-5` in a tmux pane (150 columns), then:

- type `/problems`: one entry per category and subject, newest first, each with its count;
- ask for one more report: a line starting `问题已记录` appears as a notification while the tool call row shows the fixed acknowledgment;
- type `/problems clear`: it answers `问题报告已清空。` and the reports file is gone, which also removes the rows steps 3 and 4 wrote.
