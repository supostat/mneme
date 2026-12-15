#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { loadConfig } from "../src/config";
import { resolveCorpus } from "../src/corpus";
import { phaseDocumentsFromSpec } from "../src/workflow/from-spec";
import { applyMigration, planMigration, specSlug } from "../src/workflow/migration";
import {
  renderHoldersRefusal,
  renderKeptFolder,
  renderMigrated,
  renderMigrationManifest,
  renderPathList,
  renderRefusalForecast,
  renderReplacement,
  renderRunCommand,
  renderSpecHolders,
  writtenAbsolutePaths,
} from "../src/workflow/migration-rendering";
import { findReplacementHolders } from "../src/workflow/spec-holders";

// Thin human-driven CLI over the phase-file persistence library (mirrors scripts/replay.ts): read a
// spec, generate phase documents via from-spec, resolve the current project's corpus, and plan the
// phase-file writes into <corpusDir>/workflow/<spec-slug>/. Dry-run by default (prints the manifest,
// writes nothing); --apply performs the writes, replacing the folder whole when a phase changed or
// was dropped. It speaks the lines of the workflow_migrate tool. Exit codes: 0 written or nothing to
// write, 1 an unfinished run holds the spec so apply refuses (or would), 2 fault.

const USAGE = "usage: bun scripts/migrate.ts <spec-path> [--apply]";

export interface MigrateArgs {
  specPath: string;
  apply: boolean;
}

export function parseMigrateArgs(argv: string[]): MigrateArgs {
  let specPath: string | undefined;
  let apply = false;
  for (const token of argv) {
    if (token === "--apply") {
      apply = true;
    } else if (token.startsWith("--")) {
      throw usageError(`unknown flag: ${token}`);
    } else if (specPath === undefined) {
      specPath = token;
    } else {
      throw usageError(`unexpected argument: ${token}`);
    }
  }
  if (specPath === undefined) throw usageError("missing <spec-path>");
  return { specPath, apply };
}

function usageError(detail: string): Error {
  return new Error(`${detail}\n${USAGE}`);
}

function writeLine(text: string): void {
  process.stdout.write(`${text}\n`);
}

function writeSection(text: string): void {
  if (text !== "") writeLine(text);
}

export async function main(argv: string[]): Promise<number> {
  let args: MigrateArgs;
  try {
    args = parseMigrateArgs(argv);
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 2;
  }
  try {
    const phases = phaseDocumentsFromSpec(readFileSync(args.specPath, "utf8"));
    const corpus = await resolveCorpus(process.cwd(), {
      corpusName: loadConfig(process.cwd()).corpus.name,
    });
    const plan = planMigration(phases, corpus.corpusDir, specSlug(args.specPath), new Date());
    const holders = await findReplacementHolders({ corpus, projectRoot: process.cwd() }, plan);
    const refused = holders.holding.length > 0;
    if (!args.apply) {
      writeLine(renderMigrationManifest(plan));
      writeSection(renderReplacement(plan));
      writeSection(renderSpecHolders(holders));
      writeLine(renderPathList("Full paths (dry-run, nothing written yet):", plan.writes.map((write) => write.absolutePath)));
      writeLine(refused ? renderRefusalForecast(holders) : renderRunCommand(plan));
      return refused ? 1 : 0;
    }
    if (refused) {
      writeLine(renderMigrationManifest(plan));
      writeSection(renderReplacement(plan));
      writeSection(renderSpecHolders(holders));
      process.stderr.write(`${renderHoldersRefusal(plan, holders)}\n`);
      return 1;
    }
    const report = await applyMigration(plan, { specPath: args.specPath, corpus });
    writeLine(renderMigrated(plan, report));
    writeSection(renderKeptFolder(report));
    writeSection(renderSpecHolders(holders));
    const writtenPaths = writtenAbsolutePaths(plan, report);
    if (writtenPaths.length > 0) {
      writeLine(renderPathList("Written:", writtenPaths));
    }
    writeLine(renderRunCommand(plan));
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 2;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
