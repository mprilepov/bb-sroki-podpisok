import { definePluginApp } from "@get-bb/plugin-sdk/app";

// Keep React's sections in place so their quota buttons stay interactive.
const MARK = "data-sroki-podpisok";
const CSS = `
[data-sroki-grid]{row-gap:9px!important}
[data-sroki-grid]>div.grid-cols-subgrid{display:contents}
[data-sroki-grid] section{border-top:1px solid var(--sidebar-border,currentColor);padding-top:7px;row-gap:0}
[data-sroki-grid] section>button .bg-primary{background:#528479}
[data-sroki-grid] section>button .h-1{height:5px}
[data-sroki-heading]{font-size:0!important;margin:0!important}
[data-sroki-heading]::after{content:"Подписки";font-size:13px;font-weight:600;line-height:2;color:var(--sidebar-foreground)}
[${MARK}-row]{height:auto!important;flex-wrap:wrap!important;row-gap:1px;padding-bottom:3px}
[${MARK}]{display:none}
[data-sroki-info]{flex:0 0 100%;font-size:11px;line-height:1.45;color:var(--subtle-foreground);white-space:pre-line;overflow-wrap:anywhere;min-width:0}
[data-sroki-soon]{color:light-dark(#995a00,#ffc674)}
[data-sroki-glavnaya]{flex-shrink:0;font-size:11px;line-height:1;color:light-dark(#ae502b,#efa37d);font-weight:600;white-space:nowrap}
button[data-sroki-glavnaya]{background:transparent;cursor:pointer;font-size:18px;width:24px;height:21px}
button[data-sroki-glavnaya]:hover{background:rgba(217,119,87,.14);border-radius:6px}
[data-sroki-glavnaya="zhdu"]{opacity:.55}
[data-sroki-toggle]{grid-column:1/-1;order:1;text-align:left;padding:9px 0 4px;border-top:1px solid var(--sidebar-border);font-size:12px;font-weight:500;cursor:pointer}
[data-sroki-toggle]::before{content:"▸";display:inline-block;width:15px}
[data-sroki-toggle][aria-expanded=true]::before{content:"▾"}
[data-sroki-grid] [data-sroki-cancelled]{order:2}
[data-sroki-grid]:has(>[data-sroki-toggle][aria-expanded=false]) [data-sroki-cancelled]{display:none!important}
`;

const SOURCE_LABEL = "Account Pooler · подписки";

function markChips(root: ParentNode) {
  for (const grid of root.querySelectorAll<HTMLElement>('[role="tabpanel"] > div.grid:has(section.grid-cols-subgrid > div > h3[title])')) {
    const sections = grid.querySelectorAll<HTMLElement>("section[aria-label]");
    let count = 0;
    let marked = false;
    for (const section of sections) {
      const row = section.querySelector<HTMLElement>(":scope > div:has(>h3[title])");
      if (!row) continue;
      const chip = row.querySelector<HTMLElement>(":scope > h3 ~ span:not([data-sroki-glavnaya]):not([data-sroki-info])");
      const text = chip?.textContent ?? "";
      const cancelled = text.includes("подписка отменена");
      section.toggleAttribute("data-sroki-cancelled", cancelled);
      if (cancelled) count++;
      let info = row.querySelector<HTMLElement>("[data-sroki-info]");
      const valid = /оплачено до|срок уточняется|сбросов:|оплата не прошла|подписка отменена|статус подписки/.test(text);
      row.toggleAttribute(MARK+"-row", valid);
      chip?.toggleAttribute(MARK, valid);
      if (!valid) {
        info?.remove();
        continue;
      }
      marked = true;
      if (info?.title === text) continue;
      if (!info) {
        info = document.createElement("span");
        info.setAttribute("data-sroki-info", "");
        row.append(info);
      }
      info.title = text;
      const parts = text.split("\n");
      const plan = parts[1] && !/^(Сбросов:|Данные о сбросах)/i.test(parts[1]) ? parts.shift() : "";
      const status = parts.shift() ?? "";
      const date = document.createElement("span");
      date.toggleAttribute("data-sroki-soon", status.startsWith("🟡"));
      date.textContent = status.replace(/^🟡 |^⛔ (?=подписка отменена)/, "");
      info.replaceChildren(plan ? plan+" · " : "", date, ...parts.map(part=>"\n"+part));
    }
    grid.toggleAttribute("data-sroki-grid", marked);
    const heading = grid.parentElement?.querySelector(":scope > p");
    if (heading?.textContent?.trim() === "Quota used") heading.toggleAttribute("data-sroki-heading",marked);
    let toggle = grid.querySelector<HTMLButtonElement>(":scope > [data-sroki-toggle]");
    if (!count) {
      toggle?.remove();
      continue;
    }
    if (!toggle) {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("data-sroki-toggle", "");
      button.setAttribute("aria-expanded", "false");
      button.onclick = () => button.setAttribute("aria-expanded", String(button.getAttribute("aria-expanded") !== "true"));
      grid.append(button);
      toggle = button;
    }
    const label = "Отменённые · "+count;
    if (toggle.textContent !== label) toggle.textContent = label;
  }
}

// The buttons belong to this plugin's own source only. bb's machine view and
// the stock Account Pooler view stay in the source menu untouched; the user
// picks the source, the plugin never switches it.
function ourSourceSelected() {
  const trigger = [...document.querySelectorAll<HTMLElement>("button[aria-label]")].find((b) =>
    (b.getAttribute("aria-label") ?? "").startsWith("Usage machine:"),
  );
  return (trigger?.getAttribute("aria-label") ?? "").endsWith(SOURCE_LABEL);
}

