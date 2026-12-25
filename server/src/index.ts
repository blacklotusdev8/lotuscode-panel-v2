import { createApp } from "./app";
import { loadConfig } from "./config";

function main(): void {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`[panel] configuration error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const ctx = createApp(config);
  const server = ctx.app.listen(config.port, config.host, () => {
    const shownHost = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
    console.log(`[panel] OpenCode web panel v${config.version} listening on http://${shownHost}:${config.port}`);
    console.log(`[panel] bridge mode: ${config.bridgeMode}${config.bridgeMode === "mock" ? " (no GitHub API calls are made)" : ` -> ${config.githubOwner}/${config.githubRepo}`}`);
    if (config.publicUrl) console.log(`[panel] public url: ${config.publicUrl}`);
    for (const warning of config.warnings) console.warn(`[panel] warning: ${warning}`);
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.error(`[panel] port ${config.port} is already in use. Set PORT to a free port and try again.`);
    } else {
      console.error(`[panel] server error: ${error.message}`);
    }
    ctx.close();
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[panel] ${signal} received, shutting down`);
    const forceExit = setTimeout(() => {
      console.warn("[panel] forced exit after shutdown timeout");
      process.exit(1);
    }, 5000);
    forceExit.unref();
    ctx.close();
    server.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
    server.closeAllConnections?.();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main();
