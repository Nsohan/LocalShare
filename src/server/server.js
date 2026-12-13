/**
 * Express server for LocalShare
 */
const express = require("express");
const path = require("path");
const fs = require("fs");
const { createHttpTerminator } = require("http-terminator");

// Setup simple logging for server process
const LOG_FILE =
  process.env.LOG_PATH || path.join(process.cwd(), "localshare-server.log");

function log(level, message, ...args) {
  try {
    const timestamp = new Date().toISOString();
    let logMessage = `[${timestamp}] [SERVER] [${level}] ${message}`;

    if (args.length > 0) {
      args.forEach((arg) => {
        if (typeof arg === "object") {
          try {
            logMessage += " " + JSON.stringify(arg);
          } catch (e) {
            logMessage += " [Object]";
          }
        } else {
          logMessage += " " + arg;
        }
      });
    }

    // Write to log file
    fs.appendFileSync(LOG_FILE, logMessage + "\n");

    // Also log to console
    if (level === "ERROR") console.error(logMessage);
    else if (level === "WARN") console.warn(logMessage);
    else console.log(logMessage);
  } catch (err) {
    console.error("Error writing to log file:", err);
  }
}

// Create log functions
const logger = {
  info: (msg, ...args) => log("INFO", msg, ...args),
  error: (msg, ...args) => log("ERROR", msg, ...args),
  warn: (msg, ...args) => log("WARN", msg, ...args),
  debug: (msg, ...args) => log("DEBUG", msg, ...args),
};

// Process exit handler
process.on("SIGTERM", () => {
  logger.info("SIGTERM received, shutting down server...");
  process.exit(0);
});

process.on("SIGINT", () => {
  logger.info("SIGINT received, shutting down server...");
  process.exit(0);
});

process.on("uncaughtException", (err) => {
  logger.error("Uncaught exception:", err);
  process.exit(1);
});

// Import routes and utils
const routes = require("./routes");
const { setupSharedFiles } = require("./utils");

logger.info("Server starting...");
logger.debug("Command line args:", process.argv);
logger.debug("Current directory:", process.cwd());

// Create Express app
const app = express();

// HTTP terminator for graceful shutdown
let httpTerminator = null;

