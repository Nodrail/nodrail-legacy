// The plugin's hook, run in-process in the folder its host would run it in.
import { runHook as run, type HookDeps } from "../../src/client/hooks.ts";
import { folderOf } from "../run-cli.ts";

export const runHook = (
  stdin: string,
  env: Parameters<typeof run>[1],
  deps: HookDeps = {},
) => run(stdin, env, { cwd: folderOf(stdin), ...deps });
