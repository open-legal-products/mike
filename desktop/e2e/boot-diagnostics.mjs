// Never print lines from the service logs. The test profile contains
// credentials and its output is visible in public CI.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export function watchStartup(app, userData) {
  app.on("console", (message) => {
    if (message.text().includes("local stack failed")) {
      reportStartup(userData, message.text());
      reportStartup(userData);
    }
  });
  return app;
}

export function reportStartup(userData, failure = "") {
  const logs = path.join(userData, "local", "logs");
  const checks = [
    /runs the backend on Electron/i, /initdb failed/i, /CreateProcess/i, /specified path/i, /shared memory/i, /file name.*syntax/i,
    /was unexpected at this time/i, /timed out/i, /does not exist/i, /Invalid argument/i,
    /cannot open/i, /could not open/i, /invalid byte sequence/i, /could not execute/i,
    /permission denied/i, /access is denied/i, /cannot find module/i, /cannot find package/i,
    /invalid url/i, /unexpected token/i, /syntaxerror/i, /typeerror/i, /referenceerror/i,
    /migration failed/i, /unsupported/i, /could not connect/i, /password authentication failed/i,
    /connection refused/i, /no such file/i, /not found/i, /address already in use/i,
    /ready to accept connections/i, /fatal/i, /panic/i, /exception/i,
    /frame.*disposed/i, /ERR_ABORTED/, /ERR_FAILED/, /EBUSY/, /ENOENT/, /EACCES/, /EPERM/, /EADDRINUSE/, /ECONNREFUSED/, /ERR_MODULE_NOT_FOUND/,
  ];
  const categories = (message) => checks.filter((test) => test.test(message)).map((test) => test.source);
  if (failure) {
    console.error("Startup failure", categories(failure));
    const exit = /\b(postgres|gotrue|postgrest|frontend|backend) exited with code (-?\d+)\b/.exec(failure);
    if (exit) console.error("Service exit", exit[1], Number(exit[2]));
    return;
  }
  for (const service of ["postgres", "gotrue", "postgrest", "backend", "frontend"]) {
    const file = path.join(logs, service + ".log");
    if (!existsSync(file)) break;
    const contents = readFileSync(file, "utf8");
    console.error("Started", service, categories(contents));
  }
}
