import { execFile } from "node:child_process";
/**
 * Contract tests for `scripts/extract_framework.ts`.
 *
 * Exercises the real extractor into a temp directory under `os.tmpdir()` and
 * verifies the generated manifest, package metadata, license/notice/AGENTS
 * outputs, dotfile filtering (including `.mgignore` omission), core-only
 * `en-US.json` pruning, and safety guards.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";

import { extractFramework } from "../../scripts/extract_framework.ts";

const execFileAsync = promisify(execFile);

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("extract_framework", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("extracts a clean standalone framework scaffold with adapted metadata and core-only assets", async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "extract-unit-"));
    tempDirs.push(parent);
    const outDir = path.join(parent, "demo-cli");

    await extractFramework({
      projectName: "demo-cli",
      outDir,
      description: "Demo framework CLI",
      author: "Dev Team",
      url: "https://example.com/demo-cli",
      copyrightYear: "2027",
      force: false,
    });

    const sourcePkg = JSON.parse(
      await fs.readFile(path.join(process.cwd(), "package.json"), "utf-8"),
    ) as { devDependencies: Record<string, string> };
    const outPkg = JSON.parse(
      await fs.readFile(path.join(outDir, "package.json"), "utf-8"),
    ) as {
      name: string;
      version: string;
      description: string;
      author: string;
      url: string;
      bin: Record<string, string>;
      files: string[];
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    expect(outPkg.name).toBe("demo-cli");
    expect(outPkg.version).toBe("0.0.1");
    expect(outPkg.description).toBe("Demo framework CLI");
    expect(outPkg.author).toBe("Dev Team");
    expect(outPkg.url).toBe("https://example.com/demo-cli");
    expect(outPkg.bin).toEqual({
      "demo-cli": "./dist/start.js",
      "demo-cli-dev": "./bin/start.ts",
    });
    expect(outPkg.devDependencies).toEqual(sourcePkg.devDependencies);
    expect(outPkg.files).not.toContain("LICENSE-SWE");
    expect(outPkg.files).not.toContain("LICENSE-APACHE-2.0");
    expect(outPkg.scripts["mockserv"]).toBeUndefined();
    expect(outPkg.scripts["test"]).not.toContain("TDEVELOPER");

    // Legal & AGENTS outputs
    const license = await fs.readFile(path.join(outDir, "LICENSE"), "utf-8");
    expect(license).toContain("Copyright (c) 2027 Dev Team");
    expect(license).toContain("MITNC-1.0");

    const notice = await fs.readFile(path.join(outDir, "NOTICE"), "utf-8");
    expect(notice).toContain("demo-cli");
    expect(notice).toContain("faststringwidth.ts");
    expect(notice).not.toContain("tokenworker.js");
    expect(notice).not.toContain("mini-swe-agent");
    expect(notice).not.toContain("oppi");

    const agents = await fs.readFile(path.join(outDir, "AGENTS.md"), "utf-8");
    expect(agents).toContain("`demo-cli`");
    expect(agents).not.toContain("telocity");
    expect(agents).not.toContain("LLMConfigurableProps");

    // Dotfiles & configs (.mgignore and .pre-commit-config.yaml omitted, vendoring ignores pruned)
    expect(await exists(path.join(outDir, ".gitignore"))).toBe(true);
    expect(await exists(path.join(outDir, ".editorconfig"))).toBe(true);
    expect(await exists(path.join(outDir, ".oxfmtrc.json"))).toBe(true);
    expect(await exists(path.join(outDir, ".oxlintrc.json"))).toBe(true);
    expect(await exists(path.join(outDir, "vitest.config.ts"))).toBe(true);
    expect(await exists(path.join(outDir, ".mgignore"))).toBe(false);
    expect(await exists(path.join(outDir, ".pre-commit-config.yaml"))).toBe(
      false,
    );

    const vitestConfig = await fs.readFile(
      path.join(outDir, "vitest.config.ts"),
      "utf-8",
    );
    expect(vitestConfig).toContain("const CORE_ISOLATION_SAFE");
    expect(vitestConfig).toContain("const ISOLATION_SAFE");
    expect(vitestConfig).not.toContain("TEST_EXTRACT");
    expect(vitestConfig).not.toContain("extract-framework");

    const oxlint = await fs.readFile(
      path.join(outDir, ".oxlintrc.json"),
      "utf-8",
    );
    expect(oxlint).not.toContain("src/libs/vendoring");

    // Core files present, telocity-specific files omitted
    expect(
      await exists(
        path.join(outDir, "src/libs/core/corevendoring/faststringwidth.ts"),
      ),
    ).toBe(true);
    expect(
      await exists(path.join(outDir, "src/libs/types/build-constants.d.ts")),
    ).toBe(true);
    expect(await exists(path.join(outDir, "src/commands/hello.ts"))).toBe(true);
    expect(
      await exists(path.join(outDir, "src/commands/config/project.ts")),
    ).toBe(true);
    expect(await exists(path.join(outDir, "src/libs/LLM"))).toBe(false);
    expect(await exists(path.join(outDir, "src/libs/types/LLMTypes.ts"))).toBe(
      false,
    );
    expect(
      await exists(path.join(outDir, "src/commands/config/modelscommand.ts")),
    ).toBe(false);
    expect(
      await exists(
        path.join(outDir, "src/commands/config/openroutercommand.ts"),
      ),
    ).toBe(false);
    expect(await exists(path.join(outDir, "scripts/mockserv.ts"))).toBe(false);
    expect(await exists(path.join(outDir, "data/i18n/fr-FR.json"))).toBe(false);

    // Core docs copied; telocity-only docs excluded
    expect(await exists(path.join(outDir, "docs/devcore/README.md"))).toBe(
      true,
    );
    expect(await exists(path.join(outDir, "docs/devcore/codemap.md"))).toBe(
      true,
    );
    expect(await exists(path.join(outDir, "docs/devcore/api.md"))).toBe(true);
    expect(await exists(path.join(outDir, "docs/devtelocity"))).toBe(false);

    // Core + hello en-US.json keys only
    const enUsText = await fs.readFile(
      path.join(outDir, "data/i18n/en-US.json"),
      "utf-8",
    );
    expect(enUsText).not.toMatch(/telocity/i);
    const enUs = JSON.parse(enUsText) as {
      languages?: unknown;
      help: {
        commands: {
          config: { subcommands: Record<string, string> };
          hello: { flags: Record<string, string> };
        };
      };
      m: { c: { hello: Record<string, string> } };
    };
    expect(enUs.languages).toBeUndefined();
    expect(Object.keys(enUs.help.commands.config.subcommands).sort()).toEqual([
      "edit",
      "lang",
      "reset",
      "wipe",
    ]);
    expect(enUs.help.commands.hello.flags["name"]).toBeDefined();
    expect(enUs.m.c.hello["greeting"]).toContain("{{ .Name }}");
  });

  test("CLI defaults author to a generic placeholder and updates LICENSE/package.json without leaking telocity author", async () => {
    const parent = await fs.mkdtemp(
      path.join(os.tmpdir(), "extract-default-author-"),
    );
    tempDirs.push(parent);
    const outDir = path.join(parent, "generic-cli");

    await execFileAsync(process.execPath, [
      path.join(process.cwd(), "scripts", "extract_framework.ts"),
      "--name",
      "generic-cli",
      "--out",
      outDir,
      "--yes",
    ]);

    const outPkg = JSON.parse(
      await fs.readFile(path.join(outDir, "package.json"), "utf-8"),
    ) as { author: string; url: string };
    const license = await fs.readFile(path.join(outDir, "LICENSE"), "utf-8");

    expect(outPkg.author).toBe("Your Name");
    expect(outPkg.url).toBe("");
    expect(outPkg.author).not.toContain("nnnmouse");
    expect(license).toContain("Your Name");
    expect(license).not.toContain("nnnmouse");
  });

  test("rejects invalid project names and non-empty target directories unless --force is set", async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "extract-guard-"));
    tempDirs.push(parent);

    await expect(
      extractFramework({
        projectName: "Bad_Name",
        outDir: path.join(parent, "bad"),
        description: "desc",
        author: "Dev",
        url: "",
        copyrightYear: "2027",
        force: false,
      }),
    ).rejects.toThrow(/Invalid project name/);

    const occupied = path.join(parent, "occupied");
    await fs.mkdir(occupied, { recursive: true });
    await fs.writeFile(path.join(occupied, "existing.txt"), "keep", "utf-8");

    await expect(
      extractFramework({
        projectName: "good-cli",
        outDir: occupied,
        description: "desc",
        author: "Dev",
        url: "",
        copyrightYear: "2027",
        force: false,
      }),
    ).rejects.toThrow(/not empty/);
  });
});
