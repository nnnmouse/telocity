import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { main } from "../../src/main.ts";
import {
  initTest,
  setupTestEnvironment,
  teardownTestEnvironment,
  withCapturedConsole,
} from "../testutils.ts";

type TestEnvironment = Awaited<ReturnType<typeof setupTestEnvironment>>;

/**
 * Alias smoke tests plus `sp`/`st`/`mg`/`cm` paths. `help` must not match
 * `/\bsk\b/` because hidden commands are omitted. Markers inside strings,
 * regex literals, and docstrings survive `st -C`; fixtures need repo-root cwd.
 */
describe("Commands", () => {
  let testEnv: TestEnvironment;

  beforeAll(async () => {
    await initTest();
    testEnv = await setupTestEnvironment();
  });

  afterAll(async () => {
    await teardownTestEnvironment(testEnv);
  });

  describe("Sanity checks", () => {
    test("HelpCommand shows generic help", async () => {
      process.env["LC_ALL"] = "en_US.UTF-8";
      process.env["LANG"] = "en_US.UTF-8";
      const output = await withCapturedConsole(async () => {
        await main(["help"], false);
      });
      expect(output).toMatch(/A tool for batch processing text with LLMs/);
      expect(output).toContain("scripts");
      expect(output).toContain("batch");
    });

    test("SkillCommand outputs concise agent instructions for telocity", async () => {
      const output = await withCapturedConsole(async () => {
        await main(["scripts", "skill"], false);
      });
      expect(output).toContain("# telocity — Agent Usage Guide");
      expect(output).toContain("telocity batch translate");
      expect(output).toContain("telocity batch run");
      expect(output).toContain("telocity swe");
      expect(output).toContain("TARGET_EXISTS");
    });

    test("scripts, batch, and txt roots print overview help and reject unknown subcommands", async () => {
      for (const root of ["scripts", "batch", "txt", "json"]) {
        let code = -1;
        const out = await withCapturedConsole(async () => {
          code = await main([root], false);
        });
        expect(code, root).toBe(0);
        expect(out, root).toContain(`Usage: telocity ${root} <subcommand>`);

        let badCode = -1;
        const badOut = await withCapturedConsole(async () => {
          badCode = await main([root, "no-such-sub"], false);
        });
        expect(badCode, root).toBe(1);
        expect(badOut, root).toContain(`Unknown ${root} subcommand`);
      }
    });
  });

  describe("SplitCommand", () => {
    test("should split a file into multiple parts", async () => {
      const splitOutDir = path.join(testEnv.outDir, "split");

      await withCapturedConsole(async () => {
        await main(
          [
            "txt",
            "split",
            "-s",
            "0.01",
            "./tests/data/source.txt",
            splitOutDir,
          ],
          false,
        );
      });

      const [expected1, actual1, expected2, actual2] = await Promise.all([
        fs.readFile("./tests/data/split/source_part1.txt", "utf-8"),
        fs.readFile(path.join(splitOutDir, "source_part1.txt"), "utf-8"),
        fs.readFile("./tests/data/split/source_part2.txt", "utf-8"),
        fs.readFile(path.join(splitOutDir, "source_part2.txt"), "utf-8"),
      ]);
      expect(actual1).toBe(expected1);
      expect(actual2).toBe(expected2);
    });
  });

  describe("StripCommand", () => {
    test("should strip empty lines from a file", async () => {
      const strippedFile = path.join(testEnv.outDir, "stripped.txt");
      await withCapturedConsole(async () => {
        await main(
          [
            "txt",
            "strip",
            "--compress",
            "./tests/data/toStrip.txt",
            strippedFile,
          ],
          false,
        );
      });
      const content = await fs.readFile(strippedFile, "utf-8");
      expect(content).toBe("Line one\nLine two\nLine three");
    });

    test("should strip code comments auto-detected from file extension", async () => {
      const srcFile = path.join(testEnv.outDir, "sample.py");
      const outFile = path.join(testEnv.outDir, "sample.out.py");
      await fs.writeFile(
        srcFile,
        [
          "#!/usr/bin/env python3",
          "# comment to remove",
          "def hi():",
          '    """docstring # kept"""',
          '    return "http://example.com#keep"  # trailing',
          "",
        ].join("\n"),
        "utf-8",
      );

      await withCapturedConsole(async () => {
        await main(["txt", "strip", "-C", srcFile, outFile], false);
      });

      const content = await fs.readFile(outFile, "utf-8");
      expect(content).toBe(
        [
          "#!/usr/bin/env python3",
          "def hi():",
          '    """docstring # kept"""',
          '    return "http://example.com#keep"',
          "",
        ].join("\n"),
      );
    });

    test("should strip code comments using explicit --lang override", async () => {
      const srcFile = path.join(testEnv.outDir, "snippet.txt");
      const outFile = path.join(testEnv.outDir, "snippet.out.txt");
      await fs.writeFile(
        srcFile,
        '/* /* nested */ */\nlet s = r#"// keep"#; // drop\n',
        "utf-8",
      );

      await withCapturedConsole(async () => {
        await main(
          [
            "txt",
            "strip",
            "--stripcomments",
            "--lang",
            "rust",
            srcFile,
            outFile,
          ],
          false,
        );
      });

      const content = await fs.readFile(outFile, "utf-8");
      expect(content).toBe('let s = r#"// keep"#;\n');
    });

    test("should leave unrecognized files untouched when --stripcomments has no --lang", async () => {
      const srcFile = path.join(testEnv.outDir, "plain.txt");
      const outFile = path.join(testEnv.outDir, "plain.out.txt");
      const original = "# Heading\nSee https://example.com // keep\n";
      await fs.writeFile(srcFile, original, "utf-8");

      await withCapturedConsole(async () => {
        await main(["txt", "strip", "-C", srcFile, outFile], false);
      });

      const content = await fs.readFile(outFile, "utf-8");
      expect(content).toBe(original);
    });

    test("should reject unknown --lang values cleanly", async () => {
      const srcFile = path.join(testEnv.outDir, "badlang.txt");
      const outFile = path.join(testEnv.outDir, "badlang.out.txt");
      await fs.writeFile(srcFile, "hello\n", "utf-8");

      let exitCode = -1;
      const output = await withCapturedConsole(async () => {
        exitCode = await main(
          ["txt", "strip", "-C", "-l", "notalang", srcFile, outFile],
          false,
        );
      });
      expect(output).toMatch(/Unsupported language for comment stripping/);
      expect(exitCode).toBe(1);
      await expect(fs.stat(outFile)).rejects.toThrow();
    });
  });

  describe("MergeCommand", () => {
    test("should merge files correctly", async () => {
      const mergedDir = path.join(testEnv.outDir, "merged");
      await fs.mkdir(mergedDir, { recursive: true });

      await withCapturedConsole(async () => {
        await main(
          ["txt", "merge", "-e", "txt", "./tests/data/split", mergedDir],
          false,
        );
      });

      const [expected, actual] = await Promise.all([
        fs.readFile("./tests/data/merged.txt", "utf-8"),
        fs.readFile(path.join(mergedDir, "txt_merged.txt"), "utf-8"),
      ]);
      expect(actual).toBe(expected);
    });

    test("should strip comments when merging source files with --stripcomments (-C)", async () => {
      const codeSrcDir = path.join(testEnv.outDir, "code_src");
      const codeOutDir = path.join(testEnv.outDir, "code_out");
      await fs.mkdir(codeSrcDir, { recursive: true });
      await fs.mkdir(codeOutDir, { recursive: true });

      await fs.writeFile(
        path.join(codeSrcDir, "a.ts"),
        '// file a\nexport const url = "https://example.com"; // url\n',
        "utf-8",
      );
      await fs.writeFile(
        path.join(codeSrcDir, "b.ts"),
        "/* block */\nexport const re = /a\\/\\/b/;\n",
        "utf-8",
      );

      await withCapturedConsole(async () => {
        await main(
          ["txt", "merge", "-e", "ts", "-C", codeSrcDir, codeOutDir],
          false,
        );
      });

      const merged = await fs.readFile(
        path.join(codeOutDir, "ts_merged.txt"),
        "utf-8",
      );
      expect(merged).toBe(
        [
          "--- File: a.ts ---",
          'export const url = "https://example.com";',
          "--- File: b.ts ---",
          "export const re = /a\\/\\/b/;",
          "",
        ].join("\n"),
      );
    });

    test("should safely leave unrecognized extensions untouched with mg -C", async () => {
      const txtSrcDir = path.join(testEnv.outDir, "txt_src");
      const txtOutDir = path.join(testEnv.outDir, "txt_out");
      await fs.mkdir(txtSrcDir, { recursive: true });
      await fs.mkdir(txtOutDir, { recursive: true });

      await fs.writeFile(
        path.join(txtSrcDir, "note.txt"),
        "# keep\n// keep\n; keep\n",
        "utf-8",
      );

      await withCapturedConsole(async () => {
        await main(
          [
            "txt",
            "merge",
            "-e",
            "txt",
            "--stripcomments",
            txtSrcDir,
            txtOutDir,
          ],
          false,
        );
      });

      const merged = await fs.readFile(
        path.join(txtOutDir, "txt_merged.txt"),
        "utf-8",
      );
      expect(merged).toBe("--- File: note.txt ---\n# keep\n// keep\n; keep\n");
    });
  });

  describe("CompareCommand", () => {
    test("should compare plain text against output JSONL while stripping markdown and whitespace", async () => {
      const srcTxt = path.join(testEnv.outDir, "cm_src.txt");
      const transJsonl = path.join(testEnv.outDir, "cm_trans.jsonl");
      const outTxt = path.join(testEnv.outDir, "cm_out.txt");

      await fs.writeFile(
        srcTxt,
        "  # **第一章**  \n\n  静かな朝だった。  \n",
        "utf-8",
      );
      await fs.writeFile(
        transJsonl,
        [
          JSON.stringify({
            custom_id: "c1",
            response: {
              body: {
                choices: [
                  {
                    message: {
                      content: "# **Chapter 1**\n\nIt was a *quiet* morning.",
                    },
                  },
                ],
              },
            },
          }),
        ].join("\n"),
        "utf-8",
      );

      let exitCode = -1;
      await withCapturedConsole(async () => {
        exitCode = await main(
          ["txt", "compare", srcTxt, transJsonl, outTxt, "-w", "20:30"],
          false,
        );
      });

      expect(exitCode).toBe(0);
      const output = await fs.readFile(outTxt, "utf-8");
      expect(output).not.toContain("**");
      expect(output).not.toContain("{");
      expect(output).toContain("第一章");
      expect(output).toContain("Chapter 1");
      expect(output).toContain("静かな朝だった。");
      expect(output).toContain("It was a quiet morning.");
      expect(output).toContain(" │ ");
    });

    test("should support --align for mismatched line counts and --interleaved layout", async () => {
      const srcTxt = path.join(testEnv.outDir, "cm_align_src.txt");
      const transTxt = path.join(testEnv.outDir, "cm_align_trans.txt");
      const outAligned = path.join(testEnv.outDir, "cm_aligned.txt");
      const outInterleaved = path.join(testEnv.outDir, "cm_interleaved.txt");

      await fs.writeFile(
        srcTxt,
        [
          "The morning sun rose slowly over the misty hills.",
          "She opened the wooden door.",
          "A cold breeze rushed inside.",
          "The village remained completely silent until noon.",
        ].join("\n"),
        "utf-8",
      );
      await fs.writeFile(
        transTxt,
        [
          "Le soleil matinal s'est levé lentement sur les collines brumeuses.",
          "Elle ouvrit la porte en bois et une brise froide s'engouffra à l'intérieur.",
          "Le village resta complètement silencieux jusqu'à midi.",
        ].join("\n"),
        "utf-8",
      );

      // Strict mode without -a or -f rejects mismatch
      const mismatchOut = await withCapturedConsole(async () => {
        await main(["txt", "compare", srcTxt, transTxt, outAligned], false);
      });
      expect(mismatchOut).toMatch(/different number of non-blank lines/i);
      await expect(fs.stat(outAligned)).rejects.toThrow();

      // With --align and --numbers
      let alignCode = -1;
      await withCapturedConsole(async () => {
        alignCode = await main(
          [
            "txt",
            "compare",
            srcTxt,
            transTxt,
            outAligned,
            "-a",
            "-n",
            "-w",
            "30:40",
          ],
          false,
        );
      });
      expect(alignCode).toBe(0);
      const alignedText = await fs.readFile(outAligned, "utf-8");
      expect(alignedText).toContain("2-3:2 │");
      expect(alignedText).toContain("4:3 │");

      // With --interleaved and --align
      let interCode = -1;
      await withCapturedConsole(async () => {
        interCode = await main(
          [
            "txt",
            "compare",
            srcTxt,
            transTxt,
            outInterleaved,
            "-a",
            "-i",
            "-n",
          ],
          false,
        );
      });
      expect(interCode).toBe(0);
      const interleavedText = await fs.readFile(outInterleaved, "utf-8");
      expect(interleavedText).toContain("[1]");
      expect(interleavedText).toContain("[2-3:2]");
      expect(interleavedText).toContain("[4:3]");
    });

    test("should reject invalid width specs cleanly", async () => {
      const srcTxt = path.join(testEnv.outDir, "cm_badw_1.txt");
      const dstTxt = path.join(testEnv.outDir, "cm_badw_2.txt");
      const outTxt = path.join(testEnv.outDir, "cm_badw_out.txt");
      await fs.writeFile(srcTxt, "line 1\n", "utf-8");
      await fs.writeFile(dstTxt, "line 1\n", "utf-8");

      let exitCode = -1;
      const output = await withCapturedConsole(async () => {
        exitCode = await main(
          ["txt", "compare", srcTxt, dstTxt, outTxt, "-w", "40:0"],
          false,
        );
      });
      expect(exitCode).toBe(1);
      expect(output).toMatch(/Invalid column width/);
    });
  });
});
