import { StrictMode, useEffect, useState } from "react";
import { useApi } from "./hooks.tsx";
import { createRoot } from "react-dom/client";
import { ArtifactPage, BurdenPage, Dashboard } from "./pages/Dashboard.tsx";
import { DraftPage } from "./pages/Draft.tsx";
import { Library } from "./pages/Library.tsx";
import { NewDraft } from "./pages/NewDraft.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import "./style.css";

// hash routes: #/ #/new #/library #/burden #/artifact #/settings #/drafts/<id>[/<section>]
function useRoute() {
  const [hash, setHash] = useState(location.hash.slice(1) || "/");
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1) || "/");
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return hash;
}

function Account() {
  const me = useApi<{ sub: string; name?: string | null; email: string | null }>("/me");
  if (!me.data || me.data.sub === "local") return null;
  return (
    <form method="post" action="/auth/logout" className="account">
      <span className="muted">{me.data.name || me.data.email || me.data.sub}</span>
      <button>ログアウト</button>
    </form>
  );
}

function App() {
  const route = useRoute();
  const draft = route.match(/^\/drafts\/([\w-]+)(?:\/(\w+))?/);
  const pages: Record<string, () => React.ReactNode> = {
    "/library": () => <Library />,
    "/new": () => <NewDraft />,
    "/burden": () => <BurdenPage />,
    "/artifact": () => <ArtifactPage />,
    "/settings": () => <SettingsPage />,
  };
  const page = draft ? <DraftPage id={draft[1]} section={draft[2]} key={draft[1]} /> : (pages[route] ?? (() => <Dashboard />))();
  useEffect(() => {
    scrollTo(0, 0);
  }, [route]);
  const tab = (path: string, label: string) => (
    <a href={`#${path}`} className={route === path || (path === "/" && !!draft) ? "active" : ""}>
      {label}
    </a>
  );
  return (
    <>
      <header>
        <a href="#/" className="brand">
          <img src="/favicon.svg" alt="" />
          Blog Writer
        </a>
        <nav>
          {tab("/", "下書き")}
          {tab("/new", "新しい下書き")}
          {tab("/library", "記事ライブラリ")}
          {tab("/burden", "校正の記録")}
          {tab("/artifact", "学習成果物")}
          {tab("/settings", "設定")}
        </nav>
        <Account />
      </header>
      <main>{page}</main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
