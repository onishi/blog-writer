import { useState } from "react";
import { api, go, type Pick, picks } from "../api.ts";
import { Err, useAction } from "../hooks.tsx";
import { BriefForm } from "./BriefForm.tsx";

export function NewDraft() {
  const [chosen, setChosen] = useState<Pick[]>(picks.get());
  const act = useAction();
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
        submit="下書きを作って企画へ進む"
        busy={act.busy}
        onSubmit={(v) =>
          act.run(async () => {
            const d = await api<{ id: string }>("/drafts", { body: v });
            picks.set([]);
            go(`/drafts/${d.id}`);
          })
        }
      />
      <Err error={act.error} />
      </div>
    </>
  );
}
