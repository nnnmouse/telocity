import dgram from "node:dgram";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

import type { Command } from "../libs/types/index.ts";

import {
  createError,
  errlog,
  fastHash,
  generateHelpText,
  isErrCo,
  log,
  customParseArgs as parseArgs,
  simpleTemplate,
  x,
} from "../libs/core/index.ts";
import { normalizeReadableText, validateFiles } from "../libs/LLM/index.ts";
import {
  preprocessPaginator,
  txtBookPaginator,
} from "../libs/paginatedreader/paginatedreader.ts";

/**
 * Serves the paginated reader over HTTP until the process is interrupted. The
 * optional source is read once, markdown-stripped and normalized, then kept in
 * process memory; `/api/current` hands it to the browser, which keeps all
 * reader state in its own IndexedDB (books, positions, page caches). With no
 * source the page starts in library mode and `/api/current` answers
 * `{active: false}`.
 *
 * The server binds `0.0.0.0` so other devices on the LAN can connect. The
 * advertised LAN address comes from a UDP socket "connected" to a TEST-NET
 * address (no packets are sent) and falls back to `localhost`. If the
 * configured port is taken, three random high ports are tried; any other
 * listen error fails. The command returns once listening, but the open server
 * keeps the process alive.
 */
export default class RdCommand implements Command {
  static get allowPositionals() {
    return true;
  }
  static get positionalCompletion() {
    return "file" as const;
  }
  static get positionalCompletions() {
    return ["file"] as const;
  }
  static get options() {
    return {
      port: { type: "string", short: "p", default: "33636" },
      help: { type: "boolean", short: "h" },
    } as const;
  }

