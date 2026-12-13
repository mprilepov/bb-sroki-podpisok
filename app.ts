import { definePluginApp } from "@get-bb/plugin-sdk/app";

// Our plan label carries one fact per line ("\n"). The usage panel renders it
// as a one-line chip in a fixed-height row, so mark those chips and let them
// drop under the email and wrap.
const MARK = "data-sroki-podpisok";
const CSS = `
[${MARK}-row]{height:auto!important;flex-wrap:wrap!important;row-gap:4px;padding-bottom:2px}
[${MARK}]{white-space:pre-line!important;line-height:1.35!important;flex-basis:100%;width:fit-content;max-width:100%;padding:3px 6px!important}
[data-sroki-glavnaya]{flex-shrink:0;font-size:11px;line-height:1;border-radius:4px;padding:3px 6px;white-space:nowrap}
[data-sroki-glavnaya="da"]{background:rgba(217,119,87,.18);color:rgb(190,95,60);font-weight:600}
[data-sroki-glavnaya="net"]{opacity:.55;border:1px solid currentColor;background:transparent;cursor:pointer}
[data-sroki-glavnaya="net"]:hover{opacity:1}
[data-sroki-glavnaya="zhdu"]{opacity:.55;border:1px solid currentColor;background:transparent}
[data-sroki-hide]{display:none!important}
`;

const SOURCE_LABEL = "Account Pooler · подписки";

function markChips(root: ParentNode) {
  root.querySelectorAll("span").forEach((span) => {
    const text = span.textContent ?? "";
    if (span.hasAttribute(MARK) || !text.includes("\n")) return;
    if (!/оплачено до|срок уточняется|сбросов:|оплата не прошла|подписка отменена/.test(text)) return;
    span.setAttribute(MARK, "");
    span.parentElement?.setAttribute(MARK + "-row", "");
  });
}

// В выборе источника три пункта (машина, Account Pooler и
// наш «· подписки») — показываем один, наш: он полнее, остальное дубль.
function hideOtherSources(root: ParentNode) {
  root.querySelectorAll<HTMLElement>('[role="menu"]').forEach((menu) => {
    const items = [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
    const ours = items.find((i) => (i.textContent ?? "").trim() === SOURCE_LABEL);
    if (!ours) return;
    for (const item of items) {
      if (item !== ours && !item.hasAttribute("data-sroki-hide")) item.setAttribute("data-sroki-hide", "");
    }
  });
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
    id: "show-paid-periods",
    mount() {
      // Всегда держим выбранным наш источник: два других пункта скрыты.
      localStorage.setItem("bb.bb--provider-usage.selected-machine.v1", "source:sroki-podpisok");
      localStorage.setItem("bb.sroki-podpisok.source-selected.v1", "1");
    },
  });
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
        if (!accounts) return;
        const sections = [...document.querySelectorAll<HTMLElement>("section[aria-label]")].filter(
          (s) => s.querySelector(":scope > div > h3") !== null,
        );
        if (sections.length === 0) return;
        const titles = sections.map((s) => s.querySelector("h3")?.getAttribute("title") ?? "");
        sections.forEach((section, index) => {
          const h3 = section.querySelector<HTMLElement>(":scope > div > h3");
          if (!h3 || h3.parentElement?.querySelector("[data-sroki-glavnaya]")) return;
          const account = accountFor(section, titles[index], titles);
          if (!account) return;
          const siblings = accounts!.filter((a) => a.provider === account.provider);
          if (siblings.length < 2) return;
          const tag = document.createElement(account.glavnaya ? "span" : "button");
          tag.setAttribute("data-sroki-glavnaya", account.glavnaya ? "da" : "net");
          tag.textContent = account.glavnaya ? "★ главная" : "сделать главной";
          if (!account.glavnaya) {
            (tag as HTMLButtonElement).type = "button";
            tag.title = "Ставит эту подписку первой: новые запросы пойдут через неё";
            tag.addEventListener("click", (event) => {
              event.preventDefault();
              event.stopPropagation();
              if (busy) return;
              busy = true;
              tag.setAttribute("data-sroki-glavnaya", "zhdu");
              tag.textContent = "переключаю…";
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

      const tick = () => {
        markChips(document);
        hideOtherSources(document);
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
        document.querySelectorAll("[data-sroki-glavnaya]").forEach((n) => n.remove());
        document.querySelectorAll("[data-sroki-hide]").forEach((n) => n.removeAttribute("data-sroki-hide"));
      };
    },
  });
});
