import { useState } from "react";
import { api, go, type Pick, picks } from "../api.ts";
import { Err, useAction } from "../hooks.tsx";
import { BriefForm } from "./BriefForm.tsx";

export function NewDraft() {
  const [chosen, setChosen] = useState<Pick[]>(picks.get());
  const act = useAction();
  const [batch, setBatch] = useState(false);
  return (
    <>
      <h1>新しい下書き</h1>
      <p className="lead">何を書くかを伝えます。テーマだけでも始められます。このあと、企画 → 構成 → 本文の順に、AI の案を確かめながら 1 段階ずつ進めます。</p>
      <div className="card">
      <BriefForm
        picks={chosen}
        onPicks={(p) => {
          picks.set(p);
          setChosen(p);
        }}
        submit={batch ? "下書きを作って本文までまとめて作る" : "下書きを作って企画へ進む"}
        busy={act.busy}
        onSubmit={(v) =>
          act.run(async () => {
            const d = await api<{ id: string }>("/drafts", { body: v });
            picks.set([]);
            if (batch) {
              await api(`/drafts/${d.id}/run`, { body: {} }).catch(() => null); // the draft page shows where it stopped
              go(`/drafts/${d.id}/body`);
            } else go(`/drafts/${d.id}`);
          })
        }
      />
      <label className="option">
        <input type="checkbox" checked={batch} onChange={(e) => setBatch(e.target.checked)} />
        企画・構成を確かめずに、本文までまとめて作る <span className="muted">（企画は 1 案。あとから戻って作り直せます）</span>
      </label>
      <Err error={act.error} />
      </div>
    </>
  );
}
