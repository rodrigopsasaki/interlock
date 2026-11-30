import { existsSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { err, ok, type Result } from "@phyxiusjs/fp";

export function screenPath(worktreePath: string, graph: string, node: string): string {
  return join(worktreePath, ".interlock", "sessions", graph, node, "screen.txt");
}

export function lastNonEmptyLine(text: string): string | undefined {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  return lines.at(-1);
}

export async function writeScreenSnapshot(
  worktreePath: string,
  graph: string,
  node: string,
  text: string,
): Promise<void> {
  const destination = screenPath(worktreePath, graph, node);
  try {
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, text, "utf-8");
  } catch {
    return;
  }
}

export async function keepScreenSnapshot(
  worktreePath: string,
  sharedRoot: string,
  graph: string,
  node: string,
): Promise<Result<void, string>> {
  const source = screenPath(worktreePath, graph, node);
  const destination = screenPath(sharedRoot, graph, node);
  try {
    if (!existsSync(source)) return ok(undefined);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
    return ok(undefined);
  } catch (error) {
    return err(
      `the screen snapshot could not be kept: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
