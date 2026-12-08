import { useState } from "react";
import { ASPECTS, type Pick, picks } from "../api.ts";
import { Err, useApi } from "../hooks.tsx";

interface Item {
  id: string;
  title: string;
  published_at: string | null;
  chars: number;
  cluster: { index: number; name: string } | null;
  score: number | null;
  snippet: string;
}
interface Detail {
  id: string;
  title: string;
  published_at: string | null;
  text: string;
  cluster: { index: number; name: string } | null;
}

export function Library() {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Pick[]>(picks.get());
  const list = useApi<{ total: number; articles: Item[] }>(`/articles?limit=50${query ? `&q=${encodeURIComponent(query)}` : ""}`);
  const detail = useApi<Detail>(open ? `/articles/${open}` : null);

  const save = (p: Pick[]) => {
    picks.set(p);
    setChosen(p);
  };
  const picked = open ? chosen.find((p) => p.id === open) : undefined;
  const toggle = (aspect: string) => {
    if (!detail.data) return;
    const cur = picked ?? { id: detail.data.id, title: detail.data.title, aspects: [] };
    const aspects = cur.aspects.includes(aspect) ? cur.aspects.filter((a) => a !== aspect) : [...cur.aspects, aspect];
    save([...chosen.filter((p) => p.id !== cur.id), { ...cur, aspects }]);
  };

  return (
    <>
      <h1>記事ライブラリ</h1>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(q.trim());
        }}
      >
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="キーワードで探す（空なら新しい順）" style={{ flex: 1 }} />
        <button className="primary">探す</button>
      </form>
      {chosen.length > 0 && (
        <p className="muted">
          参考に選んだ記事 {chosen.length} 件（<a href="#/new">新しい下書き</a>で使います）
        </p>
      )}
      <div className="grid">
        <div className="list">
          <Err error={list.error} />
          {list.data && (
            <p className="muted">
              {query ? `「${query}」の検索結果` : "新しい順"}（全 {list.data.total} 件中 {list.data.articles.length} 件）
            </p>
          )}
          {list.data?.articles.map((a) => (
            <div className="card" key={a.id}>
              <button className="link" onClick={() => setOpen(a.id)}>
                {a.title}
              </button>
              {chosen.some((p) => p.id === a.id) && <span className="badge ok">参考に選択</span>}
              <div className="muted">
                {a.published_at?.slice(0, 10)} ・ {a.chars} 字{a.cluster && ` ・ ${a.cluster.name}`}
              </div>
            </div>
          ))}
        </div>
        <div className="sticky">
          {!open && <p className="muted">記事を選ぶと、本文と「参考にする」の選択がここに出ます。</p>}
          <Err error={detail.error} />
          {detail.data && open && (
            <>
              <h3>{detail.data.title}</h3>
              <p className="muted">
                {detail.data.published_at?.slice(0, 10)}
                {detail.data.cluster && ` ・ モード：${detail.data.cluster.name}`}
              </p>
              <label>この記事の何を参考にするか（選ぶと次の下書きで必ず参照します）</label>
              <div className="row">
                {Object.entries(ASPECTS).map(([k, label]) => (
                  <label key={k} className="row" style={{ margin: 0 }}>
                    <input type="checkbox" checked={picked?.aspects.includes(k) ?? false} onChange={() => toggle(k)} />
                    {label}
                  </label>
                ))}
                {picked && <button onClick={() => save(chosen.filter((p) => p.id !== open))}>選択を外す</button>}
              </div>
              <div className="article" style={{ maxHeight: "none" }}>{detail.data.text}</div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
