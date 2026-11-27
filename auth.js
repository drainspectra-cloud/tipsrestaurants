(() => {
  const $ = (id) => document.getElementById(id);
  const MONTH_FMT = new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric" });
  const MEDALS = ["1er", "2e", "3e"];

  async function api(url, options) {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Une erreur est survenue.");
    return data;
  }
  const post = (url, body) =>
    api(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const initials = (name) => String(name).split(" ").filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
  const currentMonth = () => $("month-filter")?.value || new Date().toISOString().slice(0, 7);
  const monthLabel = (month) => {
    const [y, m] = month.split("-").map(Number);
    return MONTH_FMT.format(new Date(y, m - 1, 1));
  };

  /* ---------- Bandeau du meilleur pourboire ---------- */
  async function renderStar() {
    const body = $("star-body");
    try {
      const data = await api(`/api/top-earner?month=${encodeURIComponent(currentMonth())}`);
      $("star-month").textContent = monthLabel(data.month);
      body.innerHTML = "";
      if (!data.ranking.length) {
        body.append(el("p", "star-empty", "Aucun pourboire ce mois-ci. Le premier encaissement ouvre le classement."));
        return;
      }
      data.ranking.forEach((group) => {
        const [winner, ...others] = group.top;
        const block = el("article", "star-block");
        const badge = el("div", "star-badge", initials(winner.servantName));
        badge.setAttribute("aria-hidden", "true");
        const info = el("div", "star-info");
        info.append(
          el("p", "star-name", winner.servantName),
          el("p", "star-amount", formatMoney(winner.total, group.currency)),
          el("p", "star-meta", `${winner.count} addition${winner.count > 1 ? "s" : ""} encaissée${winner.count > 1 ? "s" : ""} (${group.currency})`)
        );
        block.append(badge, info);
        if (others.length) {
          const list = el("ol", "star-runners");
          others.forEach((r, i) => {
            const li = el("li");
            li.append(el("span", "runner-rank", MEDALS[i + 1]), el("span", "runner-name", r.servantName), el("span", "runner-total", formatMoney(r.total, group.currency)));
            list.appendChild(li);
          });
          block.appendChild(list);
        }
        body.appendChild(block);
      });
    } catch {
      body.innerHTML = "";
    }
  }

  /* ---------- État de connexion ---------- */
  async function refreshSession() {
    let me = { servant: null };
    let setupNeeded = false;
    try {
      me = await api(`/api/me?month=${encodeURIComponent(currentMonth())}`);
      if (!me.servant) setupNeeded = (await api("/api/setup-status")).setupNeeded;
    } catch {
      /* serveur injoignable */
    }
    const logged = Boolean(me.servant);
    window.currentServant = me.servant || null;
    document.body.classList.toggle("locked", !logged);
    $("login-form").hidden = logged || setupNeeded;
    $("setup-form").hidden = logged || !setupNeeded;
    $("auth-session").hidden = !logged;

    if (logged) {
      $("session-name").textContent = me.servant.name;
      $("admin-panel").hidden = !me.servant.isAdmin;
      const parts = me.totals.map((t) => `${formatMoney(t.total, t.currency)} (${t.count})`);
      $("session-totals").textContent = parts.length
        ? `Vos pourboires en ${monthLabel(me.month)} : ${parts.join(" • ")}`
        : `Aucun pourboire reçu en ${monthLabel(me.month)} pour l'instant.`;
      window.tipApp?.lockServant(me.servant.name);
    } else {
      window.tipApp?.unlockServant();
    }
    return logged;
  }

  async function afterAuth() {
    await refreshSession();
    await window.tipApp?.refresh();
  }

  function bindForm(formId, msgId, handler) {
    $(formId).addEventListener("submit", async (event) => {
      event.preventDefault();
      $(msgId).textContent = "";
      try {
        await handler();
      } catch (err) {
        $(msgId).textContent = err.message;
      }
    });
  }

  function init() {
    if (window.location.protocol === "file:") {
      $("login-msg").textContent = "Lancez node server.js puis ouvrez http://localhost:3000.";
      return;
    }

    bindForm("login-form", "login-msg", async () => {
      const username = $("login-username").value.trim();
      const password = $("login-password").value;
      if (!username || !password) throw new Error("Saisissez votre identifiant et votre mot de passe.");
      await post("/api/login", { username, password });
      $("login-password").value = "";
      await afterAuth();
    });

    bindForm("setup-form", "setup-msg", async () => {
      const password = $("setup-password").value;
      if (password !== $("setup-confirm").value) throw new Error("Les deux mots de passe sont différents.");
      await post("/api/setup", {
        name: $("setup-name").value.trim(),
        username: $("setup-username").value.trim(),
        password,
      });
      $("setup-password").value = "";
      $("setup-confirm").value = "";
      await afterAuth();
    });

    bindForm("account-form", "account-msg", async () => {
      const created = await post("/api/accounts", {
        name: $("account-name").value.trim(),
        username: $("account-username").value.trim(),
        password: $("account-password").value,
      });
      $("account-name").value = "";
      $("account-username").value = "";
      $("account-password").value = "";
      $("account-msg").textContent = `Compte créé pour ${created.name}.`;
      await window.tipApp?.refresh();
    });

    $("logout-btn").addEventListener("click", async () => {
      try {
        await post("/api/logout", {});
      } catch {
        /* session déjà expirée */
      }
      await refreshSession();
    });

    document.addEventListener("tips:refreshed", () => {
      if (window.currentServant) {
        renderStar();
        refreshSession();
      }
    });

    refreshSession().then((logged) => {
      if (logged) {
        renderStar();
        window.tipApp?.refresh();
      }
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
