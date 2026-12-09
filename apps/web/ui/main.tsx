import { StrictMode, useEffect, useState } from "react";
import { useApi } from "./hooks.tsx";
import { createRoot } from "react-dom/client";
import { Dashboard } from "./pages/Dashboard.tsx";
import { DraftPage } from "./pages/Draft.tsx";
import { Library } from "./pages/Library.tsx";
import { NewDraft } from "./pages/NewDraft.tsx";
import "./style.css";

// hash routes: #/ #/library #/new #/drafts/<id>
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
  const draft = route.match(/^\/drafts\/([\w-]+)/);
  const page = draft ? <DraftPage id={draft[1]} key={draft[1]} /> : route === "/library" ? <Library /> : route === "/new" ? <NewDraft /> : <Dashboard />;
  const tab = (path: string, label: string) => (
    <a href={`#${path}`} className={route === path ? "active" : ""}>
      {label}
    </a>
  );
  return (
    <>
      <header>
        <strong>Blog Writer</strong>
        <nav>
          {tab("/", "ダッシュボード")}
          {tab("/library", "記事ライブラリ")}
          {tab("/new", "新しい下書き")}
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
