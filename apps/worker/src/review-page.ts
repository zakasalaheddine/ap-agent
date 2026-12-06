export const reviewPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AP Agent review</title>
  <style>
    :root { color-scheme: light; --ink: #1c1915; --paper: #f6f1e7; --line: #ddd4c4; --green: #1f6b45; --amber: #8a5a12; --red: #8d2b2b; }
    * { box-sizing: border-box; }
    body { margin: 0; font: 16px/1.45 "Iowan Old Style", Palatino, Georgia, serif; background: var(--paper); color: var(--ink); }
    main { max-width: 880px; margin: 0 auto; padding: 32px 20px 64px; }
    h1 { font-size: 2rem; margin: 0 0 8px; }
    p { margin: 0 0 16px; }
    form, article { background: white; border: 1px solid var(--line); padding: 16px; margin: 0 0 16px; }
    label { display: block; font-size: 0.85rem; margin-bottom: 6px; }
    input { width: 100%; font: inherit; padding: 8px; border: 1px solid var(--line); margin-bottom: 10px; }
    button { font: inherit; padding: 8px 12px; border: 1px solid var(--ink); background: var(--ink); color: white; cursor: pointer; }
    button.secondary { background: white; color: var(--ink); margin-left: 8px; }
    .status { font-variant: small-caps; letter-spacing: 0.04em; }
    .posted { color: var(--green); } .pending_approval, .approved { color: var(--amber); } .exception, .duplicate, .dead_letter, .rejected { color: var(--red); }
    ul { margin: 8px 0 0; padding-left: 18px; }
    .row { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; }
    #message { min-height: 1.4em; }
  </style>
</head>
<body>
  <main>
    <h1>AP Agent</h1>
    <p>Review queue for the local mock path. The token stays in this page and is sent as a bearer token.</p>
    <form id="auth">
      <label for="token">Review token</label>
      <input id="token" type="password" autocomplete="off" />
      <label for="actor">Your name</label>
      <input id="actor" type="text" value="reviewer@example.com" />
      <button type="submit">Load invoices</button>
    </form>
    <p id="message"></p>
    <div id="list"></div>
  </main>
  <script>
    const tokenInput = document.querySelector("#token");
    const actorInput = document.querySelector("#actor");
    const list = document.querySelector("#list");
    const message = document.querySelector("#message");
    document.querySelector("#auth").addEventListener("submit", (event) => {
      event.preventDefault();
      load().catch((error) => { message.textContent = error.message; });
    });
    async function api(path, options) {
      const response = await fetch(path, {
        ...options,
        headers: { authorization: "Bearer " + tokenInput.value, "content-type": "application/json", ...(options && options.headers) },
      });
      if (!response.ok) throw new Error(response.status + " " + (await response.text()));
      return response.status === 204 ? null : response.json();
    }
    function money(cents) {
      if (cents === null || cents === undefined) return "";
      const sign = cents < 0 ? "-" : "";
      const abs = Math.abs(cents);
      return sign + Math.trunc(abs / 100) + "." + String(abs % 100).padStart(2, "0");
    }
    async function load() {
      const body = await api("/api/invoices");
      list.replaceChildren();
      message.textContent = body.invoices.length + " invoice" + (body.invoices.length === 1 ? "" : "s");
      for (const invoice of body.invoices) {
        const card = document.createElement("article");
        const head = document.createElement("div");
        head.className = "row";
        const title = document.createElement("strong");
        title.textContent = (invoice.vendorName || "Unknown vendor") + " · " + (invoice.invoiceNumber || "no number");
        const status = document.createElement("span");
        status.className = "status " + invoice.status;
        status.textContent = invoice.status;
        head.append(title, status);
        const meta = document.createElement("p");
        meta.textContent = [money(invoice.totalCents), invoice.currency, invoice.route].filter(Boolean).join(" · ");
        card.append(head, meta);
        const reasons = document.createElement("ul");
        for (const reason of invoice.reasons || []) {
          const item = document.createElement("li");
          item.textContent = reason.code + (reason.message ? ": " + reason.message : "");
          reasons.append(item);
        }
        if (reasons.childNodes.length) card.append(reasons);
        if (invoice.status === "pending_approval") {
          const approve = document.createElement("button");
          approve.textContent = "Approve";
          approve.addEventListener("click", () => act(invoice.id, "approve"));
          const reject = document.createElement("button");
          reject.className = "secondary";
          reject.textContent = "Reject";
          reject.addEventListener("click", () => act(invoice.id, "reject"));
          card.append(approve, reject);
        }
        list.append(card);
      }
    }
    async function act(id, kind) {
      const body = { actor: actorInput.value };
      if (kind === "reject") body.reason = "Rejected in the review queue";
      await api("/api/invoices/" + id + "/" + kind, { method: "POST", body: JSON.stringify(body) });
      await load();
    }
  </script>
</body>
</html>`;