try {
  // Initialize shared files from command line arguments
  logger.debug("Setting up shared files from args:", process.argv.slice(2));
  global.sharedFiles = setupSharedFiles(process.argv.slice(2));
  global.sharedTexts = [];
  logger.info(`Initialized ${global.sharedFiles.length} shared files`);

  // Receive live shared-text updates from parent Electron process over IPC
  process.on("message", (msg) => {
    if (msg && msg.type === "sync-shared-texts" && Array.isArray(msg.sharedTexts)) {
      global.sharedTexts = msg.sharedTexts;
      logger.info(`Synced ${global.sharedTexts.length} shared text item(s)`);
    }
  });

  if (process.send) {
    try {
      process.send({ type: "server-ready" });
    } catch (ipcErr) {
      logger.warn("Failed to notify parent process:", ipcErr.message);
    }
  }

  // Log middleware
  app.use((req, res, next) => {
    if (!req.path.startsWith("/api") && !req.path.includes(".")) {
      logger.info(`Page visited: ${req.path}`);
    }
    logger.debug(`Request: ${req.method} ${req.path}`);
    next();
  });

  // Basic error handler
  app.use((err, req, res, next) => {
    logger.error("Express error:", err);
    res.status(500).send("Server error");
  });

  // For clipboard/text endpoints, accept raw text regardless of Content-Type (prevents malformed JSON 400 errors)
  app.use(["/api/clipboard", "/api/text"], (req, res, next) => {
    if (!req.headers["content-type"]) {
      req.headers["content-type"] = "text/plain";
    }
    next();
  });
  app.use(["/api/clipboard", "/api/text"], express.text({ type: "*/*", limit: "50mb" }));

  app.use(express.json({ limit: "50mb" }));
  app.use(express.text({ type: ["text/*", "text/plain"], limit: "50mb" }));
  app.use(express.urlencoded({ extended: true, limit: "50mb" }));

  // Set up static file serving - use absolute paths
  const publicDir = path.join(__dirname, "../../public");
  const pagesDir = path.join(__dirname, "../pages");
  const homeDir = path.join(__dirname, "../pages/home");

  if (fs.existsSync(homeDir)) {
    logger.debug("Home directory exists, serving static client files");
    app.use(express.static(homeDir));
  }

  logger.debug("Checking for public directory:", publicDir);
  if (fs.existsSync(publicDir)) {
    logger.debug("Public directory exists, serving static files");
    app.use(express.static(publicDir));
  } else {
    logger.error("Public directory not found:", publicDir);
  }

  logger.debug("Checking for pages directory:", pagesDir);
  if (fs.existsSync(pagesDir)) {
    logger.debug("Pages directory exists, serving static files");
    app.use("/pages", express.static(pagesDir));
  } else {
    logger.error("Pages directory not found:", pagesDir);
  }

  // Use routes
  app.use("/", routes);

  // Add a fallback route that helps debug if files exist
  app.use((req, res) => {
    logger.warn(`404 for ${req.path}`);

    // For HTML requests, send debugging info
    if (req.accepts("html")) {
      let debugInfo = "<h1>LocalShare - Page Not Found</h1>";
      debugInfo += `<p>The path "${req.path}" was not found.</p>`;

      // Debug available directories
      debugInfo += "<h2>Debug Info:</h2>";
      debugInfo += `<p>Public directory (${publicDir}): ${
        fs.existsSync(publicDir) ? "Exists" : "Missing"
      }</p>`;
      debugInfo += `<p>Pages directory (${pagesDir}): ${
        fs.existsSync(pagesDir) ? "Exists" : "Missing"
      }</p>`;

      // For specific known pages, check if they exist
      const importantFiles = [
        {
          name: "Home page HTML",
          path: path.join(pagesDir, "home/index.html"),
        },
        { name: "Home page CSS", path: path.join(pagesDir, "home/style.css") },
        { name: "Home page JS", path: path.join(pagesDir, "home/script.js") },
      ];

      debugInfo += "<h3>Key Files:</h3><ul>";
      importantFiles.forEach((file) => {
        debugInfo += `<li>${file.name} (${file.path}): ${
          fs.existsSync(file.path) ? "Exists" : "Missing"
        }</li>`;
      });
      debugInfo += "</ul>";

      res.status(404).send(debugInfo);
    } else {
      res.status(404).send("Not found");
    }
  });

  // Get port from environment variable passed from main process
  // Fall back to default 5199 if not specified
  const PORT = parseInt(process.env.PORT) || 5199;

  logger.info(`Using configured port: ${PORT}`);

  function startServer(port, attempts = 0) {
    try {
      const server = app.listen(port, () => {
        process.env.PORT = String(port);
        logger.info(`Server running at http://localhost:${port}`);

        if (process.send) {
          try {
            process.send({ type: "server-listening", port });
          } catch (ipcErr) {
            logger.warn("Failed to notify parent of bound port:", ipcErr.message);
          }
        }

        // Save the terminator
        httpTerminator = createHttpTerminator({ server });
      });

      server.on("error", (err) => {
        if ((err.code === "EADDRINUSE" || err.code === "EACCES") && attempts < 20) {
          const nextPort =
            err.code === "EACCES" && attempts >= 3 && port < 5199 ? 5199 : port + 1;
          logger.warn(
            `Port ${port} unavailable (${err.code}), trying port ${nextPort}`
          );
          startServer(nextPort, attempts + 1);
        } else {
          logger.error("Server error:", err);
        }
      });
    } catch (err) {
      logger.error("Error starting server:", err);
    }
  }

  // Start with the configured port
  startServer(PORT);
} catch (err) {
  logger.error("Critical server initialization error:", err);
  process.exit(1);
}