  async execute(argv: string[]): Promise<number> {
    const { a } = x;
    const Cmd = this.constructor as typeof RdCommand;

    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: Cmd.allowPositionals,
      strict: true,
      options: Cmd.options,
    });

    const avgHelp = () => {
      const helpText = generateHelpText(a.s.help.commands.reader, Cmd.options);
      log(helpText);
    };

    if (values.help) {
      avgHelp();
      return 0;
    }

    // Validate before the file read and the UDP probe: a bad `-p` must fail
    // fast instead of reaching `server.listen` as NaN (or silently truncating
    // a decimal), where it surfaces as a raw Node error.
    const portText = String(values.port ?? "").trim();
    const requestedPort = Number(portText);
    if (
      !/^\d+$/.test(portText) ||
      !Number.isInteger(requestedPort) ||
      requestedPort > 65535
    ) {
      throw createError(
        simpleTemplate(a.s.e.c.rd.invalidPort, { Port: portText }),
        { code: "INVALID_PORT" },
      );
    }

    let sourcePath: string | null = null;
    let cleaned = "";
    let hasActiveBook = false;

    if (positionals[1]) {
      sourcePath = path.resolve(positionals[1]);
      await validateFiles(sourcePath);

      const rawText = await readFile(sourcePath, "utf-8");
      cleaned = normalizeReadableText(rawText, {
        stripMarkdown: true,
        trimLines: false,
      });
      hasActiveBook = true;

      log(a.s.m.c.rd.ebookLoaded);
    } else {
      log(a.s.m.c.rd.libraryModeLoaded);
    }

    const localIp = await new Promise<string>((resolve) => {
      const socket = dgram.createSocket("udp4");
      socket.unref();

      const fallbackTimer = setTimeout(() => {
        socket.close();
        resolve("localhost");
      }, 1000);
      fallbackTimer.unref();

      socket.on("error", () => {
        clearTimeout(fallbackTimer);
        socket.close();
        resolve("localhost");
      });

      socket.connect(53, "192.0.2.0", () => {
        clearTimeout(fallbackTimer);
        const ip = socket.address().address;
        socket.close();
        resolve(ip);
      });
    });

    const locale = await a.getLocale();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host}`);

      if (url.pathname === "/") {
        const headers: Record<string, string> = {
          "Content-Type": "text/html; charset=utf-8",
        };

        txtBookPaginator({
          pageData: a.s.m.c.rd,
          lang: locale,
          isCli: true,
          hasActiveBook,
        })
          .then((rawTemplate) => {
            res.writeHead(200, headers);
            const processedHtml = preprocessPaginator(rawTemplate);
            res.end(processedHtml);
          })
          .catch((err) => {
            res.writeHead(500);
            res.end(String(err));
          });

        return;
      }

      if (url.pathname === "/api/current") {
        try {
          if (!hasActiveBook || !sourcePath) {
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(JSON.stringify({ active: false }));
            return;
          }

          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
          });

          res.end(
            JSON.stringify({
              bookId: fastHash(sourcePath),
              title: path.basename(sourcePath),
              content: cleaned,
            }),
          );
        } catch (err) {
          res.writeHead(500);
          res.end(String(err));
        }
        return;
      }

      if (url.pathname === "/favicon.ico") {
        res.writeHead(200, {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "public, max-age=3600",
        });
        res.end(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>path { fill: none; stroke: #1f1f1f; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; } @media (prefers-color-scheme: dark) { path { stroke: #f8f8f2; } }</style><path d="M12 21c-1.12-1.37-2.91-2-5.5-2H2v-14h4.5c2.11 0 3.89.63 5.5 2 1.61-1.37 3.39-2 5.5-2H22v14h-4.5c-2.59 0-4.38.63-5.5 2z"/></svg>`,
        );
        return;
      }

      res.writeHead(404);
      res.end(a.s.m.c.rd.notFound);
    });

    const getRandomSafePort = () =>
      Math.floor(Math.random() * (65535 - 49152 + 1)) + 49152;

    const portsToTry = [
      requestedPort,
      getRandomSafePort(),
      getRandomSafePort(),
      getRandomSafePort(),
    ];
    let currentPortIndex = 0;

    const startServer = (): Promise<void> => {
      return new Promise((resolve, reject) => {
        const attemptListen = () => {
          server.removeAllListeners("listening");
          server.removeAllListeners("error");

          const port = portsToTry[currentPortIndex];

          server.once("error", (err: unknown) => {
            if (isErrCo(err, "EADDRINUSE")) {
              currentPortIndex++;
              if (currentPortIndex < portsToTry.length) {
                log(
                  simpleTemplate(a.s.m.c.rd.portInUse, {
                    Port: String(port),
                    NextPort: String(portsToTry[currentPortIndex]),
                  }),
                );
                attemptListen();
              } else {
                cleanupAndReject(
                  createError(a.s.e.c.rd.noPortAvailable, {
                    code: "NO_PORT_AVAILABLE",
                  }),
                );
              }
            } else {
              cleanupAndReject(err);
            }
          });

          server.once("listening", () => {
            const address = server.address();
            const actualPort =
              typeof address === "object" && address ? address.port : port;

            const queryParam = hasActiveBook ? "?cli=true" : "";
            log(
              simpleTemplate(a.s.m.c.rd.serverRunningAt, {
                url: `http://${localIp}:${actualPort}/${queryParam} or http://localhost:${actualPort}/${queryParam}`,
              }),
            );

            if (sourcePath) {
              log(simpleTemplate(a.s.m.c.rd.readingFile, { sourcePath }));
            }

            log(a.s.m.c.rd.instructions);

            server.removeAllListeners("error");

            server.on("error", (runtimeErr: unknown) => {
              const errMessage =
                runtimeErr instanceof Error
                  ? runtimeErr.message
                  : String(runtimeErr);
              errlog(
                simpleTemplate(a.s.e.c.rd.unkServError, { Unk: errMessage }),
              );
              server.close();
            });

            resolve();
          });

          server.listen(port, "0.0.0.0");
        };

        const cleanupAndReject = (err: unknown) => {
          server.removeAllListeners("listening");
          server.removeAllListeners("error");
          server.close();
          reject(err);
        };

        attemptListen();
      });
    };

    await startServer();

    return 0;
  }
}
