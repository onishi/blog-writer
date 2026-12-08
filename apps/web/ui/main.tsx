import { StrictMode, useEffect, useState } from "react";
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
