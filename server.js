const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { createDatabase } = require("./db");

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const database = createDatabase();

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function cookieFlags(req) {
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `; HttpOnly; SameSite=Strict; Path=/${secure}`;
}

function getCookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 32768) {
        req.destroy();
        reject(new Error("Payload trop volumineux"));
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("JSON invalide"));
      }
    });
    req.on("error", reject);
  });
}

function serveStaticFile(reqPath, res) {
  const cleanPath = reqPath === "/" ? "/index.html" : reqPath;
  const resolved = path.resolve(ROOT_DIR, `.${cleanPath}`);

  if (!resolved.startsWith(ROOT_DIR + path.sep) && resolved !== ROOT_DIR) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Accès refusé");
    return;
  }

  // Bloquer l'accès HTTP direct aux fichiers serveur / base SQLite
  const basename = path.basename(resolved).toLowerCase();
  if (basename.endsWith(".db") || basename.endsWith(".db-wal") || basename.endsWith(".db-shm") || basename === "package.json" || basename === "server.js" || basename === "db.js") {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Accès refusé");
    return;
  }

  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(err.code === "ENOENT" ? 404 : 500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(err.code === "ENOENT" ? "Fichier introuvable" : "Erreur serveur");
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const urlPath = url.pathname;

  try {
    const sessionToken = getCookie(req, "tip_session");
    const currentServant = database.getSession(sessionToken);

    const sendSession = (result) => {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": `tip_session=${result.token}${cookieFlags(req)}; Max-Age=${result.maxAgeSeconds}`,
      });
      res.end(JSON.stringify({ servant: result.servant }));
    };

    if (urlPath === "/api/setup-status" && req.method === "GET") {
      sendJson(res, 200, { setupNeeded: database.setupNeeded() });
      return;
    }

    if (urlPath === "/api/setup" && req.method === "POST") {
      if (!database.setupNeeded()) {
        sendJson(res, 403, { error: "L'administrateur existe déjà." });
        return;
      }
      const body = await readJsonBody(req);
      database.createAccount({ name: body.name, username: body.username, password: body.password, isAdmin: true });
      sendSession(database.login(body.username, body.password));
      return;
    }

    if (urlPath === "/api/login" && req.method === "POST") {
      const body = await readJsonBody(req);
      sendSession(database.login(body.username, body.password));
      return;
    }

    if (urlPath === "/api/logout" && req.method === "POST") {
      database.logout(sessionToken);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": `tip_session=${cookieFlags(req)}; Max-Age=0`,
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (urlPath === "/api/me" && req.method === "GET") {
      if (!currentServant) {
        sendJson(res, 200, { servant: null });
        return;
      }
      const month = url.searchParams.get("month");
      sendJson(res, 200, { servant: currentServant, ...database.getServantMonth(currentServant.id, month) });
      return;
    }

    if (urlPath.startsWith("/api/") && !currentServant) {
      sendJson(res, 401, { error: "Connexion requise." });
      return;
    }

    if (urlPath === "/api/accounts" && req.method === "POST") {
      if (!currentServant.isAdmin) {
        sendJson(res, 403, { error: "Réservé à l'administrateur." });
        return;
      }
      const body = await readJsonBody(req);
      sendJson(res, 201, database.createAccount({ name: body.name, username: body.username, password: body.password }));
      return;
    }

    if (urlPath === "/api/top-earner" && req.method === "GET") {
      sendJson(res, 200, database.getTopEarners(url.searchParams.get("month")));
      return;
    }

    if (urlPath === "/api/preferences") {
      if (req.method === "GET") {
        sendJson(res, 200, database.getPreferences());
        return;
      }
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 200, database.savePreferences(body));
        return;
      }
      sendJson(res, 405, { error: "Méthode non autorisée" });
      return;
    }

    if (urlPath === "/api/servants" && req.method === "GET") {
      sendJson(res, 200, database.listServants());
      return;
    }

    if (urlPath === "/api/tips") {
      if (req.method === "GET") {
        const limit = url.searchParams.get("limit");
        sendJson(res, 200, database.listTips(limit));
        return;
      }
      if (req.method === "POST") {
        if (!currentServant) {
          sendJson(res, 401, { error: "Connectez-vous avec votre code PIN pour recevoir un pourboire." });
          return;
        }
        const body = await readJsonBody(req);
        // Le pourboire est toujours attribué au serveur authentifié.
        const created = database.addTipEntry({ ...body, servantName: currentServant.name });
        sendJson(res, 201, created);
        return;
      }
      sendJson(res, 405, { error: "Méthode non autorisée" });
      return;
    }

    if (urlPath.startsWith("/api/tips/") && req.method === "DELETE") {
      if (!currentServant) {
        sendJson(res, 401, { error: "Connexion requise." });
        return;
      }
      const id = Number(urlPath.slice("/api/tips/".length));
      if (!Number.isInteger(id) || id <= 0) {
        sendJson(res, 400, { error: "ID invalide" });
        return;
      }
      const removed = database.deleteTip(id);
      sendJson(res, removed ? 200 : 404, { deleted: removed });
      return;
    }

    if (urlPath === "/api/monthly-summary" && req.method === "GET") {
      const month = url.searchParams.get("month");
      sendJson(res, 200, database.getMonthlySummary(month));
      return;
    }

    serveStaticFile(urlPath, res);
  } catch (err) {
    sendJson(res, 400, { error: err.message || "Requête invalide" });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Calculateur + base SQLite prêt sur http://localhost:${PORT}`);
  });
}

module.exports = { server, database };