type Account = {
  id: string;
  provider: "claude" | "codex";
  email: string | null;
  label: string | null;
  enabled: boolean;
  glavnaya: boolean;
};

async function rpc(method: string, input: object): Promise<Account[]> {
  const response = await fetch("/api/v1/plugins/sroki-podpisok/rpc/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) throw new Error(body?.error?.message ?? "HTTP " + response.status);
  return body.result.accounts as Account[];
}

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "multiline-plan-label",
    mount({ signal }) {
      const style = document.createElement("style");
      style.textContent = CSS;
      document.head.appendChild(style);

      let accounts: Account[] | null = null;
      let loadedAt = 0;
      let loading = false;
      let busy = false;

      const load = () => {
        if (loading || signal.aborted) return;
        loading = true;
        rpc("glavnaya.spisok", {})
          .then((list) => {
            accounts = list;
            loadedAt = Date.now();
            document.querySelectorAll("[data-sroki-glavnaya]").forEach((n) => n.remove());
            decorate();
          })
          .catch(() => {})
          .finally(() => {
            loading = false;
          });
      };

      // Какой аккаунт показывает этот блок окна использования.
      const accountFor = (section: HTMLElement, title: string, titles: string[]) => {
        if (!accounts) return null;
        const byEmail = accounts.filter(
          (a) => (a.email ?? "").toLowerCase() === title.toLowerCase() || a.label === title,
        );
        if (byEmail.length <= 1) return byEmail[0] ?? null;
        const aria = (section.getAttribute("aria-label") ?? "").toLowerCase();
        if (aria.startsWith("codex")) return byEmail.find((a) => a.provider === "codex") ?? null;
        if (aria.startsWith("claude")) return byEmail.find((a) => a.provider === "claude") ?? null;
        // Вкладка одного провайдера: смотрим, чьи ещё почты рядом.
        const claudeOnly = titles.some((t) => {
          const m = accounts!.filter((a) => (a.email ?? "").toLowerCase() === t.toLowerCase());
          return m.length > 0 && m.every((a) => a.provider === "claude");
        });
        return byEmail.find((a) => a.provider === (claudeOnly ? "claude" : "codex")) ?? null;
      };

      const decorate = () => {
        if (!accounts || signal.aborted) return;
        if (!ourSourceSelected()) {
          document.querySelectorAll("[data-sroki-glavnaya]").forEach((n) => n.remove());
          return;
        }
        const sections = [...document.querySelectorAll<HTMLElement>("section[aria-label]")].filter(
          (s) => s.querySelector(":scope > div > h3") !== null,
        );
        if (sections.length === 0) return;
        const titles = sections.map((s) => s.querySelector("h3")?.getAttribute("title") ?? "");
        sections.forEach((section, index) => {
          const h3 = section.querySelector<HTMLElement>(":scope > div > h3");
          if (!h3 || h3.parentElement?.querySelector("[data-sroki-glavnaya]")) return;
          const account = accountFor(section, titles[index], titles);
          // A switched-off account gets no button: turning accounts on stays
          // in Account Pooler's own settings.
          if (!account || !account.enabled) return;
          const siblings = accounts!.filter((a) => a.provider === account.provider && a.enabled);
          if (siblings.length < 2) return;
          const tag = document.createElement(account.glavnaya ? "span" : "button");
          tag.setAttribute("data-sroki-glavnaya", account.glavnaya ? "da" : "net");
          tag.textContent = account.glavnaya ? "★ Главная" : "☆";
          if (!account.glavnaya) {
            (tag as HTMLButtonElement).type = "button";
            tag.setAttribute("aria-label", "Сделать главной "+titles[index]);
            tag.title = "Сделать главной. Ставит эту подписку первой: новые запросы пойдут через неё";
            tag.addEventListener("click", (event) => {
              event.preventDefault();
              event.stopPropagation();
              if (busy) return;
              busy = true;
              tag.setAttribute("data-sroki-glavnaya", "zhdu");
              tag.textContent = "…";
              rpc("glavnaya.sdelat", { accountId: account.id })
                .then((list) => {
                  accounts = list;
                  loadedAt = Date.now();
                })
                .catch((error) => {
                  window.alert("Не получилось переключить: " + (error?.message ?? error));
                })
                .finally(() => {
                  busy = false;
                  document.querySelectorAll("[data-sroki-glavnaya]").forEach((n) => n.remove());
                  decorate();
                });
            });
          }
          h3.insertAdjacentElement("afterend", tag);
        });
      };

      const clearPanel = () => {
        document.querySelectorAll("[data-sroki-info],[data-sroki-toggle],[data-sroki-glavnaya]").forEach(n => n.remove());
        for (const attr of [MARK, MARK+"-row", "data-sroki-grid", "data-sroki-heading", "data-sroki-cancelled"]) {
          document.querySelectorAll("["+attr+"]").forEach(n => n.removeAttribute(attr));
        }
      };
      const tick = () => {
        if (signal.aborted) return;
        if (!ourSourceSelected()) {
          if (document.querySelector("[data-sroki-grid],[data-sroki-glavnaya]")) clearPanel();
          return;
        }
        markChips(document);
        const panelOpen = document.querySelector("section[aria-label] > div > h3") !== null;
        if (panelOpen && (accounts === null || Date.now() - loadedAt > 30_000)) load();
        decorate();
      };
      tick();
      let queued = false;
      const observer = new MutationObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          tick();
        });
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      return () => {
        observer.disconnect();
        style.remove();
        clearPanel();
      };
    },
  });
});
